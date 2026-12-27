import crypto from "node:crypto";
import jwt, { type SignOptions } from "jsonwebtoken";
import { env } from "../config/env.js";
import type { AuthUser, JwtPayload } from "../types/domain.js";

export const signAccessToken = (
  user: Pick<AuthUser, "id" | "role" | "email"> & { token_version: number },
): string => {
  const payload: JwtPayload = {
    sub: String(user.id),
    role: user.role,
    email: user.email,
    tv: user.token_version,
  };
  return jwt.sign(payload, env.JWT_SECRET, {
    expiresIn: env.JWT_EXPIRES_IN as SignOptions["expiresIn"],
  });
};

export const verifyAccessToken = (token: string): JwtPayload => {
  const payload = jwt.verify(token, env.JWT_SECRET) as JwtPayload & { scope?: string };
  if (payload.scope === "material") {
    throw new Error("Material token cannot be used as a session token.");
  }
  return payload;
};

export const signMaterialToken = (
  user: Pick<AuthUser, "id" | "role" | "email"> & { token_version: number },
): string => {
  return jwt.sign(
    {
      sub: String(user.id),
      role: user.role,
      email: user.email,
      tv: user.token_version,
      scope: "material",
    },
    env.JWT_SECRET,
    { expiresIn: "2h" },
  );
};

export const verifyMaterialToken = (token: string): JwtPayload => {
  const payload = jwt.verify(token, env.JWT_SECRET) as JwtPayload & { scope?: string };
  if (payload.scope !== "material") {
    throw new Error("Invalid material token scope.");
  }
  return payload;
};

/** Generates a 256-bit random token and returns both raw (emailed once) and SHA-256 hash (stored in DB). */
export const generateResetToken = (): { rawToken: string; tokenHash: string } => {
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  return { rawToken, tokenHash };
};

export const hashToken = (rawToken: string): string => {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
};
