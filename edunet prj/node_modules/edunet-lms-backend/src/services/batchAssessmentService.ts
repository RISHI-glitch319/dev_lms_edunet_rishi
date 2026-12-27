import { z } from "zod";
import { getDb, withTransaction, type Queryable } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";

const GRACE_MS = 15_000;
const MIN_QUESTIONS = 3;
const OPTIONS = ["A", "B", "C", "D"] as const;
type OptionKey = (typeof OPTIONS)[number];
type TestWindowStatus = "SCHEDULED" | "OPEN" | "CLOSED";
type TrainerTestLifecycleStatus = "DRAFT" | TestWindowStatus;
type StudentAttemptStatus = "IN_PROGRESS" | "SUBMITTED" | null;
type AttemptStatus = "IN_PROGRESS" | "SUBMITTED" | "AUTO_SUBMITTED";

const optionalPositiveInt = z.preprocess((val) => {
  if (val === undefined || val === null || val === "") return undefined;
  return val;
}, z.coerce.number().int("Total marks must be a whole number of at least 1").min(1, "Total marks must be a whole number of at least 1").optional());

export const createBatchTestSchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const obj = raw as Record<string, unknown>;
    return {
      ...obj,
      opens_at: obj.opens_at ?? obj.open_at,
      closes_at: obj.closes_at ?? obj.close_at,
    };
  },
  z
    .object({
      title: z.string().trim().min(1, "Enter a title").max(150, "Keep the title under 150 characters"),
      question_count: z.coerce
        .number()
        .int("Use a whole number for the number of questions")
        .min(1, "Number of questions must be at least 1")
        .max(200, "Number of questions can be at most 200")
        .optional(),
      question_ids: z.array(z.coerce.number().int().positive()).optional(),
      total_marks: optionalPositiveInt,
      duration_minutes: z.coerce
        .number()
        .int("Use a whole number for the duration")
        .min(5, "Duration must be at least 5 minutes")
        .max(300, "Duration can be at most 300 minutes"),
      opens_at: z.string().trim().min(1, "Choose when the test opens"),
      closes_at: z.string().trim().min(1, "Choose when the test closes"),
      is_published: z.boolean().optional(),
    })
    .superRefine((v, ctx) => {
      const opens = Date.parse(v.opens_at);
      const closes = Date.parse(v.closes_at);
      if (!Number.isFinite(opens)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["opens_at"],
          message: "Choose a valid opening time.",
        });
      } else if (opens < Date.now() - 2 * 60_000) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["opens_at"],
          message: "The opening time can't be in the past.",
        });
      }
      if (!Number.isFinite(closes)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["closes_at"],
          message: "Choose a valid closing time.",
        });
      } else if (Number.isFinite(opens) && closes <= opens) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["closes_at"],
          message: "The closing time must be after the opening time.",
        });
      }

      if (v.question_ids !== undefined) {
        const uniqueLen = new Set(v.question_ids).size;
        if (v.question_count !== undefined && v.question_count !== uniqueLen) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ["question_count"],
            message: "The number of questions doesn't match the questions chosen.",
          });
        }
      } else if (v.question_count === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["question_count"],
          message: "Choose the questions for this test.",
        });
      }
    }),
);

export const saveAnswersSchema = z.object({
  answers: z.array(
    z.object({
      question_id: z.coerce.number().int().positive(),
      selected_option: z.enum(OPTIONS),
    }),
  ),
});

export const submitAnswersSchema = z.object({
  answers: z
    .array(
      z.object({
        question_id: z.coerce.number().int().positive(),
        selected_option: z.enum(OPTIONS),
      }),
    )
    .optional(),
});

interface BatchMetaRow {
  id: number;
  batch_code: string;
  course_id: number;
  trainer_id: number;
  status: "ACTIVE" | "CLOSED";
  program_name: string;
  course_title: string;
  pass_pct: number;
  max_retakes: number;
  min_attendance_pct: number;
}

interface BatchTestRow {
  id: number;
  batch_id: number;
  course_id: number;
  title: string;
  question_count: number;
  total_marks: number | null;
  duration_min: number;
  opens_at: Date | string;
  closes_at: Date | string;
  opened_at?: Date | string | null;
  closed_at?: Date | string | null;
  auto_open_error?: string | null;
  is_published: boolean;
  question_ids: unknown;
}

interface AttemptRow {
  id: number;
  schedule_id: number | null;
  batch_id: number;
  test_id: number;
  student_id: number;
  attempt_number: number;
  answers_json: unknown;
  question_ids: unknown;
  score_pct: number | string | null;
  passed: boolean | null;
  correct_count: number | null;
  total_count: number | null;
  status: AttemptStatus;
  started_at: Date | string;
  deadline_at: Date | string | null;
  submitted_at: Date | string | null;
}

const toIso = (val: Date | string | null | undefined): string => {
  if (!val) return new Date(0).toISOString();
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
};

const toMs = (val: Date | string | null | undefined): number => {
  if (!val) return 0;
  return val instanceof Date ? val.getTime() : Date.parse(val);
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

const parseIdArray = (raw: unknown): number[] => {
  let val = raw;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(val)) return [];
  return val.map((x) => Number(x)).filter((x) => Number.isInteger(x) && x > 0);
};

const parseAnswersMap = (raw: unknown): Record<string, OptionKey> => {
  let val = raw;
  if (typeof val === "string") {
    try {
      val = JSON.parse(val);
    } catch {
      return {};
    }
  }
  if (!val || typeof val !== "object" || Array.isArray(val)) return {};
  const out: Record<string, OptionKey> = {};
  for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
    if (OPTIONS.includes(v as OptionKey)) {
      out[k] = v as OptionKey;
    }
  }
  return out;
};

const computeWindowStatus = (
  opensMs: number,
  closesMs: number,
  now = Date.now(),
): TestWindowStatus => {
  if (now < opensMs) return "SCHEDULED";
  if (now < closesMs) return "OPEN";
  return "CLOSED";
};

const toTrainerTestDto = (t: BatchTestRow) => {
  const opensAt = toIso(t.opens_at);
  const closesAt = toIso(t.closes_at);
  const status: TrainerTestLifecycleStatus = t.is_published
    ? computeWindowStatus(toMs(t.opens_at), toMs(t.closes_at))
    : "DRAFT";
  return {
    id: t.id,
    batch_id: t.batch_id,
    title: t.title,
    question_count: Number(t.question_count),
    total_marks: t.total_marks != null ? Number(t.total_marks) : null,
    duration_minutes: Number(t.duration_min),
    opens_at: opensAt,
    closes_at: closesAt,
    open_at: opensAt,
    close_at: closesAt,
    is_published: Boolean(t.is_published),
    status,
    auto_open_error: t.auto_open_error ?? null,
  };
};

async function getBatchMeta(db: Queryable, batchId: number): Promise<BatchMetaRow> {
  const res = await db.query<BatchMetaRow>(
    `SELECT b.id, b.batch_code, b.course_id, b.trainer_id, b.status,
            p.name AS program_name, c.title AS course_title,
            p.pass_pct::float AS pass_pct, p.max_retakes, p.min_attendance_pct::float AS min_attendance_pct
     FROM batches b
     JOIN programs p ON p.id = b.program_id
     JOIN courses c ON c.id = b.course_id
     WHERE b.id = $1`,
    [batchId],
  );
  if (!res.rows[0]) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }
  return res.rows[0];
}

async function requireTrainerBatch(db: Queryable, batchId: number, trainerId: number): Promise<BatchMetaRow> {
  const batch = await getBatchMeta(db, batchId);
  if (batch.trainer_id !== trainerId) {
    throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
  }
  return batch;
}

async function getStudentAttendanceCheck(
  db: Queryable,
  batchId: number,
  studentId: number,
  minPct: number,
): Promise<{ attendance_pct: number | null; eligibility: "MEETS_REQUIREMENT" | "BELOW_REQUIREMENT" | "NOT_EVALUATED" }> {
  const res = await db.query<{ present_count: number; total_count: number }>(
    `SELECT
       COUNT(*) FILTER (WHERE ar.present = TRUE)::int AS present_count,
       COUNT(*)::int AS total_count
     FROM attendance_records ar
     JOIN attendance_sessions s ON s.id = ar.session_id
     WHERE s.batch_id = $1 AND ar.student_id = $2`,
    [batchId, studentId],
  );
  const total = Number(res.rows[0]?.total_count ?? 0);
  if (total === 0) {
    return { attendance_pct: null, eligibility: "NOT_EVALUATED" };
  }
  const present = Number(res.rows[0]?.present_count ?? 0);
  const pct = round1((present / total) * 100);
  return {
    attendance_pct: pct,
    eligibility: pct < minPct ? "BELOW_REQUIREMENT" : "MEETS_REQUIREMENT",
  };
}

function getEffectiveDeadlineMs(
  attempt: AttemptRow,
  durationMin: number,
  closesAt?: Date | string | null,
): number {
  const startedDeadline = toMs(attempt.started_at) + durationMin * 60_000;
  const attemptDeadline = attempt.deadline_at
    ? Math.min(startedDeadline, toMs(attempt.deadline_at))
    : startedDeadline;
  if (!closesAt) return attemptDeadline;
  const closesMs = toMs(closesAt);
  return closesMs > 0 ? Math.min(attemptDeadline, closesMs) : attemptDeadline;
}

async function gradeAndFinalizeAttempt(
  db: Queryable,
  attempt: AttemptRow,
  answersMap: Record<string, OptionKey>,
  durationMin: number,
  passPct: number,
  status: "SUBMITTED" | "AUTO_SUBMITTED",
  submittedAtIso: string,
  closesAt?: Date | string | null,
): Promise<AttemptRow> {
  let qIds = parseIdArray(attempt.question_ids);
  if (qIds.length === 0) {
    const testRes = await db.query<{ question_ids: unknown }>(`SELECT question_ids FROM tests WHERE id = $1`, [
      attempt.test_id,
    ]);
    qIds = parseIdArray(testRes.rows[0]?.question_ids);
  }

  let correctCount = 0;
  if (qIds.length > 0) {
    const bankRes = await db.query<{ id: number; correct_option: OptionKey }>(
      `SELECT id, correct_option FROM question_bank WHERE id = ANY($1::int[])`,
      [qIds],
    );
    const keyMap = new Map(bankRes.rows.map((r) => [r.id, r.correct_option]));
    for (const qid of qIds) {
      if (answersMap[String(qid)] && answersMap[String(qid)] === keyMap.get(qid)) {
        correctCount++;
      }
    }
  }

  const totalCount = qIds.length;
  const scorePct = totalCount > 0 ? round1((correctCount / totalCount) * 100) : 0;
  const passed = scorePct >= passPct;
  const deadlineIso = new Date(getEffectiveDeadlineMs(attempt, durationMin, closesAt)).toISOString();

  const updated = await db.query<AttemptRow>(
    `UPDATE test_attempts
     SET answers_json = $1::jsonb,
         status = $2,
         submitted_at = $3,
         deadline_at = COALESCE(deadline_at, $4::timestamptz),
         correct_count = $5,
         total_count = $6,
         score_pct = $7,
         passed = $8,
         updated_at = NOW()
     WHERE id = $9 AND status = 'IN_PROGRESS'
     RETURNING *`,
    [
      JSON.stringify(answersMap),
      status,
      submittedAtIso,
      deadlineIso,
      correctCount,
      totalCount,
      scorePct,
      passed,
      attempt.id,
    ],
  );

  if (updated.rows[0]) {
    return updated.rows[0];
  }
  const reload = await db.query<AttemptRow>(`SELECT * FROM test_attempts WHERE id = $1`, [attempt.id]);
  return reload.rows[0];
}

async function expireIfPastDeadline(
  db: Queryable,
  attempt: AttemptRow,
  durationMin: number,
  passPct: number,
  closesAt?: Date | string | null,
): Promise<AttemptRow> {
  if (attempt.status !== "IN_PROGRESS") return attempt;
  const deadlineMs = getEffectiveDeadlineMs(attempt, durationMin, closesAt);
  if (Date.now() <= deadlineMs + GRACE_MS) return attempt;
  const answersMap = parseAnswersMap(attempt.answers_json);
  return gradeAndFinalizeAttempt(
    db,
    attempt,
    answersMap,
    durationMin,
    passPct,
    "AUTO_SUBMITTED",
    new Date(deadlineMs).toISOString(),
    closesAt,
  );
}

async function ensureStudentPublishedTest(db: Queryable, testId: number, studentId: number) {
  const testRes = await db.query<BatchTestRow & { batch_code: string; program_name: string; course_title: string; pass_pct: number; max_retakes: number; min_attendance_pct: number }>(
    `SELECT t.*, b.batch_code, p.name AS program_name, c.title AS course_title,
            p.pass_pct::float AS pass_pct, p.max_retakes, p.min_attendance_pct::float AS min_attendance_pct
     FROM tests t
     JOIN batches b ON b.id = t.batch_id
     JOIN programs p ON p.id = b.program_id
     JOIN courses c ON c.id = b.course_id
     WHERE t.id = $1 AND t.batch_id IS NOT NULL AND t.is_published = TRUE`,
    [testId],
  );
  const test = testRes.rows[0];
  if (!test) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "That test doesn't exist.");
  }
  const enrRes = await db.query<{ id: number }>(
    `SELECT id FROM batch_enrollments WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
    [test.batch_id, studentId],
  );
  if (!enrRes.rows[0]) {
    throw new ApiError(403, ErrorCode.TEST_ACCESS_DENIED, "You don't have access to this test.");
  }
  return test;
}

/** Computes best score and pass/fail status from graded completed attempts without recalculating scores. */
function evaluateAttemptOutcome(
  doneAttempts: AttemptRow[],
  passPct: number,
): { bestScore: number | null; passed: boolean | null; bestAttempt: AttemptRow | null } {
  const graded = doneAttempts.filter((a) => a.score_pct !== null && a.score_pct !== undefined);
  if (graded.length === 0) {
    return { bestScore: null, passed: null, bestAttempt: null };
  }
  const bestAttempt = graded.reduce<AttemptRow>((best, cur) =>
    Number(cur.score_pct) > Number(best.score_pct) ? cur : best,
  graded[0]);
  const bestScore = Number(bestAttempt.score_pct);
  return { bestScore, passed: bestScore >= passPct, bestAttempt };
}

function buildStudentTestView(
  test: BatchTestRow & {
    batch_code: string;
    program_name: string;
    course_title: string;
    pass_pct: number;
    max_retakes: number;
    min_attendance_pct: number;
  },
  attempts: AttemptRow[],
  attendanceEligibility: "MEETS_REQUIREMENT" | "BELOW_REQUIREMENT" | "NOT_EVALUATED",
  now = Date.now(),
) {
  const opensMs = toMs(test.opens_at);
  const closesMs = toMs(test.closes_at);
  const done = attempts.filter((a) => a.status !== "IN_PROGRESS");
  const running = attempts.find((a) => a.status === "IN_PROGRESS");
  const maxAttempts = 1 + Number(test.max_retakes ?? 0);
  const passPct = Number(test.pass_pct);
  const { bestScore, passed } = evaluateAttemptOutcome(done, passPct);
  const isOpen = now >= opensMs && now < closesMs;
  const used = done.length + (running ? 1 : 0);
  const testStatus = computeWindowStatus(opensMs, closesMs, now);
  const attemptStatus: StudentAttemptStatus = running
    ? "IN_PROGRESS"
    : done.length > 0
      ? "SUBMITTED"
      : null;

  let canRetake = false;
  let retakeReason: string;
  if (passed) {
    retakeReason = "You've passed this test, so no retake is needed.";
  } else if (used >= maxAttempts) {
    retakeReason = `You've used all ${maxAttempts} attempts.`;
  } else if (!isOpen) {
    retakeReason =
      now < opensMs
        ? "The test hasn't opened yet."
        : "The test has closed, so it can't be retaken.";
  } else if (running) {
    retakeReason = "You have an attempt in progress.";
  } else if (attendanceEligibility === "BELOW_REQUIREMENT") {
    retakeReason = "Your attendance is below the requirement, so you can't take this test.";
  } else {
    canRetake = true;
    const remainingAttempts = maxAttempts - used;
    retakeReason = `You can try again: ${remainingAttempts} ${remainingAttempts === 1 ? "attempt" : "attempts"} left.`;
  }

  return {
    id: test.id,
    title: test.title,
    batch: {
      id: test.batch_id,
      batch_code: test.batch_code,
      program_name: test.program_name,
      course_title: test.course_title,
    },
    opens_at: toIso(test.opens_at),
    closes_at: toIso(test.closes_at),
    duration_minutes: Number(test.duration_min),
    question_count: Number(test.question_count),
    total_marks: test.total_marks != null ? Number(test.total_marks) : null,
    test_status: testStatus,
    attempt_status: attemptStatus,
    pass_pct: passPct,
    attempts_used: used,
    max_attempts: maxAttempts,
    best_score_pct: bestScore,
    passed,
    can_retake: done.length > 0 ? canRetake : false,
    retake_reason: retakeReason,
    in_progress_attempt_id: running?.id ?? null,
  };
}

async function formatAttemptResponse(
  db: Queryable,
  attempt: AttemptRow,
  testTitle: string,
  durationMin: number,
  closesAt?: Date | string | null,
) {
  const deadlineMs = getEffectiveDeadlineMs(attempt, durationMin, closesAt);
  const qIds = parseIdArray(attempt.question_ids);
  const answersMap = parseAnswersMap(attempt.answers_json);

  let questions: Array<{ id: number; text: string; options: Record<OptionKey, string> }> = [];
  if (attempt.status === "IN_PROGRESS" && qIds.length > 0) {
    // Student responses never select or return correct_option
    const qRes = await db.query<{
      id: number;
      question_text: string;
      option_a: string;
      option_b: string;
      option_c: string;
      option_d: string;
    }>(
      `SELECT id, question_text, option_a, option_b, option_c, option_d
       FROM question_bank
       WHERE id = ANY($1::int[])`,
      [qIds],
    );
    const byId = new Map(qRes.rows.map((q) => [q.id, q]));
    questions = qIds
      .map((qid) => byId.get(qid))
      .filter((q): q is NonNullable<typeof q> => Boolean(q))
      .map((q) => ({
        id: q.id,
        text: q.question_text,
        options: { A: q.option_a, B: q.option_b, C: q.option_c, D: q.option_d },
      }));
  }

  return {
    attempt_id: attempt.id,
    test_id: attempt.test_id,
    test_title: testTitle,
    attempt_number: attempt.attempt_number,
    started_at: toIso(attempt.started_at),
    duration_minutes: durationMin,
    deadline_at: new Date(deadlineMs).toISOString(),
    server_time: new Date().toISOString(),
    status: attempt.status,
    questions,
    saved_answers:
      attempt.status === "IN_PROGRESS"
        ? Object.entries(answersMap).map(([question_id, selected_option]) => ({
            question_id: Number(question_id),
            selected_option,
          }))
        : [],
  };
}

function validateSavedAnswers(
  qIds: number[],
  answers: Array<{ question_id: number; selected_option: OptionKey }>,
): Record<string, OptionKey> {
  const allowed = new Set(qIds);
  const map: Record<string, OptionKey> = {};
  for (const item of answers) {
    if (!allowed.has(item.question_id)) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid question_id for this attempt.");
    }
    map[String(item.question_id)] = item.selected_option;
  }
  return map;
}

/**
 * Validates that a batch's question bank has at least `requiredCount` eligible (non-retired) questions.
 * Excludes questions belonging to other batches and throws 400 INSUFFICIENT_BANK_QUESTIONS when insufficient.
 */
export async function validateQuestionBankCapacity(
  batchId: number,
  requiredCount: number,
  db: Queryable = getDb(),
  courseId?: number,
): Promise<{ required: number; available: number; questionIds: number[]; bankIds: number[] }> {
  let resolvedCourseId = courseId;
  if (resolvedCourseId === undefined) {
    const batchRes = await db.query<{ course_id: number }>(`SELECT course_id FROM batches WHERE id = $1`, [batchId]);
    if (!batchRes.rows[0]) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    }
    resolvedCourseId = batchRes.rows[0].course_id;
  }

  const bankRes = await db.query<{ id: number }>(
    `SELECT id FROM question_bank
     WHERE is_retired = FALSE AND (batch_id = $1 OR (batch_id IS NULL AND course_id = $2))
     ORDER BY id ASC`,
    [batchId, resolvedCourseId],
  );
  const bankIds = bankRes.rows.map((r) => r.id);
  const available = bankIds.length;
  if (available < requiredCount) {
    throw new ApiError(
      400,
      ErrorCode.INSUFFICIENT_BANK_QUESTIONS,
      `This test needs ${requiredCount} questions but the bank has ${available}.`,
      { required: requiredCount, available },
    );
  }
  return {
    required: requiredCount,
    available,
    questionIds: bankIds.slice(0, requiredCount),
    bankIds,
  };
}

export const batchAssessmentService = {
  async listBatchTests(batchId: number, trainerId: number) {
    const db = getDb();
    await requireTrainerBatch(db, batchId, trainerId);
    const res = await db.query<BatchTestRow>(
      `SELECT * FROM tests
       WHERE batch_id = $1
       ORDER BY opens_at ASC NULLS LAST, id ASC`,
      [batchId],
    );
    return res.rows.map(toTrainerTestDto);
  },

  async createBatchTest(batchId: number, trainerId: number, input: z.infer<typeof createBatchTestSchema>) {
    return withTransaction(async (client) => {
      const batch = await requireTrainerBatch(client, batchId, trainerId);
      if (batch.status === "CLOSED") {
        throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed, so tests can't be added.");
      }

      const shouldPublish = input.is_published ?? true;
      let pickedIds: number[] = [];
      let requestedCount = input.question_count ?? 0;

      if (input.question_ids !== undefined) {
        const { bankIds } = await validateQuestionBankCapacity(batchId, 0, client, batch.course_id);
        const bankSet = new Set(bankIds);
        const uniqueIds = Array.from(new Set(input.question_ids));
        if (uniqueIds.some((qid) => !bankSet.has(qid))) {
          throw new ApiError(
            400,
            ErrorCode.VALIDATION_ERROR,
            "Some of the chosen questions aren't in this batch's question bank.",
            { fields: { question_ids: "Some of the chosen questions aren't in this batch's question bank." } },
          );
        }
        pickedIds = uniqueIds;
        requestedCount = pickedIds.length;
        if (requestedCount < MIN_QUESTIONS) {
          throw new ApiError(
            400,
            ErrorCode.INSUFFICIENT_BANK_QUESTIONS,
            `A test needs at least ${MIN_QUESTIONS} questions.`,
            { required: MIN_QUESTIONS, selected: requestedCount, available: bankIds.length },
          );
        }
        if (requestedCount > bankIds.length) {
          throw new ApiError(
            400,
            ErrorCode.INSUFFICIENT_BANK_QUESTIONS,
            `This test needs ${requestedCount} questions but the bank has ${bankIds.length}.`,
            { required: requestedCount, available: bankIds.length },
          );
        }
      } else if (shouldPublish) {
        const { available, questionIds } = await validateQuestionBankCapacity(
          batchId,
          requestedCount,
          client,
          batch.course_id,
        );
        if (requestedCount < MIN_QUESTIONS) {
          throw new ApiError(
            400,
            ErrorCode.INSUFFICIENT_BANK_QUESTIONS,
            `A test needs at least ${MIN_QUESTIONS} questions.`,
            { required: MIN_QUESTIONS, selected: requestedCount, available },
          );
        }
        pickedIds = questionIds;
      }

      const openIso = new Date(input.opens_at).toISOString();
      const closeIso = new Date(input.closes_at).toISOString();
      const opensImmediately = shouldPublish && Date.parse(openIso) <= Date.now();

      // Default publishes immediately on creation (ELAM-192 rework); explicit is_published: false saves an unpublished draft for PATCH /api/tests/:id/publish.
      const res = await client.query<BatchTestRow>(
        `INSERT INTO tests (
           batch_id, course_id, title, module_ids, question_count, total_marks, duration_min,
           shuffle, status, opens_at, closes_at, opened_at, is_published, question_ids, created_by
         ) VALUES ($1,$2,$3,'[]'::jsonb,$4,$5,$6,FALSE,$7,$8,$9,$10,$11,$12::jsonb,$13)
         RETURNING *`,
        [
          batchId,
          batch.course_id,
          input.title,
          requestedCount,
          input.total_marks ?? null,
          input.duration_minutes,
          shouldPublish ? "READY" : "DRAFT",
          openIso,
          closeIso,
          opensImmediately ? new Date().toISOString() : null,
          shouldPublish,
          JSON.stringify(shouldPublish || input.question_ids !== undefined ? pickedIds : []),
          trainerId,
        ],
      );

      const created = res.rows[0];
      if (shouldPublish) {
        await client.query(
          `INSERT INTO test_schedules (batch_id, test_id, open_at, close_at, published_by)
           VALUES ($1,$2,$3,$4,$5)`,
          [batchId, created.id, openIso, closeIso, trainerId],
        );
      }

      return toTrainerTestDto(created);
    });
  },

  async publishBatchTest(testId: number, trainerId: number) {
    return withTransaction(async (client) => {
      const testRes = await client.query<BatchTestRow>(
        `SELECT * FROM tests WHERE id = $1 AND batch_id IS NOT NULL`,
        [testId],
      );
      const test = testRes.rows[0];
      if (!test) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "That test doesn't exist.");
      }

      const batch = await requireTrainerBatch(client, test.batch_id, trainerId);
      if (batch.status === "CLOSED") {
        throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed.");
      }
      if (test.is_published) {
        throw new ApiError(409, ErrorCode.TEST_ALREADY_PUBLISHED, "This test is already published.");
      }

      const { questionIds: pickedIds } = await validateQuestionBankCapacity(
        test.batch_id,
        test.question_count,
        client,
        batch.course_id,
      );
      const updated = await client.query<BatchTestRow>(
        `UPDATE tests
         SET is_published = TRUE,
             status = 'READY',
             opened_at = CASE WHEN opens_at <= NOW() AND closes_at > NOW() THEN NOW() ELSE NULL END,
             auto_open_error = NULL,
             question_ids = $1::jsonb,
             updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [JSON.stringify(pickedIds), testId],
      );

      // Keep test_schedules in sync so certification eligibility and historical checks see published batch tests
      await client.query(
        `INSERT INTO test_schedules (batch_id, test_id, open_at, close_at, published_by)
         VALUES ($1,$2,$3,$4,$5)`,
        [test.batch_id, testId, toIso(test.opens_at), toIso(test.closes_at), trainerId],
      );

      return toTrainerTestDto(updated.rows[0]);
    });
  },

  /**
   * Idempotent time-based scheduler pass (safe on startup recovery and repeated timer ticks).
   * - Closes tests past closes_at (and never re-opens closed tests).
   * - Validates batch question bank capacity when opens_at arrives; blocks opening and records
   *   `auto_open_error` when bank questions became insufficient after scheduling.
   */
  async processScheduledTestTransitions(): Promise<{
    opened: number[];
    blocked: number[];
    closed: number[];
    expired: number[];
  }> {
    return withTransaction(async (client) => {
      const opened: number[] = [];
      const blocked: number[] = [];
      const closed: number[] = [];
      const expired: number[] = [];

      // 1. Close tests whose closes_at has arrived and expire any remaining IN_PROGRESS attempts
      const toCloseRes = await client.query<BatchTestRow & { pass_pct: number }>(
        `SELECT t.*, p.pass_pct::float AS pass_pct
         FROM tests t
         JOIN batches b ON b.id = t.batch_id
         JOIN programs p ON p.id = b.program_id
         WHERE t.batch_id IS NOT NULL
           AND t.closes_at IS NOT NULL
           AND t.closes_at <= NOW()
           AND t.closed_at IS NULL
         FOR UPDATE OF t`,
      );

      for (const test of toCloseRes.rows) {
        await client.query(
          `UPDATE tests SET closed_at = NOW(), updated_at = NOW() WHERE id = $1 AND closed_at IS NULL`,
          [test.id],
        );
        const openAttempts = await client.query<AttemptRow>(
          `SELECT * FROM test_attempts WHERE test_id = $1 AND status = 'IN_PROGRESS'`,
          [test.id],
        );
        for (const attempt of openAttempts.rows) {
          await expireIfPastDeadline(client, attempt, test.duration_min, test.pass_pct, test.closes_at);
        }
        closed.push(test.id);
      }

      // 2. Open scheduled tests whose opens_at has arrived (strictly before closes_at, never re-opening closed tests)
      const toOpenRes = await client.query<BatchTestRow>(
        `SELECT *
         FROM tests
         WHERE batch_id IS NOT NULL
           AND is_published = TRUE
           AND opens_at IS NOT NULL
           AND closes_at IS NOT NULL
           AND opens_at <= NOW()
           AND closes_at > NOW()
           AND opened_at IS NULL
           AND closed_at IS NULL
           AND auto_open_error IS NULL
         ORDER BY opens_at ASC, id ASC
         FOR UPDATE`,
      );

      for (const test of toOpenRes.rows) {
        try {
          const currentIds = parseIdArray(test.question_ids);
          const { questionIds } = await validateQuestionBankCapacity(
            test.batch_id,
            test.question_count,
            client,
            test.course_id,
          );
          // Re-verify any previously selected question IDs are still active (not retired)
          let finalIds = questionIds;
          if (currentIds.length >= test.question_count) {
            const activeRes = await client.query<{ id: number }>(
              `SELECT id FROM question_bank WHERE id = ANY($1::int[]) AND is_retired = FALSE`,
              [currentIds],
            );
            if (activeRes.rows.length >= test.question_count) {
              finalIds = currentIds;
            }
          }

          await client.query(
            `UPDATE tests
             SET opened_at = NOW(),
                 auto_open_error = NULL,
                 status = 'READY',
                 question_ids = $1::jsonb,
                 updated_at = NOW()
             WHERE id = $2`,
            [JSON.stringify(finalIds), test.id],
          );
          opened.push(test.id);
        } catch (err) {
          if (err instanceof ApiError && err.errorCode === ErrorCode.INSUFFICIENT_BANK_QUESTIONS) {
            await client.query(
              `UPDATE tests
               SET is_published = FALSE,
                   opened_at = NULL,
                   auto_open_error = $1,
                   updated_at = NOW()
               WHERE id = $2`,
              [err.message, test.id],
            );
            blocked.push(test.id);
          } else {
            throw err;
          }
        }
      }

      // 3. Auto-grade any disconnected/timed-out IN_PROGRESS attempts whose duration + grace buffer elapsed
      const overdueAttemptsRes = await client.query<
        AttemptRow & { duration_min: number; closes_at: Date | string | null; pass_pct: number }
      >(
        `SELECT ta.*, t.duration_min, t.closes_at, p.pass_pct::float AS pass_pct
         FROM test_attempts ta
         JOIN tests t ON t.id = ta.test_id
         JOIN batches b ON b.id = ta.batch_id
         JOIN programs p ON p.id = b.program_id
         WHERE ta.status = 'IN_PROGRESS'
           AND (
             (ta.deadline_at IS NOT NULL AND ta.deadline_at <= NOW() - INTERVAL '15 seconds')
             OR (ta.started_at + (t.duration_min * INTERVAL '1 minute') <= NOW() - INTERVAL '15 seconds')
             OR (t.closes_at IS NOT NULL AND t.closes_at <= NOW() - INTERVAL '15 seconds')
           )
         FOR UPDATE OF ta`,
      );
      for (const attempt of overdueAttemptsRes.rows) {
        const finalized = await expireIfPastDeadline(
          client,
          attempt,
          attempt.duration_min,
          attempt.pass_pct,
          attempt.closes_at,
        );
        if (finalized.status === "AUTO_SUBMITTED") {
          expired.push(attempt.id);
        }
      }

      return { opened, blocked, closed, expired };
    });
  },

  async getTrainerTestResults(testId: number, trainerId: number) {
    const db = getDb();
    const testRes = await db.query<BatchTestRow>(
      `SELECT * FROM tests WHERE id = $1 AND batch_id IS NOT NULL`,
      [testId],
    );
    const test = testRes.rows[0];
    if (!test) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "That test doesn't exist.");
    }

    const batch = await getBatchMeta(db, test.batch_id);
    if (batch.trainer_id !== trainerId) {
      throw new ApiError(403, ErrorCode.TEST_ACCESS_DENIED, "You don't have access to this test.");
    }

    const [enrollRes, attemptsRes] = await Promise.all([
      db.query<{ student_id: number; full_name: string; email: string }>(
        `SELECT u.id AS student_id, u.full_name, u.email
         FROM batch_enrollments be
         JOIN users u ON u.id = be.student_id
         WHERE be.batch_id = $1 AND be.removed_at IS NULL
         ORDER BY u.full_name ASC, u.id ASC`,
        [test.batch_id],
      ),
      db.query<AttemptRow>(
        `SELECT * FROM test_attempts WHERE test_id = $1 ORDER BY attempt_number ASC, id ASC`,
        [testId],
      ),
    ]);

    const resolvedAttempts = await Promise.all(
      attemptsRes.rows.map((a) => expireIfPastDeadline(db, a, test.duration_min, batch.pass_pct, test.closes_at)),
    );

    const byStudent = new Map<number, AttemptRow[]>();
    for (const a of resolvedAttempts) {
      if (a.status === "IN_PROGRESS") continue;
      const list = byStudent.get(a.student_id) ?? [];
      list.push(a);
      byStudent.set(a.student_id, list);
    }

    const students = enrollRes.rows.map((s) => {
      const done = byStudent.get(s.student_id) ?? [];
      const { bestScore, passed } = evaluateAttemptOutcome(done, batch.pass_pct);
      const lastMs = done.length > 0 ? Math.max(...done.map((a) => toMs(a.submitted_at))) : null;
      return {
        student_id: s.student_id,
        full_name: s.full_name,
        email: s.email,
        attempts_used: done.length,
        best_score_pct: bestScore,
        passed,
        last_attempt_at: lastMs ? new Date(lastMs).toISOString() : null,
      };
    });

    const trainerDto = toTrainerTestDto(test);
    return {
      test: {
        id: test.id,
        title: test.title,
        batch_id: test.batch_id,
        batch_code: batch.batch_code,
        question_count: Number(test.question_count),
        status: trainerDto.status,
      },
      pass_pct: batch.pass_pct,
      students,
      summary: {
        passed: students.filter((s) => s.passed === true).length,
        failed: students.filter((s) => s.passed === false).length,
        not_attempted: students.filter((s) => s.passed === null).length,
      },
    };
  },

  async listStudentTests(studentId: number) {
    const db = getDb();
    const testsRes = await db.query<
      BatchTestRow & {
        batch_code: string;
        program_name: string;
        course_title: string;
        pass_pct: number;
        max_retakes: number;
        min_attendance_pct: number;
      }
    >(
      `SELECT t.*, b.batch_code, p.name AS program_name, c.title AS course_title,
              p.pass_pct::float AS pass_pct, p.max_retakes, p.min_attendance_pct::float AS min_attendance_pct
       FROM tests t
       JOIN batches b ON b.id = t.batch_id
       JOIN programs p ON p.id = b.program_id
       JOIN courses c ON c.id = b.course_id
       JOIN batch_enrollments be ON be.batch_id = b.id
       WHERE be.student_id = $1
         AND be.removed_at IS NULL
         AND t.batch_id IS NOT NULL
         AND t.is_published = TRUE
       ORDER BY t.opens_at ASC, t.id ASC`,
      [studentId],
    );

    if (testsRes.rows.length === 0) return [];

    const testIds = testsRes.rows.map((t) => t.id);
    const batchIds = Array.from(new Set(testsRes.rows.map((t) => t.batch_id)));

    const [attemptsRes, attSummaryRes] = await Promise.all([
      db.query<AttemptRow>(
        `SELECT * FROM test_attempts
         WHERE student_id = $1 AND test_id = ANY($2::int[])
         ORDER BY attempt_number ASC, id ASC`,
        [studentId, testIds],
      ),
      db.query<{ batch_id: number; present_count: number; total_count: number }>(
        `SELECT s.batch_id,
                COUNT(*) FILTER (WHERE ar.present = TRUE)::int AS present_count,
                COUNT(*)::int AS total_count
         FROM attendance_records ar
         JOIN attendance_sessions s ON s.id = ar.session_id
         WHERE ar.student_id = $1 AND s.batch_id = ANY($2::int[])
         GROUP BY s.batch_id`,
        [studentId, batchIds],
      ),
    ]);

    const attMap = new Map(attSummaryRes.rows.map((r) => [r.batch_id, r]));
    const testById = new Map(testsRes.rows.map((t) => [t.id, t]));
    const resolvedAttempts = await Promise.all(
      attemptsRes.rows.map((a) => {
        const t = testById.get(a.test_id)!;
        return expireIfPastDeadline(db, a, t.duration_min, t.pass_pct, t.closes_at);
      }),
    );

    const attemptsByTest = new Map<number, AttemptRow[]>();
    for (const a of resolvedAttempts) {
      const list = attemptsByTest.get(a.test_id) ?? [];
      list.push(a);
      attemptsByTest.set(a.test_id, list);
    }

    return testsRes.rows.map((t) => {
      const att = attMap.get(t.batch_id);
      const totalAtt = Number(att?.total_count ?? 0);
      const eligibility =
        totalAtt === 0
          ? "NOT_EVALUATED"
          : round1((Number(att!.present_count) / totalAtt) * 100) < t.min_attendance_pct
            ? "BELOW_REQUIREMENT"
            : "MEETS_REQUIREMENT";
      return buildStudentTestView(t, attemptsByTest.get(t.id) ?? [], eligibility);
    });
  },

  async getStudentTest(testId: number, studentId: number) {
    const db = getDb();
    const test = await ensureStudentPublishedTest(db, testId, studentId);
    const [attCheck, attemptsRes] = await Promise.all([
      getStudentAttendanceCheck(db, test.batch_id, studentId, test.min_attendance_pct),
      db.query<AttemptRow>(
        `SELECT * FROM test_attempts WHERE test_id = $1 AND student_id = $2 ORDER BY attempt_number ASC, id ASC`,
        [testId, studentId],
      ),
    ]);
    const attempts = await Promise.all(
      attemptsRes.rows.map((a) => expireIfPastDeadline(db, a, test.duration_min, test.pass_pct, test.closes_at)),
    );
    return buildStudentTestView(test, attempts, attCheck.eligibility);
  },

  async startAttempt(testId: number, studentId: number) {
    return withTransaction(async (client) => {
      const test = await ensureStudentPublishedTest(client, testId, studentId);
      const now = Date.now();
      const opensMs = toMs(test.opens_at);
      const closesMs = toMs(test.closes_at);

      if (now < opensMs) {
        throw new ApiError(409, ErrorCode.TEST_NOT_OPEN, "This test hasn't opened yet.", {
          opens_at: toIso(test.opens_at),
        });
      }
      if (now >= closesMs) {
        throw new ApiError(409, ErrorCode.TEST_CLOSED, "This test has closed.");
      }

      const attemptsRes = await client.query<AttemptRow>(
        `SELECT * FROM test_attempts WHERE test_id = $1 AND student_id = $2 ORDER BY attempt_number ASC, id ASC`,
        [testId, studentId],
      );
      const attempts = await Promise.all(
        attemptsRes.rows.map((a) => expireIfPastDeadline(client, a, test.duration_min, test.pass_pct, test.closes_at)),
      );

      const running = attempts.find((a) => a.status === "IN_PROGRESS");
      if (running) {
        throw new ApiError(409, ErrorCode.ATTEMPT_IN_PROGRESS, "You already have an attempt in progress.", {
          attempt_id: running.id,
        });
      }

      const attCheck = await getStudentAttendanceCheck(client, test.batch_id, studentId, test.min_attendance_pct);
      if (attCheck.eligibility === "BELOW_REQUIREMENT") {
        throw new ApiError(
          403,
          ErrorCode.ATTENDANCE_BELOW_REQUIREMENT,
          "Your attendance is below the requirement.",
          {
            attendance_pct: attCheck.attendance_pct,
            min_attendance_pct: test.min_attendance_pct,
          },
        );
      }

      const done = attempts.filter((a) => a.status !== "IN_PROGRESS");
      if (evaluateAttemptOutcome(done, test.pass_pct).passed) {
        throw new ApiError(409, ErrorCode.TEST_ALREADY_PASSED, "You've already passed this test.");
      }

      const maxAttempts = 1 + Number(test.max_retakes ?? 0);
      if (done.length >= maxAttempts) {
        throw new ApiError(409, ErrorCode.NO_ATTEMPTS_LEFT, "You've used all your attempts.", {
          attempts_used: done.length,
          max_attempts: maxAttempts,
        });
      }

      let qIds = parseIdArray(test.question_ids);
      if (qIds.length === 0) {
        const { questionIds } = await validateQuestionBankCapacity(
          test.batch_id,
          test.question_count,
          client,
          test.course_id,
        );
        qIds = questionIds;
      }

      const schedRes = await client.query<{ id: number }>(
        `SELECT id FROM test_schedules WHERE batch_id = $1 AND test_id = $2 ORDER BY id DESC LIMIT 1`,
        [test.batch_id, testId],
      );
      const startedAt = new Date(now);
      const deadlineAt = new Date(Math.min(now + test.duration_min * 60_000, closesMs));

      try {
        const inserted = await client.query<AttemptRow>(
          `INSERT INTO test_attempts (
             schedule_id, batch_id, test_id, student_id, attempt_number,
             answers_json, question_ids, status, started_at, deadline_at
           ) VALUES ($1,$2,$3,$4,$5,'{}'::jsonb,$6::jsonb,'IN_PROGRESS',$7,$8)
           RETURNING *`,
          [
            schedRes.rows[0]?.id ?? null,
            test.batch_id,
            testId,
            studentId,
            done.length + 1,
            JSON.stringify(qIds),
            startedAt.toISOString(),
            deadlineAt.toISOString(),
          ],
        );
        return formatAttemptResponse(client, inserted.rows[0], test.title, test.duration_min, test.closes_at);
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          const dupRes = await client.query<{ id: number }>(
            `SELECT id FROM test_attempts WHERE test_id = $1 AND student_id = $2 AND status = 'IN_PROGRESS' LIMIT 1`,
            [testId, studentId],
          );
          if (dupRes.rows[0]) {
            throw new ApiError(409, ErrorCode.ATTEMPT_IN_PROGRESS, "You already have an attempt in progress.", {
              attempt_id: dupRes.rows[0].id,
            });
          }
        }
        throw err;
      }
    });
  },

  async getAttempt(attemptId: number, studentId: number) {
    const db = getDb();
    const res = await db.query<AttemptRow & { test_title: string; duration_min: number; closes_at: Date | string | null; pass_pct: number }>(
      `SELECT ta.*, t.title AS test_title, t.duration_min, t.closes_at, p.pass_pct::float AS pass_pct
       FROM test_attempts ta
       JOIN tests t ON t.id = ta.test_id
       JOIN batches b ON b.id = ta.batch_id
       JOIN programs p ON p.id = b.program_id
       WHERE ta.id = $1`,
      [attemptId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "That attempt doesn't exist.");
    }
    if (row.student_id !== studentId) {
      throw new ApiError(403, ErrorCode.TEST_ACCESS_DENIED, "You don't have access to this attempt.");
    }
    const resolved = await expireIfPastDeadline(db, row, row.duration_min, row.pass_pct, row.closes_at);
    return formatAttemptResponse(db, resolved, row.test_title, row.duration_min, row.closes_at);
  },

  async autosaveAttempt(attemptId: number, studentId: number, input: z.infer<typeof saveAnswersSchema>) {
    const db = getDb();
    const res = await db.query<AttemptRow & { duration_min: number; closes_at: Date | string | null; pass_pct: number; test_qids: unknown }>(
      `SELECT ta.*, t.duration_min, t.closes_at, t.question_ids AS test_qids, p.pass_pct::float AS pass_pct
       FROM test_attempts ta
       JOIN tests t ON t.id = ta.test_id
       JOIN batches b ON b.id = ta.batch_id
       JOIN programs p ON p.id = b.program_id
       WHERE ta.id = $1`,
      [attemptId],
    );
    const row = res.rows[0];
    if (!row) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "That attempt doesn't exist.");
    }
    if (row.student_id !== studentId) {
      throw new ApiError(403, ErrorCode.TEST_ACCESS_DENIED, "You don't have access to this attempt.");
    }

    const resolved = await expireIfPastDeadline(db, row, row.duration_min, row.pass_pct, row.closes_at);
    if (resolved.status === "SUBMITTED") {
      throw new ApiError(409, ErrorCode.ATTEMPT_ALREADY_SUBMITTED, "This attempt was already submitted.");
    }
    if (resolved.status !== "IN_PROGRESS") {
      throw new ApiError(
        409,
        ErrorCode.ATTEMPT_TIME_EXPIRED,
        "Time is up for this attempt. Your last saved answers were submitted.",
      );
    }

    const qIds = parseIdArray(resolved.question_ids).length
      ? parseIdArray(resolved.question_ids)
      : parseIdArray(row.test_qids);
    const answersMap = validateSavedAnswers(qIds, input.answers);
    const savedAt = new Date().toISOString();

    await db.query(
      `UPDATE test_attempts SET answers_json = $1::jsonb, updated_at = $2 WHERE id = $3 AND status = 'IN_PROGRESS'`,
      [JSON.stringify(answersMap), savedAt, attemptId],
    );

    return { saved_at: savedAt, answered: Object.keys(answersMap).length };
  },

  async submitAttempt(attemptId: number, studentId: number, input: z.infer<typeof submitAnswersSchema>) {
    const outcome = await withTransaction(async (client) => {
      const res = await client.query<AttemptRow & { duration_min: number; closes_at: Date | string | null; pass_pct: number; test_qids: unknown }>(
        `SELECT ta.*, t.duration_min, t.closes_at, t.question_ids AS test_qids, p.pass_pct::float AS pass_pct
         FROM test_attempts ta
         JOIN tests t ON t.id = ta.test_id
         JOIN batches b ON b.id = ta.batch_id
         JOIN programs p ON p.id = b.program_id
         WHERE ta.id = $1
         FOR UPDATE OF ta`,
        [attemptId],
      );
      const row = res.rows[0];
      if (!row) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "That attempt doesn't exist.");
      }
      if (row.student_id !== studentId) {
        throw new ApiError(403, ErrorCode.TEST_ACCESS_DENIED, "You don't have access to this attempt.");
      }

      if (row.status === "SUBMITTED") {
        throw new ApiError(409, ErrorCode.ATTEMPT_ALREADY_SUBMITTED, "This attempt was already submitted.");
      }
      if (row.status === "AUTO_SUBMITTED") {
        throw new ApiError(
          409,
          ErrorCode.ATTEMPT_TIME_EXPIRED,
          "Time was up, so your last saved answers were submitted.",
        );
      }

      const deadlineMs = getEffectiveDeadlineMs(row, row.duration_min, row.closes_at);
      if (Date.now() > deadlineMs + GRACE_MS) {
        await expireIfPastDeadline(client, row, row.duration_min, row.pass_pct, row.closes_at);
        return { expired: true as const };
      }

      const qIds = parseIdArray(row.question_ids).length
        ? parseIdArray(row.question_ids)
        : parseIdArray(row.test_qids);
      const finalMap =
        input.answers !== undefined
          ? validateSavedAnswers(qIds, input.answers)
          : parseAnswersMap(row.answers_json);

      const submittedAt = new Date().toISOString();
      const graded = await gradeAndFinalizeAttempt(
        client,
        row,
        finalMap,
        row.duration_min,
        row.pass_pct,
        "SUBMITTED",
        submittedAt,
        row.closes_at,
      );

      return {
        expired: false as const,
        attempt_id: graded.id,
        status: graded.status,
        submitted_at: toIso(graded.submitted_at),
      };
    });

    if (outcome.expired) {
      throw new ApiError(
        409,
        ErrorCode.ATTEMPT_TIME_EXPIRED,
        "Time was up, so your last saved answers were submitted.",
      );
    }

    return {
      attempt_id: outcome.attempt_id,
      status: outcome.status,
      submitted_at: outcome.submitted_at,
    };
  },

  async getStudentTestResults(testId: number, studentId: number) {
    const db = getDb();
    const test = await ensureStudentPublishedTest(db, testId, studentId);
    const [attCheck, attemptsRes] = await Promise.all([
      getStudentAttendanceCheck(db, test.batch_id, studentId, test.min_attendance_pct),
      db.query<AttemptRow>(
        `SELECT * FROM test_attempts WHERE test_id = $1 AND student_id = $2 ORDER BY attempt_number ASC, id ASC`,
        [testId, studentId],
      ),
    ]);

    const attempts = await Promise.all(
      attemptsRes.rows.map((a) => expireIfPastDeadline(db, a, test.duration_min, test.pass_pct, test.closes_at)),
    );
    const view = buildStudentTestView(test, attempts, attCheck.eligibility);
    const done = attempts.filter((a) => a.status !== "IN_PROGRESS");
    const { bestAttempt } = evaluateAttemptOutcome(done, test.pass_pct);

    return {
      test: {
        id: test.id,
        title: test.title,
        batch_code: test.batch_code,
        question_count: Number(test.question_count),
        total_marks: test.total_marks != null ? Number(test.total_marks) : null,
      },
      best_score_pct: view.best_score_pct,
      passed: view.passed,
      pass_pct: view.pass_pct,
      best_attempt_number: bestAttempt?.attempt_number ?? null,
      attempts: done.map((a) => ({
        attempt_number: a.attempt_number,
        score_pct: a.score_pct !== null ? Number(a.score_pct) : null,
        correct: a.correct_count,
        total: a.total_count,
        status: a.status,
        submitted_at: a.submitted_at ? toIso(a.submitted_at) : null,
      })),
      test_status: view.test_status,
      attempt_status: view.attempt_status,
      attempts_used: view.attempts_used,
      max_attempts: view.max_attempts,
      can_retake: view.can_retake,
      retake_reason: view.retake_reason,
    };
  },
};
