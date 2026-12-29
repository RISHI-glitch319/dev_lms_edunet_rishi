ALTER TABLE batches
  DROP CONSTRAINT IF EXISTS batches_cert_generation_status_check,
  ADD CONSTRAINT batches_cert_generation_status_check
    CHECK (cert_generation_status IN ('IDLE', 'IN_PROGRESS', 'COMPLETED', 'FAILED')),
  ADD COLUMN IF NOT EXISTS cert_evaluation_error TEXT;
