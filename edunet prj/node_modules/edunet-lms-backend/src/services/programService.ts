import { z } from "zod";
import { getDb, withTransaction } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { AuthUser, ProgramRow } from "../types/domain.js";
import { deriveProgramPrefix } from "../utils/batchCode.js";
import { actorFromUser, recordAuditLog } from "./auditLogService.js";

import {
  archiveLifecycleEntity,
  deleteLifecycleEntity,
  reactivateLifecycleEntity,
} from "./lifecyclePolicy.js";

const strictNumber = <T extends z.ZodTypeAny>(schema: T, options?: { allowNull?: boolean }) =>
  z.preprocess((val) => {
    if (val === undefined) return undefined;
    if (val === null) return options?.allowNull ? null : NaN;
    if (val === "" || typeof val === "boolean") return NaN;
    return val;
  }, schema);

const programBaseSchema = z.object({
  name: z.string().trim().min(1, "Program name is required").max(160),
  code_prefix: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9]{2,8}$/, "Code prefix must be 2–8 letters or digits")
    .optional(),
  sponsor: z.string().trim().max(160).default(""),
  eligibility_years: z
    .array(strictNumber(z.coerce.number().int().min(1).max(4)))
    .min(1, "Select at least one eligible year")
    .transform((years) => Array.from(new Set(years)).sort((a, b) => a - b)),
  eligibility_branches: z
    .array(z.string().trim().min(1).max(100))
    .min(1, "Select at least one eligible branch")
    .transform((branches) => Array.from(new Set(branches))),
  eligibility_gender: z.enum(["ANY", "FEMALE", "MALE"]).default("ANY"),
  min_attendance_pct: strictNumber(z.coerce.number().min(0).max(100)),
  pass_pct: strictNumber(z.coerce.number().min(0).max(100)),
  max_retakes: strictNumber(z.coerce.number().int().min(0).max(20).nullish(), { allowNull: true }).transform(
    (v) => v ?? 1,
  ),
  project_mode: z.enum(["SOLO", "TEAM", "BOTH"]).default("TEAM"),
  max_team_size: strictNumber(z.coerce.number().int().min(1).max(20).nullable().optional(), {
    allowNull: true,
  }).default(1),
  project_required: z.boolean().default(false),
  cert_template_id: z.string().trim().max(120).nullable().optional().default(null),
  trainer_messaging_enabled: z.boolean().default(true),
});

export const createProgramSchema = programBaseSchema.superRefine((data, ctx) => {
  if (
    (data.project_mode === "TEAM" || data.project_mode === "BOTH") &&
    (data.max_team_size === null || data.max_team_size < 2)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["max_team_size"],
      message: "Max team size must be at least 2 when project mode is TEAM or BOTH.",
    });
  }
});

export const updateProgramSchema = programBaseSchema.partial();

export type CreateProgramInput = z.infer<typeof createProgramSchema>;
export type UpdateProgramInput = z.infer<typeof updateProgramSchema>;

const SELECT_PROGRAM_WITH_COUNT = `
  SELECT p.*,
         COALESCE(COUNT(b.id), 0)::int AS batch_count,
         COALESCE(COUNT(DISTINCT b.institution_id), 0)::int AS institution_count,
         COALESCE(COUNT(b.id) FILTER (WHERE b.status = 'ACTIVE'), 0)::int AS active_batch_count,
         COALESCE(COUNT(b.id) FILTER (WHERE b.status = 'CLOSED'), 0)::int AS closed_batch_count
  FROM programs p
  LEFT JOIN batches b ON b.program_id = p.id
`;

const serializeProgram = (row: ProgramRow): ProgramRow => {
  const isActive = Boolean(row.is_active ?? true);
  return {
    ...row,
    min_attendance_pct: Number(row.min_attendance_pct),
    pass_pct: Number(row.pass_pct),
    max_retakes: Number(row.max_retakes),
    max_team_size: row.project_mode === "SOLO" ? null : Number(row.max_team_size),
    is_active: isActive,
    status: isActive ? "ACTIVE" : "ARCHIVED",
    archived_by: row.archived_by ?? null,
    batch_count: Number(row.batch_count ?? 0),
    institution_count: Number(row.institution_count ?? 0),
    active_batch_count: Number(row.active_batch_count ?? 0),
    closed_batch_count: Number(row.closed_batch_count ?? 0),
  };
};

export const programService = {
  async list(activeOnly = false): Promise<ProgramRow[]> {
    const where = activeOnly ? `WHERE p.is_active = TRUE` : "";
    const res = await getDb().query<ProgramRow>(
      `${SELECT_PROGRAM_WITH_COUNT}
       ${where}
       GROUP BY p.id
       ORDER BY p.created_at ASC, p.id ASC`,
    );
    return res.rows.map(serializeProgram);
  },

  async getById(id: number): Promise<ProgramRow> {
    const res = await getDb().query<ProgramRow>(
      `${SELECT_PROGRAM_WITH_COUNT}
       WHERE p.id = $1
       GROUP BY p.id`,
      [id],
    );
    if (!res.rows[0]) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Program not found.");
    }
    return serializeProgram(res.rows[0]);
  },

  async create(input: CreateProgramInput, actorUser?: AuthUser): Promise<ProgramRow> {
    const codePrefix = (input.code_prefix ?? deriveProgramPrefix(input.name)).toUpperCase();
    const maxTeamSize = input.project_mode === "SOLO" ? 1 : (input.max_team_size ?? 2);

    const created = await withTransaction(async (client) => {
      const dup = await client.query<{ id: number }>(
        `SELECT id FROM programs WHERE LOWER(name) = LOWER($1)`,
        [input.name],
      );
      if (dup.rows[0]) {
        throw new ApiError(409, ErrorCode.CONFLICT, "A program with this name already exists.");
      }

      const res = await client.query<ProgramRow>(
        `INSERT INTO programs (
           name, code_prefix, sponsor, eligibility_years, eligibility_branches,
           eligibility_gender, min_attendance_pct, pass_pct, max_retakes,
           project_mode, max_team_size, project_required, cert_template_id,
           trainer_messaging_enabled
         ) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         RETURNING *`,
        [
          input.name,
          codePrefix,
          input.sponsor,
          JSON.stringify(input.eligibility_years),
          JSON.stringify(input.eligibility_branches),
          input.eligibility_gender,
          input.min_attendance_pct,
          input.pass_pct,
          input.max_retakes,
          input.project_mode,
          maxTeamSize,
          input.project_required,
          input.cert_template_id ?? null,
          input.trainer_messaging_enabled,
        ],
      );
      const row = res.rows[0];
      await recordAuditLog(client, {
        actor: actorFromUser(actorUser),
        entityType: "PROGRAM",
        entityId: row.id,
        entityName: row.name,
        action: "CREATE",
        details: { sponsor: row.sponsor, project_mode: row.project_mode },
      });
      return row;
    });

    return serializeProgram({ ...created, batch_count: 0 });
  },

  async update(id: number, input: UpdateProgramInput, actorUser?: AuthUser): Promise<ProgramRow> {
    const existing = await this.getById(id);
    if (!existing.is_active) {
      throw new ApiError(
        409,
        ErrorCode.ENTITY_ARCHIVED,
        "Reactivate this program before editing it.",
      );
    }
    const merged = {
      name: input.name ?? existing.name,
      code_prefix: (input.code_prefix ?? existing.code_prefix).toUpperCase(),
      sponsor: input.sponsor ?? existing.sponsor,
      eligibility_years: input.eligibility_years ?? existing.eligibility_years,
      eligibility_branches: input.eligibility_branches ?? existing.eligibility_branches,
      eligibility_gender: input.eligibility_gender ?? existing.eligibility_gender,
      min_attendance_pct: input.min_attendance_pct ?? existing.min_attendance_pct,
      pass_pct: input.pass_pct ?? existing.pass_pct,
      max_retakes: input.max_retakes ?? existing.max_retakes,
      project_mode: input.project_mode ?? existing.project_mode,
      max_team_size:
        input.max_team_size !== undefined ? input.max_team_size : existing.max_team_size,
      project_required: input.project_required ?? existing.project_required,
      cert_template_id:
        input.cert_template_id !== undefined ? input.cert_template_id : existing.cert_template_id,
      trainer_messaging_enabled:
        input.trainer_messaging_enabled ?? existing.trainer_messaging_enabled,
    };

    if (
      (merged.project_mode === "TEAM" || merged.project_mode === "BOTH") &&
      (merged.max_team_size === null || merged.max_team_size < 2)
    ) {
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "Max team size must be at least 2 when project mode is TEAM or BOTH.",
        { fields: { max_team_size: ["Must be at least 2 for TEAM or BOTH mode."] } },
      );
    }

    const storedTeamSize = merged.project_mode === "SOLO" ? 1 : (merged.max_team_size ?? 2);

    const updated = await withTransaction(async (client) => {
      if (merged.name.toLowerCase() !== existing.name.toLowerCase()) {
        const dup = await client.query<{ id: number }>(
          `SELECT id FROM programs WHERE LOWER(name) = LOWER($1) AND id <> $2`,
          [merged.name, id],
        );
        if (dup.rows[0]) {
          throw new ApiError(409, ErrorCode.CONFLICT, "A program with this name already exists.");
        }
      }

      const res = await client.query<ProgramRow>(
        `UPDATE programs
         SET name = $1,
             code_prefix = $2,
             sponsor = $3,
             eligibility_years = $4::jsonb,
             eligibility_branches = $5::jsonb,
             eligibility_gender = $6,
             min_attendance_pct = $7,
             pass_pct = $8,
             max_retakes = $9,
             project_mode = $10,
             max_team_size = $11,
             project_required = $12,
             cert_template_id = $13,
             trainer_messaging_enabled = $14,
             updated_at = NOW()
         WHERE id = $15
         RETURNING *`,
        [
          merged.name,
          merged.code_prefix,
          merged.sponsor,
          JSON.stringify(merged.eligibility_years),
          JSON.stringify(merged.eligibility_branches),
          merged.eligibility_gender,
          merged.min_attendance_pct,
          merged.pass_pct,
          merged.max_retakes,
          merged.project_mode,
          storedTeamSize,
          merged.project_required,
          merged.cert_template_id,
          merged.trainer_messaging_enabled,
          id,
        ],
      );
      await recordAuditLog(client, {
        actor: actorFromUser(actorUser),
        entityType: "PROGRAM",
        entityId: id,
        entityName: res.rows[0].name,
        action: "UPDATE",
        details: { updated_fields: Object.keys(input) },
      });
      return res.rows[0];
    });

    return serializeProgram({
      ...updated,
      batch_count: existing.batch_count ?? 0,
      active_batch_count: existing.active_batch_count ?? 0,
      closed_batch_count: existing.closed_batch_count ?? 0,
    });
  },

  async archive(id: number, actorUser?: AuthUser): Promise<ProgramRow> {
    await archiveLifecycleEntity("program", id, actorFromUser(actorUser));
    return this.getById(id);
  },

  async reactivate(id: number, actorUser?: AuthUser): Promise<ProgramRow> {
    await reactivateLifecycleEntity("program", id, actorFromUser(actorUser));
    return this.getById(id);
  },

  async remove(id: number, actorUser?: AuthUser): Promise<void> {
    await deleteLifecycleEntity("program", id, actorFromUser(actorUser));
  },
};
