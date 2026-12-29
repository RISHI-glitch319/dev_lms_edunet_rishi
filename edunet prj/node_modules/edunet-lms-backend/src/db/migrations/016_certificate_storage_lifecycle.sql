ALTER TABLE certificates
  ADD COLUMN IF NOT EXISTS program_id INTEGER REFERENCES programs(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'NOT_ELIGIBLE',
  ADD COLUMN IF NOT EXISTS storage_path TEXT,
  ADD COLUMN IF NOT EXISTS file_size_bytes INTEGER,
  ADD COLUMN IF NOT EXISTS pdf_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS signature TEXT,
  ADD COLUMN IF NOT EXISTS generation_error TEXT,
  ADD COLUMN IF NOT EXISTS revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS revoked_reason TEXT;

UPDATE certificates c
SET program_id = b.program_id
FROM batches b
WHERE c.batch_id = b.id AND c.program_id IS NULL;

UPDATE certificates
SET status = CASE
  WHEN revoked_at IS NOT NULL THEN 'REVOKED'
  WHEN is_eligible = FALSE THEN 'NOT_ELIGIBLE'
  WHEN is_eligible = TRUE AND certificate_uid IS NOT NULL AND issued_at IS NOT NULL THEN 'ISSUED'
  ELSE 'ELIGIBLE'
END;

ALTER TABLE certificates
  DROP CONSTRAINT IF EXISTS certificates_status_check,
  ADD CONSTRAINT certificates_status_check
    CHECK (status IN ('NOT_ELIGIBLE', 'ELIGIBLE', 'ISSUED', 'REVOKED'));

CREATE INDEX IF NOT EXISTS idx_certificates_program_student ON certificates (program_id, student_id);
CREATE INDEX IF NOT EXISTS idx_certificates_status ON certificates (batch_id, status);
