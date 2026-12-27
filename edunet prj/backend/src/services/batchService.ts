import { z } from "zod";
import { getDb, withTransaction, type Queryable } from "../db/pool.js";
import { isoDateSchema } from "../middleware/validate.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { AuthUser, BatchStatus, PublicUserSummary } from "../types/domain.js";
import { deriveProgramPrefix, formatBatchCode } from "../utils/batchCode.js";
import { USER_DIRECTORY_SELECT } from "./userService.js";

export const createBatchSchema = z
  .object({
    program_id: z.coerce.number().int().positive(),
    institution_id: z.coerce.number().int().positive(),
    course_id: z.coerce.number().int().positive(),
    trainer_id: z.coerce.number().int().positive(),
    start_date: isoDateSchema,
    end_date: isoDateSchema,
  })
  .refine((v) => v.end_date > v.start_date, {
    path: ["end_date"],
    message: "End date must be after start date.",
  });

export const updateBatchSchema = z.object({
  program_id: z.coerce.number().int().positive().optional(),
  institution_id: z.coerce.number().int().positive().optional(),
  course_id: z.coerce.number().int().positive().optional(),
  trainer_id: z.coerce.number().int().positive().optional(),
  start_date: isoDateSchema.optional(),
  end_date: isoDateSchema.optional(),
});

export const updateProjectConfigSchema = z
  .object({
    project_title: z
      .string()
      .trim()
      .min(1, "Project title is required.")
      .max(200, "Project title must be under 200 characters.")
      .optional(),
    project_brief: z
      .string()
      .trim()
      .min(1, "Project brief is required.")
      .max(5000, "Project brief must be under 5000 characters.")
      .optional(),
    project_deadline: z.string().trim().min(1, "Project deadline is required.").optional(),
    allow_solo: z.boolean().optional(),
  })
  .strict()
  .refine(
    (v) =>
      v.project_title !== undefined ||
      v.project_brief !== undefined ||
      v.project_deadline !== undefined ||
      v.allow_solo !== undefined,
    { message: "Provide at least one project configuration field to update." },
  );

export interface BatchDetail {
  id: number;
  batch_code: string;
  program_id: number;
  program_name: string;
  program_is_active: boolean;
  program_sponsor: string;
  eligibility_years: number[];
  eligibility_branches: string[];
  eligibility_gender: string;
  min_attendance_pct: number;
  pass_pct: number;
  max_retakes: number;
  project_mode: string;
  max_team_size: number;
  project_required: boolean;
  institution_id: number;
  institution_name: string;
  institution_code: string;
  institution_is_active: boolean;
  course_id: number;
  course_title: string;
  trainer_id: number;
  trainer_name: string;
  trainer_email: string;
  start_date: string;
  end_date: string;
  project_title: string | null;
  project_brief: string | null;
  project_deadline: string | null;
  allow_solo?: boolean | null;
  solo_participant_count?: number;
  project_rules?: {
    project_mode: string;
    max_team_size: number | null;
    project_required: boolean;
  };
  status: BatchStatus;
  closed_at?: string | null;
  can_close?: boolean;
  close_blocked_reason?: string | null;
  cert_generation_status?: string;
  cert_evaluation_error?: string | null;
  student_count: number;
  created_at: string;
  updated_at: string;
}

const BATCH_SELECT = `
  SELECT
    b.id,
    b.batch_code,
    b.program_id,
    p.name AS program_name,
    p.is_active AS program_is_active,
    p.sponsor AS program_sponsor,
    p.eligibility_years,
    p.eligibility_branches,
    p.eligibility_gender,
    p.min_attendance_pct,
    p.pass_pct,
    p.max_retakes,
    p.project_mode,
    p.max_team_size,
    p.project_required,
    b.institution_id,
    i.name AS institution_name,
    i.code AS institution_code,
    i.is_active AS institution_is_active,
    b.course_id,
    c.title AS course_title,
    b.trainer_id,
    u.full_name AS trainer_name,
    u.email AS trainer_email,
    b.start_date,
    b.end_date,
    b.project_title,
    b.project_brief,
    b.project_deadline,
    b.allow_solo,
    b.closed_at,
    b.status,
    b.cert_generation_status,
    b.cert_evaluation_error,
    (SELECT COUNT(*)::int FROM project_solo_registrations psr WHERE psr.batch_id = b.id) AS solo_participant_count,
    COALESCE(COUNT(DISTINCT be.student_id) FILTER (WHERE be.removed_at IS NULL), 0)::int AS student_count,
    b.created_at,
    b.updated_at
  FROM batches b
  JOIN programs p ON p.id = b.program_id
  JOIN institutions i ON i.id = b.institution_id
  JOIN courses c ON c.id = b.course_id
  JOIN users u ON u.id = b.trainer_id
  LEFT JOIN batch_enrollments be ON be.batch_id = b.id
`;

const toDateOnly = (val: string | Date): string =>
  val instanceof Date ? val.toISOString().slice(0, 10) : String(val).slice(0, 10);

const toNullableIso = (val: string | Date | null | undefined): string | null => {
  if (val == null) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const serializeBatch = (b: BatchDetail): BatchDetail => {
  const closedAt = toNullableIso(b.closed_at);
  const canClose = b.status === "ACTIVE" && b.cert_generation_status !== "IN_PROGRESS";
  const closeBlockedReason =
    b.status === "CLOSED"
      ? "This batch is already closed."
      : b.cert_generation_status === "IN_PROGRESS"
        ? "Certificate generation is currently in progress."
        : null;
  return {
    ...b,
    start_date: toDateOnly(b.start_date),
    end_date: toDateOnly(b.end_date),
    project_title: b.project_title ?? null,
    project_brief: b.project_brief ?? null,
    project_deadline: toNullableIso(b.project_deadline),
    allow_solo: b.allow_solo === undefined ? null : b.allow_solo === null ? null : Boolean(b.allow_solo),
    solo_participant_count: Number(b.solo_participant_count ?? 0),
    closed_at: closedAt,
    can_close: canClose,
    close_blocked_reason: closeBlockedReason,
    cert_evaluation_error: b.cert_evaluation_error ?? null,
    project_rules: {
      project_mode: b.project_mode,
      max_team_size: b.project_mode === "SOLO" ? null : Number(b.max_team_size),
      project_required: Boolean(b.project_required),
    },
    min_attendance_pct: Number(b.min_attendance_pct),
    pass_pct: Number(b.pass_pct),
    max_retakes: Number(b.max_retakes),
    max_team_size: Number(b.max_team_size),
    student_count: Number(b.student_count ?? 0),
  };
};

function parseProjectDeadlineIso(raw: string, startDate: string, endDate: string): string {
  const trimmed = raw.trim();
  const isDateOnly = /^\d{4}-\d{2}-\d{2}$/.test(trimmed);
  let deadlineMs: number;
  if (isDateOnly) {
    const parsed = isoDateSchema.safeParse(trimmed);
    if (!parsed.success) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Enter a valid project deadline.", {
        field: "project_deadline",
        fields: { project_deadline: ["Enter a valid calendar date."] },
      });
    }
    deadlineMs = Date.parse(`${trimmed}T23:59:59.999Z`);
  } else {
    deadlineMs = Date.parse(trimmed);
    if (!Number.isFinite(deadlineMs)) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Enter a valid project deadline.", {
        field: "project_deadline",
        fields: { project_deadline: ["Enter a valid date or ISO timestamp."] },
      });
    }
  }

  const batchStartMs = Date.parse(`${startDate}T00:00:00.000Z`);
  const batchEndMs = Date.parse(`${endDate}T23:59:59.999Z`);
  if (deadlineMs < batchStartMs || deadlineMs > batchEndMs) {
    throw new ApiError(
      400,
      ErrorCode.VALIDATION_ERROR,
      `Project deadline must fall between ${startDate} and ${endDate}.`,
      {
        field: "project_deadline",
        fields: {
          project_deadline: [`Project deadline must fall between ${startDate} and ${endDate}.`],
        },
      },
    );
  }
  return new Date(deadlineMs).toISOString();
}

const ensureBatchAccess = (batch: { trainer_id: number }, user: AuthUser) => {
  if (user.role === "SUPER_ADMIN") return;
  if (user.role === "TRAINER" && batch.trainer_id === user.id) return;
  throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to this batch.");
};

const validateBatchDates = (startDate: string, endDate: string) => {
  if (endDate <= startDate) {
    throw new ApiError(
      400,
      ErrorCode.INVALID_BATCH_DATES,
      "End date must be after start date.",
      { field: "end_date" },
    );
  }
};

const validateProgramForBatch = async (client: Queryable, programId: number) => {
  const res = await client.query<{ id: number; name: string; code_prefix: string; is_active: boolean }>(
    `SELECT id, name, code_prefix, is_active FROM programs WHERE id = $1`,
    [programId],
  );
  const program = res.rows[0];
  if (!program) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Selected program does not exist.", {
      field: "program_id",
    });
  }
  if (!program.is_active) {
    throw new ApiError(
      409,
      ErrorCode.ENTITY_ARCHIVED_FOR_NEW_BATCH,
      "Archived programs cannot be used for batches. Reactivate the program first.",
      { field: "program_id" },
    );
  }
  return program;
};

const validateInstitutionForBatch = async (client: Queryable, institutionId: number) => {
  const res = await client.query<{ id: number; is_active: boolean }>(
    `SELECT id, is_active FROM institutions WHERE id = $1`,
    [institutionId],
  );
  const institution = res.rows[0];
  if (!institution) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Selected institution does not exist.", {
      field: "institution_id",
    });
  }
  if (!institution.is_active) {
    throw new ApiError(
      409,
      ErrorCode.ENTITY_ARCHIVED_FOR_NEW_BATCH,
      "Archived institutions cannot be used for batches. Reactivate the institution first.",
      { field: "institution_id" },
    );
  }
};

const validateCourseForBatch = async (client: Queryable, courseId: number) => {
  const res = await client.query<{ id: number; is_published: boolean }>(
    `SELECT id, is_published FROM courses WHERE id = $1`,
    [courseId],
  );
  const course = res.rows[0];
  if (!course) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Selected course does not exist.", {
      field: "course_id",
    });
  }
  if (!course.is_published) {
    throw new ApiError(
      400,
      ErrorCode.COURSE_NOT_PUBLISHED,
      "Only published courses can be assigned to a batch.",
      { field: "course_id" },
    );
  }
};

const validateTrainerForBatch = async (client: Queryable, trainerId: number) => {
  const res = await client.query<{ id: number; role: string; is_active: boolean }>(
    `SELECT id, role, is_active FROM users WHERE id = $1`,
    [trainerId],
  );
  const trainer = res.rows[0];
  if (!trainer) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Selected trainer does not exist.", {
      field: "trainer_id",
    });
  }
  if (trainer.role !== "TRAINER" || !trainer.is_active) {
    throw new ApiError(
      400,
      ErrorCode.VALIDATION_ERROR,
      "Select an active trainer account for this batch.",
      { field: "trainer_id" },
    );
  }
};

const fetchBatchDetail = async (id: number): Promise<BatchDetail> => {
  const res = await getDb().query<BatchDetail>(
    `${BATCH_SELECT}
     WHERE b.id = $1
     GROUP BY b.id, p.id, i.id, c.id, u.id`,
    [id],
  );
  const batch = res.rows[0];
  if (!batch) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }
  return serializeBatch(batch);
};

export const batchService = {
  async list(
    user: AuthUser,
    filters: { program_id?: number; institution_id?: number; status?: string },
  ): Promise<BatchDetail[]> {
    const db = getDb();
    const conditions: string[] = [];
    const params: unknown[] = [];

    // Tenant isolation: trainers see only their own assigned batches
    if (user.role === "TRAINER") {
      params.push(user.id);
      conditions.push(`b.trainer_id = $${params.length}`);
    } else if (user.role === "STUDENT") {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to batches list.");
    }

    if (filters.program_id !== undefined) {
      const progRes = await db.query<{ id: number }>(
        `SELECT id FROM programs WHERE id = $1`,
        [filters.program_id],
      );
      if (!progRes.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Program not found.");
      }
      params.push(filters.program_id);
      conditions.push(`b.program_id = $${params.length}`);
    }
    if (filters.institution_id !== undefined) {
      const instRes = await db.query<{ id: number }>(
        `SELECT id FROM institutions WHERE id = $1`,
        [filters.institution_id],
      );
      if (!instRes.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Institution not found.");
      }
      params.push(filters.institution_id);
      conditions.push(`b.institution_id = $${params.length}`);
    }
    if (filters.status && (filters.status === "ACTIVE" || filters.status === "CLOSED")) {
      params.push(filters.status);
      conditions.push(`b.status = $${params.length}`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const res = await db.query<BatchDetail>(
      `${BATCH_SELECT}
       ${where}
       GROUP BY b.id, p.id, i.id, c.id, u.id
       ORDER BY b.created_at DESC, b.id DESC`,
      params,
    );
    return res.rows.map(serializeBatch);
  },

  async getById(id: number, user: AuthUser): Promise<BatchDetail> {
    const batch = await fetchBatchDetail(id);
    ensureBatchAccess(batch, user);
    return batch;
  },

  async create(input: z.infer<typeof createBatchSchema>): Promise<BatchDetail> {
    validateBatchDates(input.start_date, input.end_date);

    const createdId = await withTransaction(async (client) => {
      const program = await validateProgramForBatch(client, input.program_id);
      await validateInstitutionForBatch(client, input.institution_id);
      await validateCourseForBatch(client, input.course_id);
      await validateTrainerForBatch(client, input.trainer_id);

      // Auto-generate unique batch code (serialized per prefix+year to prevent concurrent collisions)
      const prefix = (program.code_prefix || deriveProgramPrefix(program.name)).toUpperCase();
      const year = new Date().getUTCFullYear();
      const codePrefixKey = `${prefix}-${year}`;
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [codePrefixKey]);
      const existingCodesRes = await client.query<{ batch_code: string }>(
        `SELECT batch_code FROM batches WHERE batch_code LIKE $1`,
        [`${codePrefixKey}-%`],
      );
      let maxSeq = 0;
      for (const row of existingCodesRes.rows) {
        const parts = row.batch_code.split("-");
        const seqNum = Number(parts[parts.length - 1]);
        if (Number.isInteger(seqNum) && seqNum > maxSeq) maxSeq = seqNum;
      }
      const batchCode = formatBatchCode(prefix, year, maxSeq + 1);

      const inserted = await client.query<{ id: number }>(
        `INSERT INTO batches (
           batch_code, program_id, institution_id, course_id, trainer_id,
           start_date, end_date, status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,'ACTIVE')
         RETURNING id`,
        [
          batchCode,
          input.program_id,
          input.institution_id,
          input.course_id,
          input.trainer_id,
          input.start_date,
          input.end_date,
        ],
      );
      return inserted.rows[0].id;
    });

    return fetchBatchDetail(createdId);
  },

  async update(
    id: number,
    input: z.infer<typeof updateBatchSchema>,
    user: AuthUser,
  ): Promise<BatchDetail> {
    const existing = await this.getById(id, user);
    const startDate = toDateOnly(input.start_date ?? existing.start_date);
    const endDate = toDateOnly(input.end_date ?? existing.end_date);
    validateBatchDates(startDate, endDate);

    await withTransaction(async (client) => {
      const programId = input.program_id ?? existing.program_id;
      const institutionId = input.institution_id ?? existing.institution_id;
      const courseId = input.course_id ?? existing.course_id;
      const trainerId = input.trainer_id ?? existing.trainer_id;

      if (input.program_id !== undefined && input.program_id !== existing.program_id) {
        await validateProgramForBatch(client, input.program_id);
      }
      if (input.institution_id !== undefined && input.institution_id !== existing.institution_id) {
        await validateInstitutionForBatch(client, input.institution_id);
      }
      if (input.course_id !== undefined && input.course_id !== existing.course_id) {
        await validateCourseForBatch(client, input.course_id);
      }
      if (input.trainer_id !== undefined && input.trainer_id !== existing.trainer_id) {
        await validateTrainerForBatch(client, input.trainer_id);
      }

      await client.query(
        `UPDATE batches
         SET program_id = $1, institution_id = $2, course_id = $3,
             trainer_id = $4, start_date = $5, end_date = $6, updated_at = NOW()
         WHERE id = $7`,
        [programId, institutionId, courseId, trainerId, startDate, endDate, id],
      );
    });

    return this.getById(id, user);
  },

  async remove(id: number): Promise<void> {
    await withTransaction(async (client) => {
      const existsRes = await client.query<{ id: number; status: BatchStatus }>(
        `SELECT id, status FROM batches WHERE id = $1 FOR UPDATE`,
        [id],
      );
      const batchRow = existsRes.rows[0];
      if (!batchRow) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
      }

      const recordsRes = await client.query<{ has_records: boolean }>(
        `SELECT (
           EXISTS (SELECT 1 FROM batch_enrollments WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM import_jobs WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM attendance_sessions WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM tests WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM test_schedules WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM test_attempts WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM module_progress WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM project_teams WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM project_solo_registrations WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM certificates WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM messages WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM live_session_series WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM live_sessions WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM question_flags WHERE batch_id = $1)
           OR EXISTS (SELECT 1 FROM admin_requests WHERE batch_id = $1 OR target_batch_id = $1)
           OR EXISTS (SELECT 1 FROM announcements WHERE batch_ids @> jsonb_build_array($1::int))
         ) AS has_records`,
        [id],
      );
      if (batchRow.status === "CLOSED" || recordsRes.rows[0]?.has_records) {
        throw new ApiError(
          409,
          ErrorCode.BATCH_HAS_RECORDS,
          "Batches with students, attendance, academic, or historical records can't be deleted.",
        );
      }

      await client.query(`DELETE FROM batches WHERE id = $1`, [id]);
    });
  },

  async listStudents(batchId: number, user: AuthUser) {
    await this.getById(batchId, user);
    const res = await getDb().query<{
      id: number;
      full_name: string;
      email: string;
      phone: string | null;
      year: number | null;
      branch: string | null;
      gender: string | null;
      email_status: string;
      is_active: boolean;
      enrolled_at: string;
    }>(
      `SELECT u.id, u.full_name, u.email,
              CASE WHEN $2 = 'SUPER_ADMIN' THEN u.phone ELSE NULL END AS phone,
              u.year, u.branch, u.gender, u.email_status, u.is_active, be.enrolled_at
       FROM batch_enrollments be
       JOIN users u ON u.id = be.student_id
       WHERE be.batch_id = $1 AND be.removed_at IS NULL
       ORDER BY u.full_name ASC`,
      [batchId, user.role],
    );
    return res.rows;
  },

  async getRoster(batchId: number): Promise<{
    batch: BatchDetail;
    trainers: PublicUserSummary[];
    students: PublicUserSummary[];
  }> {
    const batch = await fetchBatchDetail(batchId);
    const db = getDb();
    const [trainersRes, studentsRes] = await Promise.all([
      db.query<PublicUserSummary>(
        `${USER_DIRECTORY_SELECT}
         WHERE u.id = $1 AND u.role = 'TRAINER'
         ORDER BY u.full_name ASC, u.id ASC`,
        [batch.trainer_id],
      ),
      db.query<PublicUserSummary>(
        `${USER_DIRECTORY_SELECT}
         JOIN batch_enrollments be ON be.student_id = u.id
         WHERE be.batch_id = $1 AND be.removed_at IS NULL AND u.role = 'STUDENT'
         ORDER BY u.full_name ASC, u.id ASC`,
        [batchId],
      ),
    ]);
    return {
      batch,
      trainers: trainersRes.rows,
      students: studentsRes.rows,
    };
  },

  async getBatchUsers(batchId: number): Promise<{
    batch_id: number;
    batch_code: string;
    trainer: { id: number; name: string; email: string; role: string } | null;
    students: Array<{ id: number; name: string; email: string; role: string }>;
    users: Array<{ id: number; name: string; email: string; role: string }>;
  }> {
    const batch = await fetchBatchDetail(batchId);
    const db = getDb();
    const [trainerRes, studentsRes] = await Promise.all([
      db.query<{ id: number; name: string; email: string; role: string }>(
        `SELECT u.id, u.full_name AS name, u.email, u.role
         FROM users u
         WHERE u.id = $1 AND u.role = 'TRAINER'
         LIMIT 1`,
        [batch.trainer_id],
      ),
      db.query<{ id: number; name: string; email: string; role: string }>(
        `SELECT DISTINCT u.id, u.full_name AS name, u.email, u.role
         FROM batch_enrollments be
         JOIN users u ON u.id = be.student_id
         WHERE be.batch_id = $1
           AND be.removed_at IS NULL
           AND u.role = 'STUDENT'
         ORDER BY u.full_name ASC, u.id ASC`,
        [batchId],
      ),
    ]);
    const trainer = trainerRes.rows[0] ?? null;
    const students = studentsRes.rows;
    const users = [...(trainer ? [trainer] : []), ...students];
    return {
      batch_id: batch.id,
      batch_code: batch.batch_code,
      trainer,
      students,
      users,
    };
  },

  async updateProjectConfig(
    id: number,
    user: AuthUser,
    input: z.infer<typeof updateProjectConfigSchema>,
  ): Promise<BatchDetail> {
    const existing = await fetchBatchDetail(id);
    if (user.role === "TRAINER" && existing.trainer_id !== user.id) {
      throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
    }
    if (user.role !== "SUPER_ADMIN" && user.role !== "TRAINER") {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to this batch.");
    }
    if (existing.status === "CLOSED") {
      throw new ApiError(
        409,
        ErrorCode.BATCH_CLOSED,
        "This batch is closed and project configuration cannot be updated.",
      );
    }

    const nextTitle = input.project_title ?? existing.project_title;
    const nextBrief = input.project_brief ?? existing.project_brief;
    const nextDeadline = input.project_deadline ?? existing.project_deadline;

    const missingFields: Record<string, string[]> = {};
    if (!nextTitle || !nextTitle.trim()) {
      missingFields.project_title = ["Project title is required."];
    }
    if (!nextBrief || !nextBrief.trim()) {
      missingFields.project_brief = ["Project brief is required."];
    }
    if (!nextDeadline || !nextDeadline.trim()) {
      missingFields.project_deadline = ["Project deadline is required."];
    }
    if (Object.keys(missingFields).length > 0) {
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "Project title, brief, and deadline are required.",
        { fields: missingFields },
      );
    }

    const deadlineIso = parseProjectDeadlineIso(
      nextDeadline!,
      existing.start_date,
      existing.end_date,
    );

    if (input.allow_solo !== undefined && existing.project_mode !== "BOTH") {
      throw new ApiError(
        422,
        ErrorCode.SOLO_SETTING_LOCKED,
        "This program's project mode decides solo participation.",
        { project_mode: existing.project_mode },
      );
    }

    const nextAllowSolo =
      existing.project_mode === "BOTH"
        ? input.allow_solo !== undefined
          ? input.allow_solo
          : (existing.allow_solo ?? null)
        : existing.allow_solo ?? null;

    await getDb().query(
      `UPDATE batches
       SET project_title = $1,
           project_brief = $2,
           project_deadline = $3::timestamptz,
           allow_solo = $4,
           updated_at = NOW()
       WHERE id = $5`,
      [nextTitle!.trim(), nextBrief!.trim(), deadlineIso, nextAllowSolo, id],
    );

    return fetchBatchDetail(id);
  },
};
