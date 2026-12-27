import { env } from "../config/env.js";
import { getDb, withTransaction } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { AuthUser, Role, UserRow } from "../types/domain.js";
import { hashPassword, verifyPassword } from "../utils/password.js";
import { generateResetToken, hashToken, signAccessToken } from "../utils/tokens.js";
import { emailWorker } from "../workers/emailWorker.js";

const toAuthUser = (u: Pick<UserRow, "id" | "full_name" | "email" | "role" | "is_first_login">): AuthUser => ({
  id: u.id,
  full_name: u.full_name,
  email: u.email,
  role: u.role,
  is_first_login: u.is_first_login,
});

export const authService = {
  /** F1 — Authenticate user, enforce deactivation, 5-attempt lockout, and optional role match. */
  async login(
    email: string,
    password: string,
    expectedRole?: Role,
  ): Promise<{ token: string; user: AuthUser }> {
    const db = getDb();
    const res = await db.query<UserRow>(
      `SELECT id, full_name, email, password_hash, role, is_first_login,
              failed_attempts, is_locked, is_active, token_version
       FROM users
       WHERE LOWER(email) = LOWER($1)`,
      [email.trim()],
    );

    const user = res.rows[0];
    if (!user) {
      throw new ApiError(401, ErrorCode.AUTH_INVALID_CREDENTIALS, "Incorrect email or password.");
    }

    if (!user.is_active) {
      throw new ApiError(403, ErrorCode.AUTH_ACCOUNT_INACTIVE, "This account has been deactivated.");
    }

    if (user.is_locked) {
      throw new ApiError(
        423,
        ErrorCode.AUTH_ACCOUNT_LOCKED,
        `Account locked after ${env.MAX_FAILED_LOGIN_ATTEMPTS} failed attempts.`,
      );
    }

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) {
      const nextAttempts = user.failed_attempts + 1;
      const shouldLock = nextAttempts >= env.MAX_FAILED_LOGIN_ATTEMPTS;

      await db.query(
        `UPDATE users
         SET failed_attempts = $1, is_locked = $2, updated_at = NOW()
         WHERE id = $3`,
        [nextAttempts, shouldLock, user.id],
      );

      if (shouldLock) {
        throw new ApiError(
          423,
          ErrorCode.AUTH_ACCOUNT_LOCKED,
          `Account locked after ${env.MAX_FAILED_LOGIN_ATTEMPTS} failed attempts.`,
        );
      }

      const attemptsLeft = env.MAX_FAILED_LOGIN_ATTEMPTS - nextAttempts;
      throw new ApiError(
        401,
        ErrorCode.AUTH_INVALID_CREDENTIALS,
        `Incorrect email or password. ${attemptsLeft} attempt${attemptsLeft === 1 ? "" : "s"} left before your account is locked.`,
        { attempts_left: attemptsLeft },
      );
    }

    await db.query(
      `UPDATE users
       SET failed_attempts = 0, last_login_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [user.id],
    );

    if (expectedRole && user.role !== expectedRole) {
      throw new ApiError(
        403,
        ErrorCode.AUTH_ROLE_MISMATCH,
        "This account isn't registered as the selected role.",
      );
    }

    const authUser = toAuthUser(user);
    const token = signAccessToken({ ...authUser, token_version: user.token_version });
    return { token, user: authUser };
  },

  /** Refreshes the authenticated user's profile on page reload. */
  async me(userId: number): Promise<AuthUser> {
    const res = await getDb().query<UserRow>(
      `SELECT id, full_name, email, role, is_first_login
       FROM users WHERE id = $1`,
      [userId],
    );
    const user = res.rows[0];
    if (!user) {
      throw new ApiError(401, ErrorCode.UNAUTHORIZED, "User not found.");
    }
    return toAuthUser(user);
  },

  /** F8 — Change password, clear `is_first_login`, revoke all other sessions, and return a fresh token. */
  async changePassword(
    userId: number,
    currentPassword: string,
    newPassword: string,
  ): Promise<{ token: string; user: AuthUser }> {
    const db = getDb();
    const res = await db.query<UserRow>(
      `SELECT id, full_name, email, password_hash, role, is_first_login, is_active
       FROM users WHERE id = $1`,
      [userId],
    );
    const user = res.rows[0];
    if (!user || !user.is_active) {
      throw new ApiError(401, ErrorCode.UNAUTHORIZED, "Please sign in again.");
    }

    const matches = await verifyPassword(currentPassword, user.password_hash);
    if (!matches) {
      throw new ApiError(400, ErrorCode.INVALID_CURRENT_PASSWORD, "Current password is incorrect.");
    }

    if (currentPassword === newPassword) {
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "Choose a password different from the current one.",
      );
    }

    const nextHash = await hashPassword(newPassword);
    const updated = await db.query<UserRow>(
      `UPDATE users
       SET password_hash = $1,
           is_first_login = FALSE,
           failed_attempts = 0,
           token_version = token_version + 1,
           updated_at = NOW()
       WHERE id = $2
       RETURNING id, full_name, email, role, is_first_login, token_version`,
      [nextHash, userId],
    );

    const authUser = toAuthUser(updated.rows[0]);
    const token = signAccessToken({ ...authUser, token_version: updated.rows[0].token_version });
    return { token, user: authUser };
  },

  /**
   * F1b — Request a time-limited password reset token.
   * Always returns cleanly whether or not the email exists (prevents user enumeration).
   */
  async forgotPassword(email: string, appBaseUrl = env.APP_BASE_URL): Promise<void> {
    const db = getDb();
    const res = await db.query<UserRow>(
      `SELECT id, full_name, email, is_active
       FROM users WHERE LOWER(email) = LOWER($1)`,
      [email.trim()],
    );
    const user = res.rows[0];
    if (!user || !user.is_active) return;

    const { rawToken, tokenHash } = generateResetToken();
    const expiresAt = new Date(Date.now() + env.PASSWORD_RESET_TTL_MINUTES * 60_000);

    await withTransaction(async (client) => {
      // Invalidate any prior unused tokens for this user
      await client.query(
        `UPDATE password_reset_tokens SET used_at = NOW()
         WHERE user_id = $1 AND used_at IS NULL`,
        [user.id],
      );
      await client.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [user.id, tokenHash, expiresAt.toISOString()],
      );
    });

    const baseUrl = appBaseUrl.replace(/\/+$/, "");
    const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(rawToken)}`;
    emailWorker.enqueuePasswordReset({
      userId: user.id,
      email: user.email,
      fullName: user.full_name,
      resetUrl,
    });
  },

  /** F1b — Validate reset token, set new password, and clear any lockout. */
  async resetPassword(rawToken: string, newPassword: string): Promise<void> {
    const tokenHash = hashToken(rawToken);
    const newHash = await hashPassword(newPassword);

    await withTransaction(async (client) => {
      const res = await client.query<{
        id: number;
        user_id: number;
        expires_at: string | Date;
        used_at: string | Date | null;
      }>(
        `SELECT id, user_id, expires_at, used_at
         FROM password_reset_tokens
         WHERE token_hash = $1
         FOR UPDATE`,
        [tokenHash],
      );

      const record = res.rows[0];
      if (!record || record.used_at !== null) {
        throw new ApiError(400, ErrorCode.RESET_TOKEN_INVALID, "This reset link is invalid or has expired.");
      }
      if (new Date(record.expires_at).getTime() < Date.now()) {
        throw new ApiError(400, ErrorCode.RESET_TOKEN_EXPIRED, "This reset link has expired.");
      }

      await client.query(
        `UPDATE users
         SET password_hash = $1,
             is_locked = FALSE,
             failed_attempts = 0,
             is_first_login = FALSE,
             token_version = token_version + 1,
             updated_at = NOW()
         WHERE id = $2`,
        [newHash, record.user_id],
      );

      // Mark this token and any other outstanding tokens for this user as used
      await client.query(
        `UPDATE password_reset_tokens SET used_at = NOW()
         WHERE user_id = $1 AND used_at IS NULL`,
        [record.user_id],
      );
    });
  },
};
