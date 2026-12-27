import { Router } from "express";
import { z } from "zod";
import { env } from "../config/env.js";
import { requireAuthAllowFirstLogin } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { authRateLimiter } from "../middleware/rateLimit.js";
import { authService } from "../services/authService.js";
import { sendSuccess } from "../types/api.js";
import { newPasswordSchema } from "../utils/password.js";

const loginSchema = z.object({
  role: z.enum(["SUPER_ADMIN", "TRAINER", "STUDENT"]).optional(),
  email: z.string().trim().min(1, "Enter your email").email("Enter a valid email"),
  password: z.string().min(1, "Enter your password"),
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1, "Enter your current password"),
  new_password: newPasswordSchema,
});

const forgotPasswordSchema = z.object({
  email: z.string().trim().min(1, "Enter your email").email("Enter a valid email"),
});

const resetPasswordSchema = z.object({
  token: z.string().trim().min(1, "Reset token is required"),
  new_password: newPasswordSchema,
});

export const authRouter = Router();

authRouter.post(
  "/login",
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const body = loginSchema.parse(req.body);
    const data = await authService.login(body.email, body.password, body.role);
    return sendSuccess(res, data);
  }),
);

authRouter.get(
  "/me",
  requireAuthAllowFirstLogin,
  asyncHandler(async (req, res) => {
    const user = await authService.me(req.user!.id);
    return sendSuccess(res, { user });
  }),
);

authRouter.post(
  "/change-password",
  requireAuthAllowFirstLogin,
  asyncHandler(async (req, res) => {
    const body = changePasswordSchema.parse(req.body);
    const data = await authService.changePassword(req.user!.id, body.current_password, body.new_password);
    return sendSuccess(res, data);
  }),
);

const resolveSafeResetBaseUrl = (originHeader?: string): string => {
  if (!originHeader) return env.APP_BASE_URL;
  try {
    const url = new URL(originHeader);
    if (url.protocol !== "http:" && url.protocol !== "https:") return env.APP_BASE_URL;
    const normalized = url.origin;
    if (env.CORS_ORIGINS.includes(normalized)) return normalized;
    if (
      env.NODE_ENV === "development" &&
      (url.hostname === "localhost" || url.hostname === "127.0.0.1")
    ) {
      return normalized;
    }
  } catch {
    // ignore malformed Origin header
  }
  return env.APP_BASE_URL;
};

authRouter.post(
  "/forgot-password",
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const body = forgotPasswordSchema.parse(req.body);
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    await authService.forgotPassword(body.email, resolveSafeResetBaseUrl(origin));
    // Identical response whether or not the account exists
    return sendSuccess(res, null);
  }),
);

authRouter.post(
  "/reset-password",
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const body = resetPasswordSchema.parse(req.body);
    await authService.resetPassword(body.token, body.new_password);
    return sendSuccess(res, null);
  }),
);
