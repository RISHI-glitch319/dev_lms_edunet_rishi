ALTER TABLE courses
  ADD COLUMN IF NOT EXISTS course_code TEXT;

UPDATE courses
SET course_code = 'CRS-' || LPAD(id::text, 3, '0')
WHERE course_code IS NULL OR BTRIM(course_code) = '';

ALTER TABLE courses
  ALTER COLUMN course_code SET NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_courses_course_code_upper
  ON courses (UPPER(course_code));

ALTER TABLE course_modules
  ADD COLUMN IF NOT EXISTS video_url TEXT;
