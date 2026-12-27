import { withTransaction, type Queryable } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import { recordAuditLog, type AuditActor } from "./auditLogService.js";

export type LifecycleEntityKind = "program" | "institution";

const ENTITY_META: Record<
  LifecycleEntityKind,
  {
    table: "programs" | "institutions";
    fkColumn: "program_id" | "institution_id";
    label: string;
    auditType: "PROGRAM" | "INSTITUTION";
  }
> = {
  program: { table: "programs", fkColumn: "program_id", label: "Program", auditType: "PROGRAM" },
  institution: {
    table: "institutions",
    fkColumn: "institution_id",
    label: "Institution",
    auditType: "INSTITUTION",
  },
};

interface BatchSummary {
  id: number;
  code: string;
  status: string;
  cert_generation_status: string;
}

async function lockAndInspectBatches(
  client: Queryable,
  kind: LifecycleEntityKind,
  id: number,
) {
  const meta = ENTITY_META[kind];
  const existsRes = await client.query<{ id: number; name: string; is_active: boolean }>(
    `SELECT id, name, is_active FROM ${meta.table} WHERE id = $1 FOR UPDATE`,
    [id],
  );
  const entity = existsRes.rows[0];
  if (!entity) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, `${meta.label} not found.`);
  }

  const batchesRes = await client.query<BatchSummary>(
    `SELECT id, batch_code AS code, status, cert_generation_status
     FROM batches
     WHERE ${meta.fkColumn} = $1
     ORDER BY created_at DESC, id DESC`,
    [id],
  );
  const allBatches = batchesRes.rows;
  const activeBatches = allBatches.filter((b) => b.status === "ACTIVE");
  const certGeneratingBatches = allBatches.filter(
    (b) => b.status === "CLOSED" && b.cert_generation_status === "IN_PROGRESS",
  );
  return { meta, entity, allBatches, activeBatches, certGeneratingBatches };
}

export async function archiveLifecycleEntity(
  kind: LifecycleEntityKind,
  id: number,
  actor?: AuditActor,
): Promise<void> {
  await withTransaction(async (client) => {
    const { meta, entity, activeBatches, certGeneratingBatches } = await lockAndInspectBatches(
      client,
      kind,
      id,
    );
    if (!entity.is_active) {
      throw new ApiError(409, ErrorCode.ENTITY_ARCHIVED, `${meta.label} is already archived.`);
    }
    if (activeBatches.length > 0) {
      throw new ApiError(
        409,
        ErrorCode.ENTITY_HAS_ACTIVE_BATCHES,
        `Cannot archive ${meta.label} while it has active batches. Close all active batches first.`,
        {
          batches: activeBatches.slice(0, 5),
          count: activeBatches.length,
          batch_codes: activeBatches.map((b) => b.code),
        },
      );
    }
    if (certGeneratingBatches.length > 0) {
      throw new ApiError(
        409,
        ErrorCode.CERTIFICATE_GENERATION_IN_PROGRESS,
        "Certificate PDF generation is still in progress for an associated closed batch.",
        { batches: certGeneratingBatches.slice(0, 5), count: certGeneratingBatches.length },
      );
    }

    await client.query(
      `UPDATE ${meta.table}
       SET is_active = FALSE,
           archived_at = NOW(),
           archived_by = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [id, actor?.full_name ?? "Super Admin"],
    );

    await recordAuditLog(client, {
      actor,
      entityType: meta.auditType,
      entityId: id,
      entityName: entity.name,
      action: "ARCHIVE",
      details: {
        event: `${meta.auditType}_ARCHIVED`,
        performed_by: actor?.id ?? null,
      },
    });
  });
}

export async function reactivateLifecycleEntity(
  kind: LifecycleEntityKind,
  id: number,
  actor?: AuditActor,
): Promise<void> {
  await withTransaction(async (client) => {
    const { meta, entity } = await lockAndInspectBatches(client, kind, id);
    if (entity.is_active) {
      throw new ApiError(409, ErrorCode.CONFLICT, `${meta.label} is already active.`);
    }
    await client.query(
      `UPDATE ${meta.table}
       SET is_active = TRUE,
           archived_at = NULL,
           archived_by = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [id],
    );

    await recordAuditLog(client, {
      actor,
      entityType: meta.auditType,
      entityId: id,
      entityName: entity.name,
      action: "REACTIVATE",
      details: {
        event: `${meta.auditType}_REACTIVATED`,
        performed_by: actor?.id ?? null,
      },
    });
  });
}

export async function deleteLifecycleEntity(
  kind: LifecycleEntityKind,
  id: number,
  actor?: AuditActor,
): Promise<void> {
  await withTransaction(async (client) => {
    const { meta, entity, allBatches, activeBatches } = await lockAndInspectBatches(client, kind, id);
    if (activeBatches.length > 0) {
      throw new ApiError(
        409,
        ErrorCode.ENTITY_HAS_ACTIVE_BATCHES,
        `Cannot delete ${meta.label} while it has active batches.`,
        {
          batches: activeBatches.slice(0, 5),
          count: activeBatches.length,
          batch_codes: activeBatches.map((b) => b.code),
        },
      );
    }
    if (allBatches.length > 0) {
      throw new ApiError(
        409,
        ErrorCode.ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY,
        `Cannot permanently delete ${meta.label} because it has batch history. Archive it instead.`,
        {
          batches: allBatches.slice(0, 5),
          count: allBatches.length,
          batch_codes: allBatches.map((b) => b.code),
          suggested_action: "ARCHIVE",
        },
      );
    }

    const label = kind === "program" ? "Program" : "Institution";
    const [annRes, reqRes] = await Promise.all([
      kind === "program"
        ? client.query<{ count: number }>(
            `SELECT COUNT(*)::int AS count FROM announcements WHERE program_id = $1`,
            [id],
          )
        : Promise.resolve({ rows: [{ count: 0 }] }),
      client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count
         FROM admin_requests ar
         WHERE ar.status = 'OPEN'
           AND (
             ($2 = 'program' AND (ar.payload_json->>'program_id') = $1::text)
             OR ($2 = 'institution' AND (ar.payload_json->>'institution_id') = $1::text)
           )`,
        [String(id), kind],
      ),
    ]);
    const annCount = Number(annRes.rows[0]?.count ?? 0);
    const reqCount = Number(reqRes.rows[0]?.count ?? 0);
    if (annCount > 0 || reqCount > 0) {
      const parts: string[] = [];
      if (annCount > 0) parts.push(`${annCount} linked announcement${annCount === 1 ? "" : "s"}`);
      if (reqCount > 0) parts.push(`${reqCount} pending admin request${reqCount === 1 ? "" : "s"}`);
      throw new ApiError(
        409,
        ErrorCode.ENTITY_HAS_LINKED_RECORDS,
        `Cannot delete ${label} because it has ${parts.join(" and ")}. Archive it instead.`,
        { announcements: annCount, pending_requests: reqCount },
      );
    }

    const snapRes = await client.query<Record<string, unknown>>(
      `SELECT * FROM ${meta.table} WHERE id = $1`,
      [id],
    );
    const snapshot = snapRes.rows[0] ?? {};

    try {
      await client.query(`DELETE FROM ${meta.table} WHERE id = $1`, [id]);
    } catch (err) {
      if ((err as { code?: string }).code === "23503") {
        throw new ApiError(
          409,
          ErrorCode.ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY,
          `Cannot permanently delete ${meta.label} because it has batch history. Archive it instead.`,
        );
      }
      throw err;
    }

    await recordAuditLog(client, {
      actor,
      entityType: meta.auditType,
      entityId: id,
      entityName: entity.name,
      action: "DELETE",
      details: {
        event: `${meta.auditType}_DELETED`,
        performed_by: actor?.id ?? null,
        deleted_snapshot: snapshot,
      },
    });
  });
}
