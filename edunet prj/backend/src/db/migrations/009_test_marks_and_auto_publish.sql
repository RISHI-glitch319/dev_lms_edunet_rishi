-- Support optional total_marks on batch tests (ELAM-192 rework / ELAM-275)
ALTER TABLE tests
  ADD COLUMN IF NOT EXISTS total_marks INTEGER CHECK (total_marks IS NULL OR total_marks >= 1);
