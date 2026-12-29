import { http, HttpResponse } from "msw";
import type { AuthUser } from "@/types/auth";
import { deactivatedEmails } from "./sharedState";

/**
 * In-browser mock of the auth endpoints so the frontend can run before the
 * backend exists. Enable with VITE_USE_MOCKS=true.
 *
 * Demo accounts:
 *   admin@edunet.org    / Admin@123    (Super Admin)
 *   trainer@edunet.org  / Temp@123     (Trainer, first login → forced password change)
 *   student@edunet.org  / Student@123  (Student)
 * Pick the matching "Sign in as" role, or login returns 403 AUTH_ROLE_MISMATCH.
 *
 * Forgot/reset password generates a single-use, 60-minute token per user, logs
 * the reset link to the console, and notifies ForgotPasswordPage (mock mode only).
 */
interface MockUser extends AuthUser { password: string; failed_attempts: number; is_locked: boolean; is_active: boolean; }
interface MockResetToken { token: string; userId: number | string; expiresAt: number; }

const USERS_KEY = "edunet.mock.users";
const TOKENS_KEY = "edunet.mock.resetTokens";
const RESET_TTL_MS = 60 * 60_000;

const defaultUsers: MockUser[] = [
  { id: 1, full_name: "Asha Admin", email: "admin@edunet.org", role: "SUPER_ADMIN", is_first_login: false, password: "Admin@123", failed_attempts: 0, is_locked: false, is_active: true },
  { id: 2, full_name: "Ravi Trainer", email: "trainer@edunet.org", role: "TRAINER", is_first_login: true, password: "Temp@123", failed_attempts: 0, is_locked: false, is_active: true },
  { id: 3, full_name: "Priya Student", email: "student@edunet.org", role: "STUDENT", is_first_login: false, password: "Student@123", failed_attempts: 0, is_locked: false, is_active: true },
];

const readJson = <T,>(key: string, fallback: T): T => {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch { return fallback; }
};
const writeJson = (key: string, value: unknown) => {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* ignore */ }
};

// Persist in localStorage so lockout & reset links survive reloads and opening in a new tab.
const users: MockUser[] = readJson<MockUser[]>(USERS_KEY, defaultUsers);
let resetTokens: MockResetToken[] = readJson<MockResetToken[]>(TOKENS_KEY, []);
const saveUsers = () => writeJson(USERS_KEY, users);
const saveTokens = () => writeJson(TOKENS_KEY, resetTokens);

const publicUser = ({ password: _p, failed_attempts: _f, is_locked: _l, is_active: _a, ...u }: MockUser): AuthUser => u;
const fail = (status: number, error_code: string, message: string, details?: object) =>
  HttpResponse.json({ success: false, error_code, message, details }, { status });
const ok = <T,>(data: T) => HttpResponse.json({ success: true, data });
const userFromAuth = (req: Request) => {
  const id = req.headers.get("Authorization")?.replace("Bearer mock-token-", "");
  return users.find((u) => String(u.id) === id);
};

export const handlers = [
  http.post("*/api/auth/login", async ({ request }) => {
    const { role, email, password } = (await request.json()) as { role?: string; email: string; password: string };
    const user = users.find((u) => u.email.toLowerCase() === email.toLowerCase());
    if (!user) return fail(401, "AUTH_INVALID_CREDENTIALS", "Incorrect email or password.");
    // Also inactive when a Super Admin deactivated it in the user directory (see sharedState.ts).
    if (!user.is_active || deactivatedEmails.has(user.email.toLowerCase())) return fail(403, "AUTH_ACCOUNT_INACTIVE", "This account has been deactivated.");
    if (user.is_locked) return fail(423, "AUTH_ACCOUNT_LOCKED", "Account locked after 5 failed attempts.");
    if (user.password !== password) {
      user.failed_attempts += 1;
      if (user.failed_attempts >= 5) {
        user.is_locked = true;
        saveUsers();
        return fail(423, "AUTH_ACCOUNT_LOCKED", "Account locked after 5 failed attempts.");
      }
      saveUsers();
      const left = 5 - user.failed_attempts;
      return fail(401, "AUTH_INVALID_CREDENTIALS", `Incorrect email or password. ${left} attempt${left === 1 ? "" : "s"} left before your account is locked.`, { attempts_left: left });
    }
    user.failed_attempts = 0;
    if (role && role !== user.role) return fail(403, "AUTH_ROLE_MISMATCH", "This account isn't registered as the selected role.");
    saveUsers();
    return ok({ token: `mock-token-${user.id}`, user: publicUser(user) });
  }),

  http.post("*/api/auth/change-password", async ({ request }) => {
    const user = userFromAuth(request);
    if (!user) return fail(401, "UNAUTHORIZED", "Please sign in again.");
    const { current_password, new_password } = (await request.json()) as { current_password: string; new_password: string };
    if (user.password !== current_password) return fail(400, "INVALID_CURRENT_PASSWORD", "Current password is incorrect.");
    user.password = new_password;
    user.is_first_login = false;
    user.failed_attempts = 0;
    saveUsers();
    return ok({ user: publicUser(user) });
  }),

  http.post("*/api/auth/forgot-password", async ({ request }) => {
    const { email } = (await request.json()) as { email: string };
    const user = users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase() && u.is_active);
    if (user) {
      const token = crypto.randomUUID();
      resetTokens = [
        ...resetTokens.filter((t) => t.userId !== user.id && t.expiresAt > Date.now()),
        { token, userId: user.id, expiresAt: Date.now() + RESET_TTL_MS },
      ];
      saveTokens();
      const path = `/reset-password?token=${encodeURIComponent(token)}`;
      const fullUrl = `${window.location.origin}${path}`;
      console.info(`[Mock Email] To: ${user.email}\nSubject: Reset Password Notification\nReset link (60 min, single-use): ${fullUrl}`);
      window.dispatchEvent(new CustomEvent("mock:reset-email", { detail: { path, fullUrl } }));
    }
    // Always return the same response so unknown emails aren't revealed.
    return ok(null);
  }),

  http.post("*/api/auth/reset-password", async ({ request }) => {
    const { token, new_password } = (await request.json()) as { token: string; new_password: string };
    const record = resetTokens.find((t) => t.token === token);
    if (!record) return fail(400, "RESET_TOKEN_INVALID", "This reset link is invalid.");
    if (record.expiresAt <= Date.now()) return fail(400, "RESET_TOKEN_EXPIRED", "This reset link has expired.");
    const user = users.find((u) => u.id === record.userId);
    if (!user) return fail(400, "RESET_TOKEN_INVALID", "This reset link is invalid.");
    user.password = new_password;
    user.is_locked = false;
    user.failed_attempts = 0;
    user.is_first_login = false;
    saveUsers();
    resetTokens = resetTokens.filter((t) => t.token !== token);
    saveTokens();
    return ok(null);
  }),
];
