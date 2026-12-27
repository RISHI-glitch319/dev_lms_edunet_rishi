import rateLimit from "express-rate-limit";
import { env } from "../config/env.js";
import { ErrorCode } from "../types/api.js";

const isTest = env.NODE_ENV === "test";

export const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isTest ? 10_000 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error_code: ErrorCode.RATE_LIMITED,
    message: "Too many requests. Please try again in a few minutes.",
    details: {},
  },
});

export const apiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: isTest ? 10_000 : 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: {
    success: false,
    error_code: ErrorCode.RATE_LIMITED,
    message: "Rate limit exceeded. Please slow down.",
    details: {},
  },
});
