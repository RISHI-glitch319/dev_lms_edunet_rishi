import { z } from "zod";
import { getDb, withTransaction, type Queryable } from "../db/pool.js";
import { phone10Schema, strictEmailSchema } from "../middleware/validate.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { EmailStatus, PublicUserSummary, Role, UserRow } from "../types/domain.js";
import { generateTemporaryPassword, hashPassword } from "../utils/password.js";
import { emailWorker } from "../workers/emailWorker.js";

const USER_ROLES = ["SUPER_ADMIN", "TRAINER", "STUDENT"] as const;
const STUDENT_GENDERS = ["FEMALE", "MALE", "OTHER"] as const;

const userFieldShape = {
  full_name: z.string().trim().min(1, "Full name is required").max(160),
  email: strictEmailSchema("Enter a valid email").transform((v) => v.toLowerCase()),
  phone: phone10Schema,
  role: z.enum(USER_ROLES),
  year: z.coerce.number().int().min(1).max(4).optional().nullable(),
  branch: z.string().trim().max(100).optional().nullable(),
  gender: z.enum(STUDENT_GENDERS).optional().nullable(),
  batch_id: z.coerce.number().int().positive().optional().nullable(),
  batch_ids: z.array(z.coerce.number().int().positive()).optional(),
};

function resolveRequestedBatchIds(input: { batch_id?: number | null; batch_ids?: number[] }): {
  provided: boolean;
  ids: number[];
} {
  if (input.batch_ids !== undefined) {
    return { provided: true, ids: Array.from(new Set(input.batch_ids)) };
  }
  if (input.batch_id !== undefined) {
    return { provided: true, ids: input.batch_id ? [input.batch_id] : [] };
  }
  return { provided: false, ids: [] };
}

async function syncUserBatches(
  client: Queryable,
  userId: number,
  role: Role,
  batchIds: number[],
): Promise<string[]> {
  if (role === "SUPER_ADMIN") return [];

  let batchCodes: string[] = [];
  if (batchIds.length > 0) {
    const batchRes = await client.query<{ id: number; batch_code: string }>(
      `SELECT id, batch_code FROM batches WHERE id = ANY($1::int[]) ORDER BY id ASC`,
      [batchIds],
    );
    if (batchRes.rows.length !== batchIds.length) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "One or more selected batches were not found.", {
        field: "batch_ids",
      });
    }
    batchCodes = batchRes.rows.map((r) => r.batch_code);
  }

  if (role === "STUDENT") {
    if (batchIds.length === 0) {
      await client.query(
        `UPDATE batch_enrollments
         SET removed_at = NOW()
         WHERE student_id = $1 AND removed_at IS NULL`,
        [userId],
      );
    } else {
      await client.query(
        `UPDATE batch_enrollments
         SET removed_at = NOW()
         WHERE student_id = $1 AND removed_at IS NULL AND NOT (batch_id = ANY($2::int[]))`,
        [userId, batchIds],
      );
      for (const batchId of batchIds) {
        await client.query(
          `INSERT INTO batch_enrollments (batch_id, student_id, removed_at)
           VALUES ($1, $2, NULL)
           ON CONFLICT (batch_id, student_id)
           DO UPDATE SET removed_at = NULL`,
          [batchId, userId],
        );
      }
    }
  } else if (role === "TRAINER" && batchIds.length > 0) {
    await client.query(
      `UPDATE batches
       SET trainer_id = $1, updated_at = NOW()
       WHERE id = ANY($2::int[])`,
      [userId, batchIds],
    );
  }

  return batchCodes;
}

function getMissingStudentFields(
  role: string,
  year: number | null | undefined,
  branch: string | null | undefined,
  gender: string | null | undefined,
): Record<string, string> {
  if (role !== "STUDENT") return {};
  const fields: Record<string, string> = {};
  if (year == null) fields.year = "Pick a year";
  if (!branch) fields.branch = "Pick a branch";
  if (!gender) fields.gender = "Pick a gender";
  return fields;
}

function assertValidStudentFields(
  role: string,
  year: number | null | undefined,
  branch: string | null | undefined,
  gender: string | null | undefined,
): void {
  const fields = getMissingStudentFields(role, year, branch, gender);
  if (Object.keys(fields).length > 0) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Student year, branch, and gender are required.", {
      fields,
    });
  }
}

async function ensureUniqueEmailAndPhone(
  email: string,
  phone: string | null | undefined,
  excludeUserId?: number,
): Promise<void> {
  const db = getDb();
  const dupEmail = excludeUserId != null
    ? await db.query<{ id: number }>(
        `SELECT id FROM users WHERE LOWER(email) = LOWER($1) AND id <> $2`,
        [email, excludeUserId],
      )
    : await db.query<{ id: number }>(
        `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
        [email],
      );
  if (dupEmail.rows[0]) {
    throw new ApiError(409, ErrorCode.USER_EMAIL_EXISTS, "A user with this email already exists.", {
      field: "email",
    });
  }
  if (phone) {
    const dupPhone = excludeUserId != null
      ? await db.query<{ id: number }>(
          `SELECT id FROM users WHERE phone = $1 AND id <> $2`,
          [phone, excludeUserId],
        )
      : await db.query<{ id: number }>(
          `SELECT id FROM users WHERE phone = $1`,
          [phone],
        );
    if (dupPhone.rows[0]) {
      throw new ApiError(409, ErrorCode.USER_PHONE_EXISTS, "A user with this phone already exists.", {
        field: "phone",
      });
    }
  }
}

export const createUserSchema = z
  .object(userFieldShape)
  .superRefine((v, ctx) => {
    const missing = getMissingStudentFields(v.role, v.year, v.branch, v.gender);
    for (const [field, message] of Object.entries(missing)) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: [field], message });
    }
  });

export const updateUserSchema = z.object({
  full_name: userFieldShape.full_name.optional(),
  email: userFieldShape.email.optional(),
  phone: userFieldShape.phone.optional().nullable(),
  role: userFieldShape.role.optional(),
  year: userFieldShape.year,
  branch: userFieldShape.branch,
  gender: userFieldShape.gender,
  batch_id: userFieldShape.batch_id,
  batch_ids: userFieldShape.batch_ids,
  is_active: z.boolean().optional(),
});

export const USER_DIRECTORY_SELECT = `
  SELECT
    u.id,
    u.full_name,
    u.email,
    u.phone,
    u.role,
    u.year,
    u.branch,
    u.gender,
    u.is_first_login,
    u.is_locked,
    u.is_active,
    u.email_status,
    u.last_login_at,
    u.created_at,
    CASE
      WHEN u.role = 'TRAINER' THEN (
        SELECT COUNT(*)::int FROM batches b WHERE b.trainer_id = u.id
      )
      WHEN u.role = 'STUDENT' THEN (
        SELECT COUNT(*)::int FROM batch_enrollments be
        WHERE be.student_id = u.id AND be.removed_at IS NULL
      )
      ELSE 0
    END AS batch_count,
    CASE
      WHEN u.role = 'TRAINER' THEN (
        SELECT STRING_AGG(b.batch_code, ', ' ORDER BY b.created_at DESC, b.id DESC)
        FROM batches b WHERE b.trainer_id = u.id
      )
      WHEN u.role = 'STUDENT' THEN (
        SELECT STRING_AGG(b.batch_code, ', ' ORDER BY be.enrolled_at DESC, be.id DESC)
        FROM batch_enrollments be
        JOIN batches b ON b.id = be.batch_id
        WHERE be.student_id = u.id AND be.removed_at IS NULL
      )
      ELSE NULL
    END AS batch_summary,
    CASE
      WHEN u.role = 'TRAINER' THEN COALESCE((
        SELECT ARRAY_AGG(b.id ORDER BY b.created_at DESC, b.id DESC)
        FROM batches b WHERE b.trainer_id = u.id
      ), '{}'::int[])
      WHEN u.role = 'STUDENT' THEN COALESCE((
        SELECT ARRAY_AGG(be.batch_id ORDER BY be.enrolled_at DESC, be.id DESC)
        FROM batch_enrollments be
        WHERE be.student_id = u.id AND be.removed_at IS NULL
      ), '{}'::int[])
      ELSE '{}'::int[]
    END AS batch_ids
  FROM users u
`;

export const userService = {
  async list(filters: {
    q?: string;
    role?: string;
    email_status?: string;
    is_active?: string;
    is_locked?: string;
    batch_id?: number;
    page?: number;
    limit?: number;
  }): Promise<{
    items: PublicUserSummary[];
    total: number;
    page: number;
    limit: number;
    users: PublicUserSummary[];
    summary: { total: number; failed_emails: number };
  }> {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.q?.trim()) {
      params.push(`%${filters.q.trim()}%`);
      conditions.push(`(u.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length})`);
    }
    if (
      filters.role &&
      (filters.role === "SUPER_ADMIN" || filters.role === "TRAINER" || filters.role === "STUDENT")
    ) {
      params.push(filters.role);
      conditions.push(`u.role = $${params.length}`);
    }
    if (filters.email_status === "NONE") {
      conditions.push(`u.email_status IS NULL`);
    } else if (
      filters.email_status &&
      (filters.email_status === "PENDING" ||
        filters.email_status === "SENT" ||
        filters.email_status === "FAILED")
    ) {
      params.push(filters.email_status);
      conditions.push(`u.email_status = $${params.length}`);
    }
    if (filters.is_active === "true" || filters.is_active === "false") {
      params.push(filters.is_active === "true");
      conditions.push(`u.is_active = $${params.length}`);
    }
    if (filters.is_locked === "true" || filters.is_locked === "false") {
      params.push(filters.is_locked === "true");
      conditions.push(`u.is_locked = $${params.length}`);
    }
    if (filters.batch_id !== undefined) {
      params.push(filters.batch_id);
      const bIdx = params.length;
      conditions.push(
        `(u.role <> 'SUPER_ADMIN' AND (
          EXISTS (SELECT 1 FROM batches b WHERE b.id = $${bIdx} AND b.trainer_id = u.id)
          OR EXISTS (
            SELECT 1 FROM batch_enrollments be
            WHERE be.batch_id = $${bIdx} AND be.student_id = u.id AND be.removed_at IS NULL
          )
        ))`,
      );
    }

    const page = Number.isFinite(filters.page) && (filters.page ?? 0) >= 1 ? Math.floor(filters.page!) : 1;
    const rawLimit = Number.isFinite(filters.limit) && (filters.limit ?? 0) >= 1 ? Math.floor(filters.limit!) : 20;
    const limit = Math.min(rawLimit, 100);
    const offset = (page - 1) * limit;

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const db = getDb();

    const paginatedParams = [...params, limit, offset];
    const limitIdx = params.length + 1;
    const offsetIdx = params.length + 2;

    const [listRes, countRes, summaryRes] = await Promise.all([
      db.query<PublicUserSummary>(
        `${USER_DIRECTORY_SELECT}
         ${where}
         ORDER BY
           CASE u.role WHEN 'SUPER_ADMIN' THEN 1 WHEN 'TRAINER' THEN 2 ELSE 3 END,
           u.created_at ASC,
           u.id ASC
         LIMIT $${limitIdx} OFFSET $${offsetIdx}`,
        paginatedParams,
      ),
      db.query<{ total: number }>(
        `SELECT COUNT(*)::int AS total FROM users u ${where}`,
        params,
      ),
      db.query<{ total: number; failed_emails: number }>(
        `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE email_status = 'FAILED')::int AS failed_emails
         FROM users`,
      ),
    ]);

    return {
      items: listRes.rows,
      total: Number(countRes.rows[0]?.total ?? 0),
      page,
      limit,
      users: listRes.rows,
      summary: summaryRes.rows[0] ?? { total: 0, failed_emails: 0 },
    };
  },

  async getById(id: number): Promise<PublicUserSummary> {
    const res = await getDb().query<PublicUserSummary>(
      `${USER_DIRECTORY_SELECT} WHERE u.id = $1`,
      [id],
    );
    if (!res.rows[0]) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "User not found.");
    }
    return res.rows[0];
  },

  async create(input: z.infer<typeof createUserSchema>): Promise<PublicUserSummary> {
    assertValidStudentFields(input.role, input.year, input.branch, input.gender);
    await ensureUniqueEmailAndPhone(input.email, input.phone);
    const { ids: batchIds } = resolveRequestedBatchIds(input);

    const tempPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(tempPassword);
    const isStudent = input.role === "STUDENT";

    const { created, batchCodes } = await withTransaction(async (client) => {
      const res = await client.query<{ id: number; full_name: string; email: string }>(
        `INSERT INTO users (
           full_name, email, phone, password_hash, role,
           year, branch, gender, is_first_login, failed_attempts, is_locked, is_active, email_status
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,TRUE,0,FALSE,TRUE,'PENDING')
         RETURNING id, full_name, email`,
        [
          input.full_name,
          input.email,
          input.phone ?? null,
          passwordHash,
          input.role as Role,
          isStudent ? (input.year ?? null) : null,
          isStudent ? (input.branch ?? null) : null,
          isStudent ? (input.gender ?? null) : null,
        ],
      );

      const userRow = res.rows[0];
      const assignedCodes =
        batchIds.length > 0 ? await syncUserBatches(client, userRow.id, input.role as Role, batchIds) : [];
      return { created: userRow, batchCodes: assignedCodes };
    });

    const attemptToken = emailWorker.beginAttempt(created.id);
    try {
      await emailWorker.sendTempPasswordNow({
        userId: created.id,
        email: created.email,
        fullName: created.full_name,
        temporaryPassword: tempPassword,
        isResend: false,
        batchCode: batchCodes.length ? batchCodes.join(", ") : undefined,
        attemptToken,
      });
    } catch {
      await emailWorker.updateEmailStatus(created.id, "FAILED").catch(() => {});
    }

    return this.getById(created.id);
  },

  async update(
    id: number,
    input: z.infer<typeof updateUserSchema>,
    actorId: number,
  ): Promise<PublicUserSummary> {
    const existing = await this.getById(id);

    if (input.is_active === false && id === actorId) {
      throw new ApiError(
        400,
        ErrorCode.CANNOT_DEACTIVATE_SELF,
        "You cannot deactivate your own Super Admin account.",
      );
    }

    const nextRole = input.role ?? existing.role;
    if (id === actorId && input.role && input.role !== existing.role) {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "You cannot change your own role.");
    }

    const nextEmail = input.email ?? existing.email;
    const nextPhone = input.phone !== undefined ? input.phone : existing.phone;
    const nextYear = nextRole === "STUDENT" ? (input.year !== undefined ? input.year : existing.year) : null;
    const nextBranch =
      nextRole === "STUDENT" ? (input.branch !== undefined ? input.branch : existing.branch) : null;
    const nextGender =
      nextRole === "STUDENT" ? (input.gender !== undefined ? input.gender : existing.gender) : null;

    assertValidStudentFields(nextRole, nextYear, nextBranch, nextGender);
    await ensureUniqueEmailAndPhone(nextEmail, nextPhone, id);
    const { provided: batchesProvided, ids: batchIds } = resolveRequestedBatchIds(input);

    const nextActive = input.is_active !== undefined ? input.is_active : existing.is_active;
    const revokeSessions =
      (input.is_active === false && existing.is_active) || nextRole !== existing.role;

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users
         SET full_name = $1,
             email = $2,
             phone = $3,
             role = $4,
             year = $5,
             branch = $6,
             gender = $7,
             is_active = $8,
             token_version = CASE WHEN $9 THEN token_version + 1 ELSE token_version END,
             updated_at = NOW()
         WHERE id = $10`,
        [
          input.full_name ?? existing.full_name,
          nextEmail,
          nextPhone,
          nextRole,
          nextYear,
          nextBranch,
          nextGender,
          nextActive,
          revokeSessions,
          id,
        ],
      );

      if (batchesProvided) {
        await syncUserBatches(client, id, nextRole, batchIds);
      }
    });

    return this.getById(id);
  },

  async activate(id: number): Promise<PublicUserSummary> {
    const existing = await this.getById(id);
    if (existing.is_active) {
      throw new ApiError(409, ErrorCode.CONFLICT, "This account is already active.");
    }

    await getDb().query(
      `UPDATE users
       SET is_active = TRUE,
           updated_at = NOW()
       WHERE id = $1`,
      [id],
    );

    return this.getById(id);
  },

  async deactivate(id: number, actorId: number): Promise<PublicUserSummary> {
    if (id === actorId) {
      throw new ApiError(
        403,
        ErrorCode.CANNOT_DEACTIVATE_SELF,
        "You cannot deactivate your own Super Admin account.",
      );
    }

    const existing = await this.getById(id);
    if (!existing.is_active) {
      throw new ApiError(409, ErrorCode.USER_INACTIVE, "This account is already deactivated.");
    }

    await getDb().query(
      `UPDATE users
       SET is_active = FALSE,
           token_version = token_version + 1,
           updated_at = NOW()
       WHERE id = $1`,
      [id],
    );

    return this.getById(id);
  },

  async delete(id: number, actorId: number): Promise<{ deleted: true; id: number }> {
    if (id === actorId) {
      throw new ApiError(
        403,
        ErrorCode.CANNOT_DEACTIVATE_SELF,
        "You cannot delete your own Super Admin account.",
      );
    }

    const existing = await this.getById(id);
    if (existing.is_active) {
      throw new ApiError(
        409,
        ErrorCode.USER_ACTIVE,
        "Deactivate this user before deleting.",
      );
    }

    const db = getDb();
    const [trainerBatches, importJobs, announcements] = await Promise.all([
      db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM batches WHERE trainer_id = $1`, [id]),
      db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM import_jobs WHERE uploaded_by = $1`, [id]),
      db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM announcements WHERE author_id = $1`, [id]),
    ]);

    if (Number(trainerBatches.rows[0]?.count ?? 0) > 0) {
      throw new ApiError(
        409,
        ErrorCode.USER_IN_USE,
        "Reassign this trainer's batches before deleting.",
      );
    }
    if (Number(importJobs.rows[0]?.count ?? 0) > 0) {
      throw new ApiError(
        409,
        ErrorCode.USER_IN_USE,
        "This user uploaded student import jobs and cannot be deleted.",
      );
    }
    if (Number(announcements.rows[0]?.count ?? 0) > 0) {
      throw new ApiError(
        409,
        ErrorCode.USER_IN_USE,
        "This user authored announcements and cannot be deleted.",
      );
    }

    await db.query(`DELETE FROM users WHERE id = $1`, [id]);
    return { deleted: true, id };
  },

  /**
   * F7 — Generates a fresh temporary password (old password stops working immediately),
   * sets `is_first_login = true`, clears any lockout, and dispatches via EmailWorker.
   * Plain-text password is never stored, logged, or returned.
   */
  async resendInvite(id: number): Promise<{ user: PublicUserSummary; email_status: EmailStatus; message: string }> {
    const db = getDb();
    const res = await db.query<UserRow>(
      `SELECT id, full_name, email, is_active FROM users WHERE id = $1`,
      [id],
    );
    const user = res.rows[0];
    if (!user) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "User not found.");
    }
    if (!user.is_active) {
      throw new ApiError(
        409,
        ErrorCode.USER_INACTIVE,
        "Reactivate this account before resending an invite.",
      );
    }

    const tempPassword = generateTemporaryPassword();
    const passwordHash = await hashPassword(tempPassword);
    const attemptToken = emailWorker.beginAttempt(id);

    await db.query(
      `UPDATE users
       SET password_hash = $1,
           is_first_login = TRUE,
           is_locked = FALSE,
           failed_attempts = 0,
           token_version = token_version + 1,
           email_status = 'PENDING',
           updated_at = NOW()
       WHERE id = $2`,
      [passwordHash, id],
    );

    const delivery = await emailWorker.sendTempPasswordNow({
      userId: id,
      email: user.email,
      fullName: user.full_name,
      temporaryPassword: tempPassword,
      isResend: true,
      attemptToken,
    });

    const updatedUser = await this.getById(id);
    return {
      user: updatedUser,
      email_status: delivery.status,
      message:
        delivery.status === "SENT"
          ? `New temporary password emailed to ${user.email}`
          : `Failed to email ${user.email}. Status remains Not sent.`,
    };
  },
};
