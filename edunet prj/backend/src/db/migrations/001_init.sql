-- Edunet Unified LMS — Initial PostgreSQL Schema
-- Scope: Auth (F1, F1b, F8), Programs (F2, P1), Institutions (F3),
--        Courses & Course Builder (F4), Batches & CSV Student Import (F5, F6),
--        User Directory & Account Emails (F7).

CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  full_name TEXT NOT NULL,
  email TEXT NOT NULL,
  phone TEXT UNIQUE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('SUPER_ADMIN', 'TRAINER', 'STUDENT')),
  year INTEGER CHECK (year IS NULL OR year BETWEEN 1 AND 4),
  branch TEXT,
  gender TEXT CHECK (gender IS NULL OR gender IN ('FEMALE', 'MALE', 'OTHER')),
  is_first_login BOOLEAN NOT NULL DEFAULT TRUE,
  failed_attempts INTEGER NOT NULL DEFAULT 0 CHECK (failed_attempts >= 0),
  is_locked BOOLEAN NOT NULL DEFAULT FALSE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  email_status TEXT NOT NULL DEFAULT 'PENDING' CHECK (email_status IN ('PENDING', 'SENT', 'FAILED')),
  last_login_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_users_email_lower ON users (LOWER(email));
CREATE INDEX IF NOT EXISTS idx_users_role ON users (role);
CREATE INDEX IF NOT EXISTS idx_users_email_status ON users (email_status);

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id SERIAL PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_password_reset_tokens_user_id ON password_reset_tokens (user_id);

CREATE TABLE IF NOT EXISTS programs (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  code_prefix TEXT NOT NULL DEFAULT 'PRG',
  sponsor TEXT NOT NULL DEFAULT '',
  eligibility_years JSONB NOT NULL,
  eligibility_branches JSONB NOT NULL,
  eligibility_gender TEXT NOT NULL DEFAULT 'ANY' CHECK (eligibility_gender IN ('ANY', 'FEMALE', 'MALE')),
  min_attendance_pct NUMERIC(5, 2) NOT NULL CHECK (min_attendance_pct >= 0 AND min_attendance_pct <= 100),
  pass_pct NUMERIC(5, 2) NOT NULL CHECK (pass_pct >= 0 AND pass_pct <= 100),
  max_retakes INTEGER NOT NULL DEFAULT 1 CHECK (max_retakes >= 0),
  project_mode TEXT NOT NULL DEFAULT 'TEAM' CHECK (project_mode IN ('SOLO', 'TEAM', 'BOTH')),
  max_team_size INTEGER NOT NULL DEFAULT 1 CHECK (max_team_size >= 1),
  project_required BOOLEAN NOT NULL DEFAULT FALSE,
  cert_template_id TEXT,
  trainer_messaging_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_programs_team_size CHECK (
    (project_mode = 'SOLO') OR (max_team_size >= 2)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_programs_name_lower ON programs (LOWER(name));

CREATE TABLE IF NOT EXISTS institutions (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  code TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL DEFAULT '',
  district TEXT NOT NULL DEFAULT '',
  contact_person TEXT NOT NULL DEFAULT '',
  contact_phone TEXT NOT NULL DEFAULT '',
  contact_email TEXT NOT NULL DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS courses (
  id SERIAL PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  is_published BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS course_modules (
  id SERIAL PRIMARY KEY,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  sequence_order INTEGER NOT NULL CHECK (sequence_order >= 1),
  material_type TEXT NOT NULL CHECK (material_type IN ('PDF', 'VIDEO_LINK')),
  material_url TEXT NOT NULL,
  original_filename TEXT,
  file_size_bytes BIGINT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_course_modules_course_order ON course_modules (course_id, sequence_order);

CREATE TABLE IF NOT EXISTS batches (
  id SERIAL PRIMARY KEY,
  batch_code TEXT NOT NULL UNIQUE,
  program_id INTEGER NOT NULL REFERENCES programs(id) ON DELETE RESTRICT,
  institution_id INTEGER NOT NULL REFERENCES institutions(id) ON DELETE RESTRICT,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE RESTRICT,
  trainer_id INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'CLOSED')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_batches_dates CHECK (end_date > start_date)
);

CREATE INDEX IF NOT EXISTS idx_batches_program_id ON batches (program_id);
CREATE INDEX IF NOT EXISTS idx_batches_institution_id ON batches (institution_id);
CREATE INDEX IF NOT EXISTS idx_batches_trainer_id ON batches (trainer_id);

CREATE TABLE IF NOT EXISTS batch_enrollments (
  id SERIAL PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  student_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  removed_at TIMESTAMPTZ,
  CONSTRAINT uq_batch_enrollment UNIQUE (batch_id, student_id)
);

CREATE INDEX IF NOT EXISTS idx_batch_enrollments_student_id ON batch_enrollments (student_id);

CREATE TABLE IF NOT EXISTS import_jobs (
  id TEXT PRIMARY KEY,
  batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
  uploaded_by INTEGER NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  original_filename TEXT NOT NULL,
  total_rows INTEGER NOT NULL DEFAULT 0,
  created_count INTEGER NOT NULL DEFAULT 0,
  enrolled_existing_count INTEGER NOT NULL DEFAULT 0,
  rejected_count INTEGER NOT NULL DEFAULT 0,
  error_csv_filename TEXT,
  errors_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_import_jobs_batch_id ON import_jobs (batch_id, created_at DESC);
