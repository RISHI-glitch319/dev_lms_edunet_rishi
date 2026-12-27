-- Scope trainer-authored questions to their batch (while still linking to course_id)
ALTER TABLE question_bank
  ADD COLUMN IF NOT EXISTS batch_id INTEGER REFERENCES batches(id) ON DELETE CASCADE,
  ADD COLUMN IF NOT EXISTS created_by INTEGER REFERENCES users(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_question_bank_batch_id ON question_bank (batch_id);
