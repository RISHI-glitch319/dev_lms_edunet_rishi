import crypto from "node:crypto";
import bcrypt from "bcryptjs";
import { z } from "zod";

const BCRYPT_ROUNDS = 10;

/**
 * Matches frontend `src/lib/passwordPolicy.ts` exactly:
 * At least 8 characters, with uppercase, lowercase, and a number.
 */
export const newPasswordSchema = z
  .string()
  .min(8, "At least 8 characters")
  .regex(/[A-Z]/, "Include an uppercase letter")
  .regex(/[a-z]/, "Include a lowercase letter")
  .regex(/[0-9]/, "Include a number");

export const hashPassword = (plain: string): Promise<string> => {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
};

export const verifyPassword = (plain: string, hash: string): Promise<boolean> => {
  return bcrypt.compare(plain, hash);
};

/**
 * Generates a cryptographically strong temporary password that satisfies the policy.
 * Never store or log the returned value.
 */
export const generateTemporaryPassword = (length = 12): string => {
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const lower = "abcdefghijkmnopqrstuvwxyz";
  const digits = "23456789";
  const special = "@#$%&*";
  const all = upper + lower + digits + special;

  const chars = [
    upper[crypto.randomInt(upper.length)],
    lower[crypto.randomInt(lower.length)],
    digits[crypto.randomInt(digits.length)],
    special[crypto.randomInt(special.length)],
  ];

  while (chars.length < length) {
    chars.push(all[crypto.randomInt(all.length)]);
  }

  // Fisher-Yates shuffle with CSPRNG
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join("");
};
