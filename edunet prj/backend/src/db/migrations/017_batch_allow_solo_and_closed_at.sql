-- Support trainer-controlled allow_solo toggle on BOTH batches and batch closure timestamps
ALTER TABLE batches
  ADD COLUMN IF NOT EXISTS allow_solo BOOLEAN DEFAULT NULL,
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ;
