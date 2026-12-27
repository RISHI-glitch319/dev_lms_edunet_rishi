import type { NextFunction, Request, Response } from "express";
import { getDb } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { Role } from "../types/domain.js";
import { verifyAccessToken, verifyMaterialToken } from "../utils/tokens.js";

/**
 * Verifies the Bearer JWT, loads current user state from PostgreSQL
 * (so deactivations or forced password changes take effect immediately),
 * and enforces the FORCE_PASSWORD_CHANGE guard unless `allowFirstLogin` is true.
 */
export const authenticate = (
  options: { allowFirstLogin?: boolean; allowQueryMaterialToken?: boolean } = {},
) => {
  return async (req: Request, _res: Response, next: NextFunction) => {
    try {
      const header = req.headers.authorization;
      const queryToken =
        options.allowQueryMaterialToken && typeof req.query.token === "string"
          ? req.query.token.trim()
          : "";

      if (!header?.startsWith("Bearer ") && !queryToken) {
        throw new ApiError(401, ErrorCode.UNAUTHORIZED, "Authentication token is required.");
      }

      let payload;
      try {
        if (header?.startsWith("Bearer ")) {
          payload = verifyAccessToken(header.slice("Bearer ".length).trim());
        } else {
          payload = verifyMaterialToken(queryToken);
        }
      } catch {
        throw new ApiError(401, ErrorCode.UNAUTHORIZED, "Invalid or expired session token. Please sign in again.");
      }

      const userId = Number(payload.sub);
      if (!Number.isInteger(userId) || userId <= 0) {
        throw new ApiError(401, ErrorCode.UNAUTHORIZED, "Invalid session token.");
      }

      const db = getDb();
      const result = await db.query<{
        id: number;
        full_name: string;
        email: string;
        role: Role;
        is_first_login: boolean;
        is_active: boolean;
        token_version: number;
      }>(
        `SELECT id, full_name, email, role, is_first_login, is_active, token_version
         FROM users WHERE id = $1`,
        [userId],
      );

      const user = result.rows[0];
      if (!user) {
        throw new ApiError(401, ErrorCode.UNAUTHORIZED, "Session user no longer exists. Please sign in again.");
      }
      if (!user.is_active) {
        throw new ApiError(403, ErrorCode.AUTH_ACCOUNT_INACTIVE, "This account has been deactivated.");
      }
      if (typeof payload.tv !== "number" || payload.tv !== user.token_version) {
        throw new ApiError(
          401,
          ErrorCode.UNAUTHORIZED,
          "Your session expired because your password or account status changed. Please sign in again.",
        );
      }

      req.user = {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        role: user.role,
        is_first_login: user.is_first_login,
      };

      if (user.is_first_login && !options.allowFirstLogin) {
        throw new ApiError(
          403,
          ErrorCode.FORCE_PASSWORD_CHANGE,
          "You must change your temporary password before accessing any other page.",
        );
      }

      next();
    } catch (err) {
      next(err);
    }
  };
};

export const requireAuth = authenticate({ allowFirstLogin: false });
export const requireAuthAllowFirstLogin = authenticate({ allowFirstLogin: true });

export const requireRole = (...allowed: Role[]) => {
  return (req: Request, _res: Response, next: NextFunction) => {
    if (!req.user) {
      return next(new ApiError(401, ErrorCode.UNAUTHORIZED, "Please sign in first."));
    }
    if (!allowed.includes(req.user.role)) {
      return next(
        new ApiError(403, ErrorCode.FORBIDDEN, "You do not have permission to perform this action."),
      );
    }
    next();
  };
};
