import { z } from "zod";
import { getDb, withTransaction } from "../db/pool.js";
import {
  addDuplicateOptionIssues,
  findDuplicateMcqOptions,
  isoDateSchema,
} from "../middleware/validate.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { BatchStatus, CourseModuleRow } from "../types/domain.js";
import { signMaterialToken } from "../utils/tokens.js";
import { isSupabaseRef } from "./storageService.js";
import { toStructuredIneligibilityReason, type StructuredIneligibilityReason } from "./certificationService.js";

export type AttendanceStatus = "PRESENT" | "ABSENT";
export type AttendanceEligibility = "MEETS_REQUIREMENT" | "BELOW_REQUIREMENT" | "NOT_EVALUATED";

export interface BatchProjectRulesDto {
  project_mode: "SOLO" | "TEAM" | "BOTH";
  max_team_size: number | null;
  project_required: boolean;
}

export interface LearningBatchSummary {
  id: number;
  batch_code: string;
  program_id: number;
  program_name: string;
  institution_id: number;
  institution_name: string;
  course_id: number;
  course_title: string;
  start_date: string;
  end_date: string;
  status: BatchStatus;
  student_count?: number;
  project_title?: string | null;
  project_brief?: string | null;
  project_deadline?: string | null;
  allow_solo?: boolean | null;
  solo_participant_count?: number | null;
  project_rules?: BatchProjectRulesDto;
}

export interface AttendanceSessionDto {
  id: number;
  batch_id: number;
  date: string;
  time: string | null;
  topic: string;
}

export interface AttendanceSessionDetailDto extends AttendanceSessionDto {
  students: Array<{
    student_id: number;
    full_name: string;
    email: string;
    status: AttendanceStatus | null;
  }>;
}

export interface StudentAttendanceSummaryRow {
  student_id: number;
  full_name: string;
  email: string;
  present: number;
  absent: number;
  total_recorded: number;
  attendance_pct: number | null;
  eligibility: AttendanceEligibility;
  is_flagged: boolean;
}

export interface BatchAttendanceSummaryDto {
  batch: LearningBatchSummary;
  min_attendance_pct: number;
  total_sessions: number;
  average_attendance_pct: number | null;
  students: StudentAttendanceSummaryRow[];
}

export interface TrainerQuestionDto {
  id: number;
  batch_id: number;
  course_id: number;
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: "A" | "B" | "C" | "D";
  created_at: string;
}

export interface StudentEnrollmentCertificateDto {
  status: "NOT_ELIGIBLE" | "ELIGIBLE" | "ISSUED" | "REVOKED" | null;
  certificateUid: string | null;
  issuedAt: string | null;
  reasons: StructuredIneligibilityReason[];
}

export interface StudentEnrollmentDto {
  batch: LearningBatchSummary;
  program: { id: number; name: string };
  progress_pct: number | null;
  completed_modules: number | null;
  total_modules: number | null;
  attendance_pct: number | null;
  min_attendance_pct: number;
  eligibility: AttendanceEligibility;
  certificate: StudentEnrollmentCertificateDto | null;
}

const todayLocalIso = (): string => {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
};

const toIsoDate = (val: unknown): string => {
  if (val instanceof Date) {
    const y = val.getUTCFullYear();
    const m = String(val.getUTCMonth() + 1).padStart(2, "0");
    const d = String(val.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  return String(val ?? "").slice(0, 10);
};

const roundPct = (num: number, den: number): number | null => {
  if (den <= 0) return null;
  return Math.round((num / den) * 1000) / 10;
};

const computeEligibility = (
  attendancePct: number | null,
  minAttendancePct: number,
): AttendanceEligibility => {
  if (attendancePct === null) return "NOT_EVALUATED";
  return attendancePct >= minAttendancePct ? "MEETS_REQUIREMENT" : "BELOW_REQUIREMENT";
};

const sessionTimeSchema = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Enter a valid time (HH:mm)");

export const createSessionSchema = z.object({
  date: isoDateSchema,
  time: z.preprocess(
    (v) => (v === "" || v === null ? undefined : v),
    sessionTimeSchema.optional(),
  ),
  topic: z.string().trim().min(1, "Enter the topic").max(200, "Keep it under 200 characters"),
});

export const saveAttendanceSchema = z.object({
  records: z.array(
    z.object({
      student_id: z.coerce.number().int().positive(),
      status: z.enum(["PRESENT", "ABSENT"]),
    }),
  ),
});

const trainerQuestionBaseSchema = z.object({
  question_text: z.string().trim().min(1, "Enter the question").max(1000, "Keep it under 1000 characters"),
  option_a: z.string().trim().min(1, "Enter option A").max(300, "Keep it under 300 characters"),
  option_b: z.string().trim().min(1, "Enter option B").max(300, "Keep it under 300 characters"),
  option_c: z.string().trim().min(1, "Enter option C").max(300, "Keep it under 300 characters"),
  option_d: z.string().trim().min(1, "Enter option D").max(300, "Keep it under 300 characters"),
  correct_option: z.enum(["A", "B", "C", "D"]),
});

export const createTrainerQuestionSchema = trainerQuestionBaseSchema.superRefine((v, ctx) =>
  addDuplicateOptionIssues(v, ctx),
);

export const updateTrainerQuestionSchema = trainerQuestionBaseSchema
  .partial()
  .superRefine((v, ctx) => addDuplicateOptionIssues(v, ctx));

interface BatchAccessRow {
  id: number;
  batch_code: string;
  program_id: number;
  program_name: string;
  min_attendance_pct: number;
  institution_id: number;
  institution_name: string;
  course_id: number;
  course_title: string;
  course_description: string;
  course_is_published: boolean;
  trainer_id: number;
  start_date: unknown;
  end_date: unknown;
  status: BatchStatus;
  project_title: string | null;
  project_brief: string | null;
  project_deadline: Date | string | null;
  allow_solo?: boolean | null;
  solo_participant_count?: number | null;
  project_mode: "SOLO" | "TEAM" | "BOTH";
  max_team_size: number | null;
  project_required: boolean;
}

const toNullableIso = (val: Date | string | null | undefined): string | null => {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const parseRawReasons = (raw: unknown): string[] => {
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
    } catch {
      return [];
    }
  }
  return [];
};

const mapBatchSummary = (
  row: BatchAccessRow,
  studentCount?: number,
  soloParticipantCount?: number,
): LearningBatchSummary => ({
  id: row.id,
  batch_code: row.batch_code,
  program_id: row.program_id,
  program_name: row.program_name,
  institution_id: row.institution_id,
  institution_name: row.institution_name,
  course_id: row.course_id,
  course_title: row.course_title,
  start_date: toIsoDate(row.start_date),
  end_date: toIsoDate(row.end_date),
  status: row.status,
  project_title: row.project_title ?? null,
  project_brief: row.project_brief ?? null,
  project_deadline: toNullableIso(row.project_deadline),
  allow_solo: row.allow_solo === undefined ? null : row.allow_solo === null ? null : Boolean(row.allow_solo),
  ...(soloParticipantCount !== undefined
    ? { solo_participant_count: soloParticipantCount }
    : row.solo_participant_count !== undefined
      ? { solo_participant_count: row.solo_participant_count }
      : {}),
  project_rules: {
    project_mode: row.project_mode,
    max_team_size: row.project_mode === "SOLO" ? null : Number(row.max_team_size ?? 1),
    project_required: Boolean(row.project_required),
  },
  ...(studentCount !== undefined ? { student_count: studentCount } : {}),
});

async function loadBatchRow(batchId: number): Promise<BatchAccessRow> {
  const res = await getDb().query<BatchAccessRow>(
    `SELECT b.id, b.batch_code, b.program_id, p.name AS program_name,
            p.min_attendance_pct, p.project_mode, p.max_team_size, p.project_required,
            b.institution_id, i.name AS institution_name,
            b.course_id, c.title AS course_title, c.description AS course_description,
            c.is_published AS course_is_published, b.trainer_id,
            TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date,
            TO_CHAR(b.end_date, 'YYYY-MM-DD') AS end_date,
            b.status,
            b.project_title, b.project_brief, b.project_deadline, b.allow_solo
     FROM batches b
     JOIN programs p ON p.id = b.program_id
     JOIN institutions i ON i.id = b.institution_id
     JOIN courses c ON c.id = b.course_id
     WHERE b.id = $1`,
    [batchId],
  );
  if (!res.rows[0]) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }
  return res.rows[0];
}

async function requireTrainerBatch(batchId: number, trainerId: number): Promise<BatchAccessRow> {
  const batch = await loadBatchRow(batchId);
  if (batch.trainer_id !== trainerId) {
    throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
  }
  return batch;
}

async function requireStudentBatch(batchId: number, studentId: number): Promise<BatchAccessRow> {
  const batch = await loadBatchRow(batchId);
  const enrolled = await getDb().query<{ id: number }>(
    `SELECT id FROM batch_enrollments
     WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
    [batchId, studentId],
  );
  if (!enrolled.rows[0]) {
    throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
  }
  return batch;
}

async function getSessionWithBatch(
  sessionId: number,
  trainerId: number,
): Promise<{ session: AttendanceSessionDto; batch: BatchAccessRow }> {
  const res = await getDb().query<{
    id: number;
    batch_id: number;
    session_date: unknown;
    session_time: string | null;
    topic: string;
  }>(
    `SELECT id, batch_id, TO_CHAR(session_date, 'YYYY-MM-DD') AS session_date, session_time, topic
     FROM attendance_sessions WHERE id = $1`,
    [sessionId],
  );
  const row = res.rows[0];
  if (!row) {
    throw new ApiError(404, ErrorCode.SESSION_NOT_FOUND, "Attendance session not found.");
  }
  const batch = await requireTrainerBatch(row.batch_id, trainerId);
  return {
    session: {
      id: row.id,
      batch_id: row.batch_id,
      date: toIsoDate(row.session_date),
      time: row.session_time ?? null,
      topic: row.topic,
    },
    batch,
  };
}

async function loadSessionDetail(session: AttendanceSessionDto): Promise<AttendanceSessionDetailDto> {
  const res = await getDb().query<{
    student_id: number;
    full_name: string;
    email: string;
    present: boolean | null;
  }>(
    `SELECT u.id AS student_id, u.full_name, u.email, ar.present
     FROM batch_enrollments be
     JOIN users u ON u.id = be.student_id
     LEFT JOIN attendance_records ar ON ar.session_id = $1 AND ar.student_id = u.id
     WHERE be.batch_id = $2 AND be.removed_at IS NULL
     ORDER BY u.full_name ASC, u.id ASC`,
    [session.id, session.batch_id],
  );

  return {
    ...session,
    students: res.rows.map((r) => ({
      student_id: r.student_id,
      full_name: r.full_name,
      email: r.email,
      status: r.present === true ? "PRESENT" : r.present === false ? "ABSENT" : null,
    })),
  };
}

async function getCourseProgressCounts(
  batchId: number,
  studentId: number,
  courseId: number,
): Promise<{ total_modules: number; completed_count: number; progress_pct: number }> {
  const res = await getDb().query<{ total_modules: number; completed_count: number }>(
    `SELECT
       COUNT(cm.id)::int AS total_modules,
       COUNT(mp.id)::int AS completed_count
     FROM course_modules cm
     LEFT JOIN module_progress mp
       ON mp.module_id = cm.id AND mp.batch_id = $1 AND mp.student_id = $2
     WHERE cm.course_id = $3`,
    [batchId, studentId, courseId],
  );
  const total = Number(res.rows[0]?.total_modules ?? 0);
  const completed = Number(res.rows[0]?.completed_count ?? 0);
  const progressPct = total === 0 ? 0 : Math.round((completed / total) * 100);
  return { total_modules: total, completed_count: completed, progress_pct: progressPct };
}

export const learningService = {
  // ---------------- Trainer ----------------
  async listTrainerBatches(trainerId: number): Promise<LearningBatchSummary[]> {
    const res = await getDb().query<BatchAccessRow & { student_count: number; solo_participant_count: number }>(
      `SELECT b.id, b.batch_code, b.program_id, p.name AS program_name,
              p.min_attendance_pct, p.project_mode, p.max_team_size, p.project_required,
              b.institution_id, i.name AS institution_name,
              b.course_id, c.title AS course_title, c.description AS course_description,
              c.is_published AS course_is_published, b.trainer_id,
              TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date,
              TO_CHAR(b.end_date, 'YYYY-MM-DD') AS end_date,
              b.status,
              b.project_title, b.project_brief, b.project_deadline, b.allow_solo,
              (SELECT COUNT(*)::int FROM project_solo_registrations psr WHERE psr.batch_id = b.id) AS solo_participant_count,
              COUNT(be.id) FILTER (WHERE be.removed_at IS NULL)::int AS student_count
       FROM batches b
       JOIN programs p ON p.id = b.program_id
       JOIN institutions i ON i.id = b.institution_id
       JOIN courses c ON c.id = b.course_id
       LEFT JOIN batch_enrollments be ON be.batch_id = b.id
       WHERE b.trainer_id = $1
       GROUP BY b.id, p.name, p.min_attendance_pct, p.project_mode, p.max_team_size, p.project_required,
                i.name, c.title, c.description, c.is_published
       ORDER BY CASE WHEN b.status = 'ACTIVE' THEN 0 ELSE 1 END, b.start_date DESC, b.id DESC`,
      [trainerId],
    );
    return res.rows.map((r) =>
      mapBatchSummary(r, Number(r.student_count ?? 0), Number(r.solo_participant_count ?? 0)),
    );
  },

  async getTrainerSummary(trainerId: number): Promise<{
    total_batches: number;
    active_batches: number;
    closed_batches: number;
    total_students: number;
  }> {
    const res = await getDb().query<{
      total_batches: number;
      active_batches: number;
      closed_batches: number;
      total_students: number;
    }>(
      `SELECT
         COUNT(DISTINCT b.id)::int AS total_batches,
         COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'ACTIVE')::int AS active_batches,
         COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'CLOSED')::int AS closed_batches,
         COUNT(DISTINCT be.student_id) FILTER (WHERE be.removed_at IS NULL)::int AS total_students
       FROM batches b
       LEFT JOIN batch_enrollments be ON be.batch_id = b.id
       WHERE b.trainer_id = $1`,
      [trainerId],
    );
    return res.rows[0] ?? { total_batches: 0, active_batches: 0, closed_batches: 0, total_students: 0 };
  },

  async listAttendanceSessions(batchId: number, trainerId: number): Promise<AttendanceSessionDto[]> {
    await requireTrainerBatch(batchId, trainerId);
    const res = await getDb().query<{
      id: number;
      batch_id: number;
      session_date: unknown;
      session_time: string | null;
      topic: string;
    }>(
      `SELECT id, batch_id, TO_CHAR(session_date, 'YYYY-MM-DD') AS session_date, session_time, topic
       FROM attendance_sessions
       WHERE batch_id = $1
       ORDER BY session_date DESC, session_time DESC NULLS LAST, id DESC`,
      [batchId],
    );
    return res.rows.map((r) => ({
      id: r.id,
      batch_id: r.batch_id,
      date: toIsoDate(r.session_date),
      time: r.session_time ?? null,
      topic: r.topic,
    }));
  },

  async createAttendanceSession(
    batchId: number,
    trainerId: number,
    input: z.infer<typeof createSessionSchema>,
  ): Promise<AttendanceSessionDto> {
    const batch = await requireTrainerBatch(batchId, trainerId);
    if (batch.status !== "ACTIVE") {
      throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed and sessions cannot be added.");
    }

    const batchStartDate = toIsoDate(batch.start_date);
    if (input.date < batchStartDate) {
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        `The session date cannot be before the batch start date (${batchStartDate}).`,
        { fields: { date: [`The date can't be before the batch start date (${batchStartDate})`] } },
      );
    }

    if (input.date > todayLocalIso()) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "The session date cannot be in the future.", {
        fields: { date: ["The date can't be in the future"] },
      });
    }

    const db = getDb();
    const existing = await db.query<{ id: number }>(
      `SELECT id FROM attendance_sessions WHERE batch_id = $1 AND session_date = $2::date`,
      [batchId, input.date],
    );
    if (existing.rows[0]) {
      throw new ApiError(
        409,
        ErrorCode.DUPLICATE_SESSION,
        "A session already exists for this date.",
        { session_id: existing.rows[0].id },
      );
    }

    try {
      const inserted = await db.query<{
        id: number;
        batch_id: number;
        session_date: unknown;
        session_time: string | null;
        topic: string;
      }>(
        `INSERT INTO attendance_sessions (batch_id, session_date, session_time, topic, created_by)
         VALUES ($1, $2::date, $3, $4, $5)
         RETURNING id, batch_id, TO_CHAR(session_date, 'YYYY-MM-DD') AS session_date, session_time, topic`,
        [batchId, input.date, input.time ?? null, input.topic, trainerId],
      );
      const row = inserted.rows[0];
      return {
        id: row.id,
        batch_id: row.batch_id,
        date: toIsoDate(row.session_date),
        time: row.session_time ?? null,
        topic: row.topic,
      };
    } catch (err) {
      const pgErr = err as { code?: string };
      if (pgErr.code === "23505") {
        const dup = await db.query<{ id: number }>(
          `SELECT id FROM attendance_sessions WHERE batch_id = $1 AND session_date = $2::date`,
          [batchId, input.date],
        );
        throw new ApiError(
          409,
          ErrorCode.DUPLICATE_SESSION,
          "A session already exists for this date.",
          dup.rows[0] ? { session_id: dup.rows[0].id } : {},
        );
      }
      throw err;
    }
  },

  async getAttendanceSession(sessionId: number, trainerId: number): Promise<AttendanceSessionDetailDto> {
    const { session } = await getSessionWithBatch(sessionId, trainerId);
    return loadSessionDetail(session);
  },

  async saveAttendanceSession(
    sessionId: number,
    trainerId: number,
    input: z.infer<typeof saveAttendanceSchema>,
  ): Promise<AttendanceSessionDetailDto> {
    const { session, batch } = await getSessionWithBatch(sessionId, trainerId);
    if (batch.status !== "ACTIVE") {
      throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed and attendance cannot be updated.");
    }

    const deduped = new Map<number, AttendanceStatus>();
    for (const r of input.records) {
      deduped.set(r.student_id, r.status);
    }

    const studentIds = [...deduped.keys()];
    if (studentIds.length > 0) {
      const enrolledRes = await getDb().query<{ student_id: number }>(
        `SELECT student_id FROM batch_enrollments
         WHERE batch_id = $1 AND removed_at IS NULL AND student_id = ANY($2::int[])`,
        [session.batch_id, studentIds],
      );
      if (enrolledRes.rows.length !== studentIds.length) {
        throw new ApiError(
          400,
          ErrorCode.VALIDATION_ERROR,
          "One or more students do not belong to this batch.",
        );
      }
    }

    await withTransaction(async (client) => {
      await client.query(`DELETE FROM attendance_records WHERE session_id = $1`, [sessionId]);
      for (const [studentId, status] of deduped.entries()) {
        await client.query(
          `INSERT INTO attendance_records (session_id, student_id, present)
           VALUES ($1, $2, $3)`,
          [sessionId, studentId, status === "PRESENT"],
        );
      }
    });

    return loadSessionDetail(session);
  },

  async getBatchAttendanceSummary(batchId: number, trainerId: number): Promise<BatchAttendanceSummaryDto> {
    const batch = await requireTrainerBatch(batchId, trainerId);
    const db = getDb();

    const [sessionsRes, rowsRes] = await Promise.all([
      db.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM attendance_sessions WHERE batch_id = $1`,
        [batchId],
      ),
      db.query<{
        student_id: number;
        full_name: string;
        email: string;
        present: number;
        absent: number;
      }>(
        `SELECT
           u.id AS student_id,
           u.full_name,
           u.email,
           COUNT(ar.id) FILTER (WHERE ar.present = TRUE)::int AS present,
           COUNT(ar.id) FILTER (WHERE ar.present = FALSE)::int AS absent
         FROM batch_enrollments be
         JOIN users u ON u.id = be.student_id
         LEFT JOIN attendance_sessions s ON s.batch_id = be.batch_id
         LEFT JOIN attendance_records ar ON ar.session_id = s.id AND ar.student_id = u.id
         WHERE be.batch_id = $1 AND be.removed_at IS NULL
         GROUP BY u.id, u.full_name, u.email
         ORDER BY u.full_name ASC, u.id ASC`,
        [batchId],
      ),
    ]);

    const minPct = Number(batch.min_attendance_pct);
    const students: StudentAttendanceSummaryRow[] = rowsRes.rows.map((r) => {
      const present = Number(r.present ?? 0);
      const absent = Number(r.absent ?? 0);
      const totalRecorded = present + absent;
      const pct = roundPct(present, totalRecorded);
      const eligibility = computeEligibility(pct, minPct);
      return {
        student_id: r.student_id,
        full_name: r.full_name,
        email: r.email,
        present,
        absent,
        total_recorded: totalRecorded,
        attendance_pct: pct,
        eligibility,
        is_flagged: eligibility === "BELOW_REQUIREMENT",
      };
    });

    const evaluated = students.filter((s) => s.attendance_pct !== null);
    const avgPct =
      evaluated.length === 0
        ? null
        : Math.round(
            (evaluated.reduce((sum, s) => sum + (s.attendance_pct ?? 0), 0) / evaluated.length) * 10,
          ) / 10;

    return {
      batch: mapBatchSummary(batch, students.length),
      min_attendance_pct: minPct,
      total_sessions: Number(sessionsRes.rows[0]?.total ?? 0),
      average_attendance_pct: avgPct,
      students,
    };
  },

  async listBatchQuestions(batchId: number, trainerId: number): Promise<TrainerQuestionDto[]> {
    const batch = await requireTrainerBatch(batchId, trainerId);
    const res = await getDb().query<TrainerQuestionDto & { batch_id: number | null }>(
      `SELECT id, COALESCE(batch_id, $1)::int AS batch_id, course_id,
              question_text, option_a, option_b, option_c, option_d, correct_option, created_at
       FROM question_bank
       WHERE is_retired = FALSE AND (batch_id = $1 OR (batch_id IS NULL AND course_id = $2))
       ORDER BY id DESC`,
      [batchId, batch.course_id],
    );
    return res.rows.map((r) => ({ ...r, batch_id: r.batch_id ?? batchId }));
  },

  async createBatchQuestion(
    batchId: number,
    trainerId: number,
    input: z.infer<typeof createTrainerQuestionSchema>,
  ): Promise<TrainerQuestionDto> {
    const batch = await requireTrainerBatch(batchId, trainerId);
    if (batch.status !== "ACTIVE") {
      throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed and questions cannot be added.");
    }

    const res = await getDb().query<TrainerQuestionDto>(
      `INSERT INTO question_bank (
         course_id, batch_id, created_by,
         question_text, option_a, option_b, option_c, option_d, correct_option
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING id, batch_id, course_id, question_text, option_a, option_b, option_c, option_d, correct_option, created_at`,
      [
        batch.course_id,
        batchId,
        trainerId,
        input.question_text,
        input.option_a,
        input.option_b,
        input.option_c,
        input.option_d,
        input.correct_option,
      ],
    );
    return res.rows[0];
  },

  async updateBatchQuestion(
    batchId: number,
    questionId: number,
    trainerId: number,
    input: z.infer<typeof updateTrainerQuestionSchema>,
  ): Promise<TrainerQuestionDto> {
    const batch = await requireTrainerBatch(batchId, trainerId);
    if (batch.status !== "ACTIVE") {
      throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed and questions cannot be edited.");
    }

    const db = getDb();
    const existingRes = await db.query<TrainerQuestionDto & { batch_id: number | null }>(
      `SELECT id, batch_id, course_id, question_text, option_a, option_b, option_c, option_d, correct_option, created_at
       FROM question_bank
       WHERE id = $1 AND is_retired = FALSE AND (batch_id = $2 OR (batch_id IS NULL AND course_id = $3))`,
      [questionId, batchId, batch.course_id],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Question not found.");
    }

    const mergedOptions = {
      option_a: input.option_a ?? existing.option_a,
      option_b: input.option_b ?? existing.option_b,
      option_c: input.option_c ?? existing.option_c,
      option_d: input.option_d ?? existing.option_d,
    };
    const dups = findDuplicateMcqOptions(mergedOptions);
    if (dups.length > 0) {
      const fields: Record<string, string[]> = {};
      for (const d of dups) {
        fields[d.key] = [`Duplicate of Option ${d.duplicateOf}. All options must be different.`];
      }
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Options must all be different.", { fields });
    }

    const updated = await db.query<TrainerQuestionDto & { batch_id: number | null }>(
      `UPDATE question_bank
       SET question_text = $1,
           option_a = $2,
           option_b = $3,
           option_c = $4,
           option_d = $5,
           correct_option = $6,
           updated_at = NOW()
       WHERE id = $7
       RETURNING id, batch_id, course_id, question_text, option_a, option_b, option_c, option_d, correct_option, created_at`,
      [
        input.question_text ?? existing.question_text,
        mergedOptions.option_a,
        mergedOptions.option_b,
        mergedOptions.option_c,
        mergedOptions.option_d,
        input.correct_option ?? existing.correct_option,
        questionId,
      ],
    );
    const row = updated.rows[0];
    return { ...row, batch_id: row.batch_id ?? batchId };
  },

  async deleteBatchQuestion(
    batchId: number,
    questionId: number,
    trainerId: number,
  ): Promise<{ id: number; deleted: true }> {
    const batch = await requireTrainerBatch(batchId, trainerId);
    if (batch.status !== "ACTIVE") {
      throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed and questions cannot be deleted.");
    }

    return withTransaction(async (client) => {
      const existingRes = await client.query<{
        id: number;
        batch_id: number | null;
        course_id: number;
        module_id: number | null;
      }>(
        `SELECT id, batch_id, course_id, module_id
         FROM question_bank
         WHERE id = $1 AND (batch_id = $2 OR (batch_id IS NULL AND course_id = $3))`,
        [questionId, batchId, batch.course_id],
      );
      const existing = existingRes.rows[0];
      if (!existing) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Question not found.");
      }

      const publishedTestRes = await client.query<{ id: number; title: string }>(
        `SELECT id, title
         FROM tests
         WHERE is_published = TRUE
           AND question_ids @> to_jsonb(ARRAY[$1::int])
         LIMIT 1`,
        [questionId],
      );
      if (publishedTestRes.rows[0]) {
        throw new ApiError(
          409,
          ErrorCode.QUESTION_IN_USE,
          `This question is already published under "${publishedTestRes.rows[0].title}" and cannot be deleted.`,
        );
      }

      if (existing.batch_id === null) {
        const scheduledCourseTest = await client.query<{ id: number; title: string }>(
          `SELECT t.id, t.title
           FROM test_schedules ts
           JOIN tests t ON t.id = ts.test_id
           WHERE t.course_id = $1
             AND t.batch_id IS NULL
             AND (
               jsonb_array_length(t.module_ids) = 0
               OR ($2::int IS NOT NULL AND t.module_ids @> to_jsonb(ARRAY[$2::int]))
             )
           LIMIT 1`,
          [existing.course_id, existing.module_id],
        );
        if (scheduledCourseTest.rows[0]) {
          throw new ApiError(
            409,
            ErrorCode.QUESTION_IN_USE,
            `This question is already published under "${scheduledCourseTest.rows[0].title}" and cannot be deleted.`,
          );
        }
      }

      const attemptRes = await client.query<{ id: number }>(
        `SELECT id FROM test_attempts
         WHERE question_ids @> to_jsonb(ARRAY[$1::int])
         LIMIT 1`,
        [questionId],
      );
      if (attemptRes.rows[0]) {
        throw new ApiError(
          409,
          ErrorCode.QUESTION_IN_USE,
          "This question is already used in a student test attempt and cannot be deleted.",
        );
      }

      // Clean up references from unpublished draft tests if any
      const draftTestsRes = await client.query<{ id: number; question_ids: unknown }>(
        `SELECT id, question_ids FROM tests
         WHERE is_published = FALSE
           AND question_ids @> to_jsonb(ARRAY[$1::int])`,
        [questionId],
      );
      for (const dt of draftTestsRes.rows) {
        const currentIds = Array.isArray(dt.question_ids)
          ? (dt.question_ids as unknown[]).map(Number).filter((n) => Number.isInteger(n) && n !== questionId)
          : [];
        await client.query(
          `UPDATE tests SET question_ids = $1::jsonb, updated_at = NOW() WHERE id = $2`,
          [JSON.stringify(currentIds), dt.id],
        );
      }

      await client.query(`DELETE FROM question_bank WHERE id = $1`, [questionId]);
      return { id: questionId, deleted: true };
    });
  },

  // ---------------- Student ----------------
  async listStudentEnrollments(studentId: number): Promise<StudentEnrollmentDto[]> {
    const db = getDb();
    const res = await db.query<
      BatchAccessRow & {
        total_modules: number;
        completed_modules: number;
        present_count: number;
        absent_count: number;
        cert_id: number | null;
        cert_status: "NOT_ELIGIBLE" | "ELIGIBLE" | "ISSUED" | "REVOKED" | null;
        cert_uid: string | null;
        cert_issued_at: Date | string | null;
        cert_reasons: unknown;
      }
    >(
      `SELECT
         b.id, b.batch_code, b.program_id, p.name AS program_name,
         p.min_attendance_pct, p.project_mode, p.max_team_size, p.project_required,
         b.institution_id, i.name AS institution_name,
         b.course_id, c.title AS course_title, c.description AS course_description,
         c.is_published AS course_is_published, b.trainer_id,
         TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date,
         TO_CHAR(b.end_date, 'YYYY-MM-DD') AS end_date,
         b.status,
         b.project_title, b.project_brief, b.project_deadline, b.allow_solo,
         cert.id AS cert_id,
         cert.status AS cert_status,
         cert.certificate_uid AS cert_uid,
         cert.issued_at AS cert_issued_at,
         cert.rejection_reasons AS cert_reasons,
         (SELECT COUNT(*)::int FROM course_modules cm WHERE cm.course_id = b.course_id) AS total_modules,
         (SELECT COUNT(*)::int FROM module_progress mp
          JOIN course_modules cm ON cm.id = mp.module_id
          WHERE mp.batch_id = b.id AND mp.student_id = $1 AND cm.course_id = b.course_id) AS completed_modules,
         (SELECT COUNT(*)::int FROM attendance_records ar
          JOIN attendance_sessions s ON s.id = ar.session_id
          WHERE s.batch_id = b.id AND ar.student_id = $1 AND ar.present = TRUE) AS present_count,
         (SELECT COUNT(*)::int FROM attendance_records ar
          JOIN attendance_sessions s ON s.id = ar.session_id
          WHERE s.batch_id = b.id AND ar.student_id = $1 AND ar.present = FALSE) AS absent_count
       FROM batch_enrollments be
       JOIN batches b ON b.id = be.batch_id
       JOIN programs p ON p.id = b.program_id
       JOIN institutions i ON i.id = b.institution_id
       JOIN courses c ON c.id = b.course_id
       LEFT JOIN certificates cert ON cert.batch_id = b.id AND cert.student_id = $1
       WHERE be.student_id = $1 AND be.removed_at IS NULL
       ORDER BY p.name ASC, p.id ASC, CASE WHEN b.status = 'ACTIVE' THEN 0 ELSE 1 END, b.start_date DESC, b.id DESC`,
      [studentId],
    );

    return res.rows.map((r) => {
      const totalMod = Number(r.total_modules ?? 0);
      const doneMod = Number(r.completed_modules ?? 0);
      const progressPct =
        !r.course_is_published || totalMod === 0 ? null : Math.round((doneMod / totalMod) * 100);

      const present = Number(r.present_count ?? 0);
      const absent = Number(r.absent_count ?? 0);
      const attendancePct = roundPct(present, present + absent);
      const minPct = Number(r.min_attendance_pct);
      const certificate: StudentEnrollmentCertificateDto | null =
        r.status === "CLOSED" && r.cert_id && r.cert_status
          ? {
              status: r.cert_status,
              certificateUid: r.cert_uid ?? null,
              issuedAt: toNullableIso(r.cert_issued_at),
              reasons: parseRawReasons(r.cert_reasons).map(toStructuredIneligibilityReason),
            }
          : null;

      return {
        batch: mapBatchSummary(r),
        program: { id: r.program_id, name: r.program_name },
        progress_pct: progressPct,
        completed_modules: r.course_is_published && totalMod > 0 ? doneMod : null,
        total_modules: r.course_is_published && totalMod > 0 ? totalMod : null,
        attendance_pct: attendancePct,
        min_attendance_pct: minPct,
        eligibility: computeEligibility(attendancePct, minPct),
        certificate,
      };
    });
  },

  async getStudentSummary(studentId: number): Promise<{
    total_programs: number;
    total_batches: number;
    active_batches: number;
    closed_batches: number;
    upcoming_tests: Array<{
      id: number;
      title: string;
      batch_code: string;
      starts_at: string;
      ends_at: string;
      status: "UPCOMING" | "AVAILABLE" | "COMPLETED";
    }>;
    certificates: Array<{
      batch_id: number;
      batch_code: string;
      program_name: string;
      status: "ELIGIBLE" | "NOT_ELIGIBLE" | "PENDING";
      certificate_status: "NOT_ELIGIBLE" | "ELIGIBLE" | "ISSUED" | "REVOKED" | "PENDING";
      certificate_uid: string | null;
      issued_at: string | null;
      pdf_url: string | null;
      rejection_reasons: string[];
    }>;
  }> {
    const db = getDb();
    const [batchRes, testsRes, certsRes] = await Promise.all([
      db.query<{
        total_programs: number;
        total_batches: number;
        active_batches: number;
        closed_batches: number;
      }>(
        `SELECT
           COUNT(DISTINCT b.program_id)::int AS total_programs,
           COUNT(DISTINCT b.id)::int AS total_batches,
           COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'ACTIVE')::int AS active_batches,
           COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'CLOSED')::int AS closed_batches
         FROM batch_enrollments be
         JOIN batches b ON b.id = be.batch_id
         WHERE be.student_id = $1 AND be.removed_at IS NULL`,
        [studentId],
      ),
      db.query<{
        id: number;
        title: string;
        batch_code: string;
        starts_at: Date | string;
        ends_at: Date | string;
        submitted_count: number;
      }>(
        `SELECT
           ts.id,
           t.title,
           b.batch_code,
           ts.open_at AS starts_at,
           ts.close_at AS ends_at,
           COUNT(ta.id) FILTER (WHERE ta.status IN ('SUBMITTED', 'AUTO_SUBMITTED'))::int AS submitted_count
         FROM test_schedules ts
         JOIN tests t ON t.id = ts.test_id
         JOIN batches b ON b.id = ts.batch_id
         JOIN batch_enrollments be ON be.batch_id = b.id
         LEFT JOIN test_attempts ta ON ta.schedule_id = ts.id AND ta.student_id = $1
         WHERE be.student_id = $1 AND be.removed_at IS NULL
           AND t.status = 'READY'
           AND ts.close_at >= NOW()
         GROUP BY ts.id, t.title, b.batch_code, ts.open_at, ts.close_at
         ORDER BY ts.open_at ASC`,
        [studentId],
      ),
      db.query<{
        batch_id: number;
        batch_code: string;
        program_name: string;
        is_eligible: boolean | null;
        cert_status: "NOT_ELIGIBLE" | "ELIGIBLE" | "ISSUED" | "REVOKED" | null;
        certificate_uid: string | null;
        issued_at: Date | string | null;
        pdf_url: string | null;
        rejection_reasons: unknown;
      }>(
        `SELECT
           b.id AS batch_id,
           b.batch_code,
           p.name AS program_name,
           c.is_eligible,
           c.status AS cert_status,
           c.certificate_uid,
           c.issued_at,
           c.pdf_url,
           c.rejection_reasons
         FROM batch_enrollments be
         JOIN batches b ON b.id = be.batch_id
         JOIN programs p ON p.id = b.program_id
         LEFT JOIN certificates c ON c.batch_id = b.id AND c.student_id = $1
         WHERE be.student_id = $1
           AND be.removed_at IS NULL
           AND (c.id IS NOT NULL OR b.status = 'CLOSED')
         ORDER BY b.end_date DESC, b.id DESC`,
        [studentId],
      ),
    ]);

    const nowMs = Date.now();
    const upcomingTests = testsRes.rows.map((r) => {
      const startsIso = r.starts_at instanceof Date ? r.starts_at.toISOString() : String(r.starts_at);
      const endsIso = r.ends_at instanceof Date ? r.ends_at.toISOString() : String(r.ends_at);
      const status: "UPCOMING" | "AVAILABLE" | "COMPLETED" =
        Number(r.submitted_count) > 0
          ? "COMPLETED"
          : new Date(startsIso).getTime() <= nowMs
            ? "AVAILABLE"
            : "UPCOMING";
      return {
        id: r.id,
        title: r.title,
        batch_code: r.batch_code,
        starts_at: startsIso,
        ends_at: endsIso,
        status,
      };
    });

    const certificates = certsRes.rows.map((r) => {
      const reasons = Array.isArray(r.rejection_reasons)
        ? r.rejection_reasons.map((x) => String(x))
        : [];
      const lifecycle = (r.cert_status ?? "PENDING") as
        | "NOT_ELIGIBLE"
        | "ELIGIBLE"
        | "ISSUED"
        | "REVOKED"
        | "PENDING";
      return {
        batch_id: r.batch_id,
        batch_code: r.batch_code,
        program_name: r.program_name,
        status: (
          lifecycle === "ISSUED" || (r.is_eligible === true && lifecycle !== "REVOKED" && lifecycle !== "ELIGIBLE")
            ? "ELIGIBLE"
            : lifecycle === "REVOKED" || r.is_eligible === false
              ? "NOT_ELIGIBLE"
              : "PENDING"
        ) as "ELIGIBLE" | "NOT_ELIGIBLE" | "PENDING",
        certificate_status: lifecycle,
        certificate_uid: r.certificate_uid ?? null,
        issued_at:
          r.issued_at instanceof Date
            ? r.issued_at.toISOString()
            : r.issued_at
              ? String(r.issued_at)
              : null,
        pdf_url: r.pdf_url ?? null,
        rejection_reasons: reasons,
      };
    });

    return {
      total_programs: Number(batchRes.rows[0]?.total_programs ?? 0),
      total_batches: Number(batchRes.rows[0]?.total_batches ?? 0),
      active_batches: Number(batchRes.rows[0]?.active_batches ?? 0),
      closed_batches: Number(batchRes.rows[0]?.closed_batches ?? 0),
      upcoming_tests: upcomingTests,
      certificates,
    };
  },

  async getStudentBatchCourse(batchId: number, studentId: number, originBaseUrl = "") {
    const batch = await requireStudentBatch(batchId, studentId);
    if (!batch.course_is_published) {
      throw new ApiError(409, ErrorCode.COURSE_NOT_PUBLISHED, "This course is not published yet.");
    }

    const db = getDb();
    const [userRes, modulesRes, progressRes] = await Promise.all([
      db.query<{ id: number; email: string; token_version: number }>(
        `SELECT id, email, token_version FROM users WHERE id = $1`,
        [studentId],
      ),
      db.query<CourseModuleRow>(
        `SELECT * FROM course_modules WHERE course_id = $1 ORDER BY sequence_order ASC, id ASC`,
        [batch.course_id],
      ),
      db.query<{ module_id: number }>(
        `SELECT module_id FROM module_progress WHERE batch_id = $1 AND student_id = $2`,
        [batchId, studentId],
      ),
    ]);

    const userRow = userRes.rows[0];
    const materialToken = userRow
      ? signMaterialToken({
          id: userRow.id,
          role: "STUDENT",
          email: userRow.email,
          token_version: userRow.token_version,
        })
      : "";

    const completedSet = new Set(progressRes.rows.map((r) => r.module_id));
    const modules = modulesRes.rows.map((m) => {
      const isStoredPdf = m.material_url.startsWith("local:") || isSupabaseRef(m.material_url);
      const materialUrl = isStoredPdf
        ? `${originBaseUrl}/api/courses/${m.course_id}/modules/${m.id}/material?token=${encodeURIComponent(materialToken)}`
        : m.material_url;
      const videoUrl = m.video_url?.trim() || null;
      const materials: Array<{ type: "PDF" | "VIDEO_LINK"; url: string; title: string }> = [];
      if (m.material_type === "PDF" && materialUrl) {
        materials.push({ type: "PDF", url: materialUrl, title: m.original_filename ?? m.title });
        if (videoUrl) {
          materials.push({ type: "VIDEO_LINK", url: videoUrl, title: m.title });
        }
      } else if (m.material_type === "VIDEO_LINK" && materialUrl) {
        materials.push({ type: "VIDEO_LINK", url: materialUrl, title: m.title });
      } else if (videoUrl) {
        materials.push({ type: "VIDEO_LINK", url: videoUrl, title: m.title });
      }
      return {
        id: m.id,
        title: m.title,
        sequence_order: m.sequence_order,
        material_type: m.material_type,
        material_url: materialUrl,
        video_url: videoUrl,
        materials,
        original_filename: m.original_filename,
        completed: completedSet.has(m.id),
      };
    });

    const totalModules = modules.length;
    const completedCount = modules.filter((m) => m.completed).length;
    const progressPct = totalModules === 0 ? 0 : Math.round((completedCount / totalModules) * 100);

    return {
      batch: mapBatchSummary(batch),
      course: {
        id: batch.course_id,
        title: batch.course_title,
        description: batch.course_description,
        is_published: batch.course_is_published,
      },
      modules,
      progress_pct: progressPct,
      completed_count: completedCount,
      total_modules: totalModules,
    };
  },

  async completeStudentModule(moduleId: number, studentId: number, preferredBatchId?: number) {
    const db = getDb();
    const modRes = await db.query<{
      id: number;
      course_id: number;
      is_published: boolean;
    }>(
      `SELECT cm.id, cm.course_id, c.is_published
       FROM course_modules cm
       JOIN courses c ON c.id = cm.course_id
       WHERE cm.id = $1`,
      [moduleId],
    );
    const mod = modRes.rows[0];
    if (!mod) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Course module not found.");
    }

    const enrollments = await db.query<{ batch_id: number; status: BatchStatus }>(
      `SELECT b.id AS batch_id, b.status
       FROM batch_enrollments be
       JOIN batches b ON b.id = be.batch_id
       WHERE be.student_id = $1 AND be.removed_at IS NULL AND b.course_id = $2
       ORDER BY CASE WHEN b.status = 'ACTIVE' THEN 0 ELSE 1 END, b.id ASC`,
      [studentId, mod.course_id],
    );

    if (enrollments.rows.length === 0) {
      throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this module.");
    }

    if (!mod.is_published) {
      throw new ApiError(409, ErrorCode.COURSE_NOT_PUBLISHED, "This course is not published yet.");
    }

    const targetBatch = preferredBatchId
      ? enrollments.rows.find((e) => e.batch_id === preferredBatchId)
      : enrollments.rows[0];
    if (!targetBatch) {
      throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
    }

    await db.query(
      `INSERT INTO module_progress (batch_id, student_id, module_id)
       VALUES ($1, $2, $3)
       ON CONFLICT (batch_id, student_id, module_id) DO NOTHING`,
      [targetBatch.batch_id, studentId, moduleId],
    );

    const progress = await getCourseProgressCounts(targetBatch.batch_id, studentId, mod.course_id);
    return {
      module_id: moduleId,
      completed: true,
      ...progress,
    };
  },

  async getStudentAttendanceSummary(batchId: number, studentId: number) {
    const batch = await requireStudentBatch(batchId, studentId);
    const res = await getDb().query<{
      id: number;
      session_date: unknown;
      session_time: string | null;
      topic: string;
      present: boolean | null;
    }>(
      `SELECT
         s.id,
         TO_CHAR(s.session_date, 'YYYY-MM-DD') AS session_date,
         s.session_time,
         s.topic,
         ar.present
       FROM attendance_sessions s
       LEFT JOIN attendance_records ar ON ar.session_id = s.id AND ar.student_id = $2
       WHERE s.batch_id = $1
       ORDER BY s.session_date DESC, s.session_time DESC NULLS LAST, s.id DESC`,
      [batchId, studentId],
    );

    let present = 0;
    let absent = 0;
    const sessions = res.rows.map((r) => {
      let status: AttendanceStatus | null = null;
      if (r.present === true) {
        status = "PRESENT";
        present += 1;
      } else if (r.present === false) {
        status = "ABSENT";
        absent += 1;
      }
      return {
        id: r.id,
        date: toIsoDate(r.session_date),
        time: r.session_time ?? null,
        topic: r.topic,
        status,
      };
    });

    const totalRecorded = present + absent;
    const attendancePct = roundPct(present, totalRecorded);
    const minPct = Number(batch.min_attendance_pct);
    const eligibility = computeEligibility(attendancePct, minPct);

    return {
      batch: mapBatchSummary(batch),
      min_attendance_pct: minPct,
      present,
      absent,
      total_recorded: totalRecorded,
      attendance_pct: attendancePct,
      eligibility,
      is_flagged: eligibility === "BELOW_REQUIREMENT",
      sessions,
    };
  },
};
