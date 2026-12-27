-- Track acting admin name on archived items, certificate PDF generation state on batches,
-- and immutable audit logs for Program & Institution lifecycle actions.

ALTER TABLE programs
  ADD COLUMN IF NOT EXISTS archived_by TEXT;

ALTER TABLE institutions
  ADD COLUMN IF NOT EXISTS archived_by TEXT;

ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS cert_generation_status TEXT NOT NULL DEFAULT 'IDLE'
  CHECK (cert_generation_status IN ('IDLE', 'IN_PROGRESS', 'COMPLETED'));

CREATE TABLE IF NOT EXISTS audit_logs (
  id SERIAL PRIMARY KEY,
  actor_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  entity_name TEXT NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('CREATE', 'UPDATE', 'ARCHIVE', 'REACTIVATE', 'DELETE')),
  details JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_audit_logs_entity ON audit_logs (entity_type, entity_id, created_at DESC);
