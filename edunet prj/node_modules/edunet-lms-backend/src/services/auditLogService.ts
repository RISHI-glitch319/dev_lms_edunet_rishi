import { getDb, type Queryable } from "../db/pool.js";
import type { AuthUser } from "../types/domain.js";

export type AuditAction = "CREATE" | "UPDATE" | "ARCHIVE" | "REACTIVATE" | "DELETE";

export interface AuditActor {
  id: number | null;
  full_name: string;
  role: string;
}

export interface AuditLogRow {
  id: number;
  actor_id: number | null;
  actor_name: string;
  actor_role: string;
  entity_type: string;
  entity_id: string;
  entity_name: string;
  action: AuditAction;
  details: Record<string, unknown>;
  created_at: string;
}

export function actorFromUser(user?: Pick<AuthUser, "id" | "full_name" | "role">): AuditActor {
  if (!user) return { id: null, full_name: "System", role: "SUPER_ADMIN" };
  return { id: user.id, full_name: user.full_name, role: user.role };
}

export async function recordAuditLog(
  db: Queryable,
  entry: {
    actor?: AuditActor;
    entityType: "PROGRAM" | "INSTITUTION";
    entityId: number | string;
    entityName: string;
    action: AuditAction;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  const actor = entry.actor ?? { id: null, full_name: "System", role: "SUPER_ADMIN" };
  await db.query(
    `INSERT INTO audit_logs (actor_id, actor_name, actor_role, entity_type, entity_id, entity_name, action, details)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      actor.id,
      actor.full_name,
      actor.role,
      entry.entityType,
      String(entry.entityId),
      entry.entityName,
      entry.action,
      JSON.stringify(entry.details ?? {}),
    ],
  );
}

export async function listAuditLogs(filters: {
  entity_type?: string;
  entity_id?: string;
}): Promise<AuditLogRow[]> {
  const conditions: string[] = [];
  const params: unknown[] = [];
  if (filters.entity_type) {
    params.push(filters.entity_type.toUpperCase());
    conditions.push(`entity_type = $${params.length}`);
  }
  if (filters.entity_id) {
    params.push(filters.entity_id);
    conditions.push(`entity_id = $${params.length}`);
  }
  const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
  const res = await getDb().query<AuditLogRow>(
    `SELECT *, actor_id AS performed_by FROM audit_logs ${where} ORDER BY created_at DESC, id DESC`,
    params,
  );
  return res.rows;
}
