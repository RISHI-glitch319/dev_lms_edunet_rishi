ALTER TABLE project_submissions
  DROP CONSTRAINT IF EXISTS project_submissions_team_id_key,
  DROP CONSTRAINT IF EXISTS project_submissions_solo_registration_id_key,
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS is_latest BOOLEAN NOT NULL DEFAULT TRUE,
  ADD COLUMN IF NOT EXISTS history_json JSONB NOT NULL DEFAULT '[]'::jsonb;

WITH ranked AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY team_id
           ORDER BY COALESCE(version, 1) DESC, id DESC
         ) AS rn
  FROM project_submissions
  WHERE team_id IS NOT NULL
)
UPDATE project_submissions ps
SET is_latest = FALSE
FROM ranked r
WHERE ps.id = r.id AND r.rn > 1;

WITH ranked_solo AS (
  SELECT id,
         ROW_NUMBER() OVER (
           PARTITION BY solo_registration_id
           ORDER BY COALESCE(version, 1) DESC, id DESC
         ) AS rn
  FROM project_submissions
  WHERE solo_registration_id IS NOT NULL
)
UPDATE project_submissions ps
SET is_latest = FALSE
FROM ranked_solo r
WHERE ps.id = r.id AND r.rn > 1;

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_sub_latest_team
  ON project_submissions (team_id) WHERE team_id IS NOT NULL AND is_latest = TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_sub_latest_solo
  ON project_submissions (solo_registration_id) WHERE solo_registration_id IS NOT NULL AND is_latest = TRUE;

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_sub_team_version
  ON project_submissions (team_id, version) WHERE team_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS uq_project_sub_solo_version
  ON project_submissions (solo_registration_id, version) WHERE solo_registration_id IS NOT NULL;
