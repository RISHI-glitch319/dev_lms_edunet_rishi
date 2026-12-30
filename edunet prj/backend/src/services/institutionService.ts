import { z } from "zod";
import { getDb, withTransaction } from "../db/pool.js";
import { phone10Schema, strictEmailSchema } from "../middleware/validate.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { AuthUser, InstitutionRow } from "../types/domain.js";
import { actorFromUser, recordAuditLog } from "./auditLogService.js";
import {
  archiveLifecycleEntity,
  deleteLifecycleEntity,
  reactivateLifecycleEntity,
} from "./lifecyclePolicy.js";

export const createInstitutionSchema = z.object({
  name: z.string().trim().min(1, "Institution name is required").max(200),
  code: z
    .string()
    .trim()
    .min(1, "Institution code is required")
    .max(50)
    .regex(/^[A-Za-z0-9-]+$/, "Institution code can only contain letters, numbers, and hyphens")
    .transform((v) => v.toUpperCase()),
  state: z.string().trim().max(100).default(""),
  district: z.string().trim().max(100).default(""),
  contact_person: z.string().trim().max(160).default(""),
  contact_phone: phone10Schema,
  contact_email: strictEmailSchema("Enter a valid contact email"),
});

export const updateInstitutionSchema = createInstitutionSchema.partial();

export type CreateInstitutionInput = z.infer<typeof createInstitutionSchema>;
export type UpdateInstitutionInput = z.infer<typeof updateInstitutionSchema>;

const buildInstitutionSelect = (batchJoin = `LEFT JOIN batches b ON b.institution_id = i.id`) => `
  SELECT i.*,
         MIN(b.program_id)::int AS program_id,
         COALESCE(COUNT(b.id), 0)::int AS batch_count,
         COALESCE(COUNT(b.id) FILTER (WHERE b.status = 'ACTIVE'), 0)::int AS active_batch_count,
         COALESCE(COUNT(b.id) FILTER (WHERE b.status = 'CLOSED'), 0)::int AS closed_batch_count
  FROM institutions i
  ${batchJoin}
`;

const serializeInstitution = (row: InstitutionRow): InstitutionRow => {
  const isActive = Boolean(row.is_active ?? true);
  return {
    ...row,
    is_active: isActive,
    status: isActive ? "ACTIVE" : "ARCHIVED",
    archived_at: row.archived_at ?? null,
    archived_by: row.archived_by ?? null,
    program_id:
      row.program_id !== undefined && row.program_id !== null ? Number(row.program_id) : null,
    batch_count: Number(row.batch_count ?? 0),
    active_batch_count: Number(row.active_batch_count ?? 0),
    closed_batch_count: Number(row.closed_batch_count ?? 0),
  };
};

export const institutionService = {
  async list(search?: string, activeOnly = false, programId?: number): Promise<InstitutionRow[]> {
    const db = getDb();
    const q = search?.trim();
    const conditions: string[] = [];
    const params: unknown[] = [];

    let batchJoin = `LEFT JOIN batches b ON b.institution_id = i.id`;
    if (programId !== undefined) {
      const progRes = await db.query<{ id: number }>(
        `SELECT id FROM programs WHERE id = $1`,
        [programId],
      );
      if (!progRes.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Program not found.");
      }
      params.push(programId);
      batchJoin = `INNER JOIN batches b ON b.institution_id = i.id AND b.program_id = $${params.length}`;
    }

    if (activeOnly) {
      conditions.push(`i.is_active = TRUE`);
    }
    if (q) {
      params.push(`%${q}%`);
      const p = `$${params.length}`;
      conditions.push(`(i.name ILIKE ${p} OR i.code ILIKE ${p} OR i.state ILIKE ${p} OR i.district ILIKE ${p})`);
    }

    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const res = await db.query<InstitutionRow>(
      `${buildInstitutionSelect(batchJoin)}
       ${where}
       GROUP BY i.id
       ORDER BY i.name ASC, i.id ASC`,
      params,
    );
    return res.rows.map(serializeInstitution);
  },

  async getById(id: number): Promise<InstitutionRow> {
    const res = await getDb().query<InstitutionRow>(
      `${buildInstitutionSelect()}
       WHERE i.id = $1
       GROUP BY i.id`,
      [id],
    );
    if (!res.rows[0]) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Institution not found.");
    }
    return serializeInstitution(res.rows[0]);
  },

  async create(input: CreateInstitutionInput, actorUser?: AuthUser): Promise<InstitutionRow> {
    const db = getDb();
    const dup = await db.query<{ id: number; name: string; is_active: boolean }>(
      `SELECT id, name, is_active FROM institutions WHERE UPPER(code) = UPPER($1)`,
      [input.code],
    );
    if (dup.rows[0]) {
      if (!dup.rows[0].is_active) {
        throw new ApiError(
          409,
          ErrorCode.INSTITUTION_CODE_ARCHIVED,
          "An archived institution with this code already exists.",
          { field: "code", institution_id: dup.rows[0].id, name: dup.rows[0].name },
        );
      }
      throw new ApiError(
        409,
        ErrorCode.DUPLICATE_INSTITUTION_CODE,
        "409 Conflict — this code already exists.",
        { field: "code" },
      );
    }

    try {
      const created = await withTransaction(async (client) => {
        const res = await client.query<InstitutionRow>(
          `INSERT INTO institutions (name, code, state, district, contact_person, contact_phone, contact_email)
           VALUES ($1,$2,$3,$4,$5,$6,$7)
           RETURNING *`,
          [
            input.name,
            input.code,
            input.state,
            input.district,
            input.contact_person,
            input.contact_phone,
            input.contact_email,
          ],
        );
        const row = res.rows[0];
        await recordAuditLog(client, {
          actor: actorFromUser(actorUser),
          entityType: "INSTITUTION",
          entityId: row.id,
          entityName: row.name,
          action: "CREATE",
          details: { code: row.code },
        });
        return row;
      }, db);
      return serializeInstitution({ ...created, batch_count: 0, active_batch_count: 0, closed_batch_count: 0 });
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new ApiError(
          409,
          ErrorCode.DUPLICATE_INSTITUTION_CODE,
          "409 Conflict — this code already exists.",
          { field: "code" },
        );
      }
      throw err;
    }
  },

  async update(id: number, input: UpdateInstitutionInput, actorUser?: AuthUser): Promise<InstitutionRow> {
    const existing = await this.getById(id);
    if (!existing.is_active) {
      throw new ApiError(
        409,
        ErrorCode.ENTITY_ARCHIVED,
        "Reactivate this institution before editing it.",
      );
    }
    const merged = {
      name: input.name ?? existing.name,
      code: (input.code ?? existing.code).toUpperCase(),
      state: input.state ?? existing.state,
      district: input.district ?? existing.district,
      contact_person: input.contact_person ?? existing.contact_person,
      contact_phone: input.contact_phone ?? existing.contact_phone,
      contact_email: input.contact_email ?? existing.contact_email,
    };

    const db = getDb();
    let updated: InstitutionRow;
    try {
      updated = await withTransaction(async (client) => {
        if (merged.code !== existing.code.toUpperCase()) {
          const dup = await client.query<{ id: number }>(
            `SELECT id FROM institutions WHERE UPPER(code) = UPPER($1) AND id <> $2`,
            [merged.code, id],
          );
          if (dup.rows[0]) {
            throw new ApiError(
              409,
              ErrorCode.DUPLICATE_INSTITUTION_CODE,
              "409 Conflict — this code already exists.",
              { field: "code" },
            );
          }
        }

        const res = await client.query<InstitutionRow>(
          `UPDATE institutions
           SET name = $1,
               code = $2,
               state = $3,
               district = $4,
               contact_person = $5,
               contact_phone = $6,
               contact_email = $7,
               updated_at = NOW()
           WHERE id = $8
           RETURNING *`,
          [
            merged.name,
            merged.code,
            merged.state,
            merged.district,
            merged.contact_person,
            merged.contact_phone,
            merged.contact_email,
            id,
          ],
        );
        await recordAuditLog(client, {
          actor: actorFromUser(actorUser),
          entityType: "INSTITUTION",
          entityId: id,
          entityName: res.rows[0].name,
          action: "UPDATE",
          details: { updated_fields: Object.keys(input) },
        });
        return res.rows[0];
      }, db);
    } catch (err) {
      if ((err as { code?: string }).code === "23505") {
        throw new ApiError(
          409,
          ErrorCode.DUPLICATE_INSTITUTION_CODE,
          "409 Conflict — this code already exists.",
          { field: "code" },
        );
      }
      throw err;
    }

    return serializeInstitution({
      ...updated,
      batch_count: existing.batch_count ?? 0,
      active_batch_count: existing.active_batch_count ?? 0,
      closed_batch_count: existing.closed_batch_count ?? 0,
    });
  },

  async archive(id: number, actorUser?: AuthUser): Promise<InstitutionRow> {
    await archiveLifecycleEntity("institution", id, actorFromUser(actorUser));
    return this.getById(id);
  },

  async reactivate(id: number, actorUser?: AuthUser): Promise<InstitutionRow> {
    await reactivateLifecycleEntity("institution", id, actorFromUser(actorUser));
    return this.getById(id);
  },

  async remove(id: number, actorUser?: AuthUser): Promise<void> {
    await deleteLifecycleEntity("institution", id, actorFromUser(actorUser));
  },
};
