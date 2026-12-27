-- Automatic test lifecycle scheduler tracking (open/close timestamps & auto-open failure reporting)
ALTER TABLE tests
  ADD COLUMN IF NOT EXISTS opened_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS closed_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS auto_open_error TEXT;
