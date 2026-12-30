-- Add optional session_time (HH:mm) column to attendance_sessions
ALTER TABLE attendance_sessions
  ADD COLUMN IF NOT EXISTS session_time TEXT;
