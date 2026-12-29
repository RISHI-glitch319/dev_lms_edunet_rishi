-- Invalidate all active JWT sessions whenever a user changes/resets their password
-- or when an admin resends an invite or deactivates the account.
ALTER TABLE users
  ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
