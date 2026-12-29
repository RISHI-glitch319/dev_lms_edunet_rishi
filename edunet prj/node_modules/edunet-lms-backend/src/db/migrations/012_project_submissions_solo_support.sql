ALTER TABLE project_submissions
  ALTER COLUMN team_id DROP NOT NULL,
  ADD COLUMN IF NOT EXISTS solo_registration_id INTEGER UNIQUE REFERENCES project_solo_registrations(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS submitted_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS notes TEXT,
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

UPDATE project_submissions ps
SET batch_id = pt.batch_id
FROM project_teams pt
WHERE ps.team_id = pt.id AND ps.batch_id IS NULL;

ALTER TABLE project_submissions
  DROP CONSTRAINT IF EXISTS chk_project_submission_owner;

ALTER TABLE project_submissions
  ADD CONSTRAINT chk_project_submission_owner
  CHECK (
    (team_id IS NOT NULL)::int + (solo_registration_id IS NOT NULL)::int = 1
  );

CREATE INDEX IF NOT EXISTS idx_project_submissions_batch_id ON project_submissions (batch_id);
