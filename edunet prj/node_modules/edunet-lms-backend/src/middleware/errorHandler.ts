import type { NextFunction, Request, Response } from "express";
import multer from "multer";
import { ZodError } from "zod";
import { env } from "../config/env.js";
import { ApiError, ErrorCode } from "../types/api.js";

/** Wraps async Express handlers so rejected promises flow into `errorHandler`. */
export const asyncHandler =
  <T extends Request = Request>(
    fn: (req: T, res: Response, next: NextFunction) => Promise<unknown>,
  ) =>
  (req: T, res: Response, next: NextFunction) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };

export const notFoundHandler = (req: Request, _res: Response, next: NextFunction) => {
  next(new ApiError(404, ErrorCode.NOT_FOUND, `Route not found: ${req.method} ${req.originalUrl}`));
};

export const errorHandler = (
  err: unknown,
  _req: Request,
  res: Response,
  _next: NextFunction,
) => {
  if (err instanceof ApiError) {
    return res.status(err.status).json({
      success: false,
      error_code: err.errorCode,
      message: err.message,
      details: err.details ?? {},
    });
  }

  if (err instanceof ZodError) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of err.issues) {
      const key = issue.path.join(".") || "_root";
      if (!fieldErrors[key]) fieldErrors[key] = [];
      fieldErrors[key].push(issue.message);
    }
    return res.status(400).json({
      success: false,
      error_code: ErrorCode.VALIDATION_ERROR,
      message: err.issues[0]?.message ?? "Invalid request data.",
      details: { fields: fieldErrors },
    });
  }

  if (err instanceof multer.MulterError) {
    if (err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).json({
        success: false,
        error_code: ErrorCode.FILE_TOO_LARGE,
        message: "Uploaded file exceeds the maximum allowed size.",
        details: { code: err.code },
      });
    }
    return res.status(400).json({
      success: false,
      error_code: ErrorCode.VALIDATION_ERROR,
      message: err.message,
      details: { code: err.code },
    });
  }

  // Invalid JSON body from express.json()
  if (err instanceof SyntaxError && "body" in err) {
    return res.status(400).json({
      success: false,
      error_code: ErrorCode.VALIDATION_ERROR,
      message: "Malformed JSON request body.",
      details: {},
    });
  }

  // PostgreSQL unique violation fallback
  const pgErr = err as { code?: string; detail?: string; constraint?: string };
  if (pgErr?.code === "23505") {
    return res.status(409).json({
      success: false,
      error_code: ErrorCode.CONFLICT,
      message: "A record with the same unique value already exists.",
      details: pgErr.constraint ? { constraint: pgErr.constraint } : {},
    });
  }
  if (pgErr?.code === "23503") {
    return res.status(400).json({
      success: false,
      error_code: ErrorCode.VALIDATION_ERROR,
      message: "Referenced record does not exist.",
      details: {},
    });
  }
  if (pgErr?.code === "22P02") {
    return res.status(400).json({
      success: false,
      error_code: ErrorCode.VALIDATION_ERROR,
      message: "Invalid identifier or value format.",
      details: {},
    });
  }

  if (env.NODE_ENV !== "test") {
    console.error("Unhandled error:", err);
  }

  return res.status(500).json({
    success: false,
    error_code: ErrorCode.INTERNAL_ERROR,
    message: "An unexpected server error occurred.",
    details: {},
  });
};
