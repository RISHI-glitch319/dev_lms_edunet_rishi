-- Enforce non-empty MCQ text and options A-D at the database level
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'chk_question_bank_non_empty'
  ) THEN
    ALTER TABLE question_bank
      ADD CONSTRAINT chk_question_bank_non_empty CHECK (
        length(btrim(question_text)) > 0
        AND length(btrim(option_a)) > 0
        AND length(btrim(option_b)) > 0
        AND length(btrim(option_c)) > 0
        AND length(btrim(option_d)) > 0
      );
  END IF;
END $$;
