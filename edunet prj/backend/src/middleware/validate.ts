import { z } from "zod";
import { ApiError, ErrorCode } from "../types/api.js";

export const parseIdParam = (raw: string | string[] | undefined, label = "ID"): number => {
  const value = Array.isArray(raw) ? raw[0] : raw;
  const num = Number(value);
  if (!value || !Number.isInteger(num) || num <= 0) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, `Invalid ${label}.`);
  }
  return num;
};

export const parseOptionalIdQuery = (raw: unknown, label = "ID"): number | undefined => {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, `Invalid ${label}.`);
  }
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  return parseIdParam(trimmed, label);
};

export const STRICT_EMAIL_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

export const strictEmailSchema = (message = "Enter a valid email") =>
  z
    .string()
    .trim()
    .min(1, message)
    .max(254, "That email is too long")
    .refine(
      (v) => !v.includes("..") && STRICT_EMAIL_RE.test(v),
      message,
    );

export const phone10Schema = z
  .string()
  .trim()
  .regex(/^\d{10}$/, "Phone must be a 10-digit number");

export const isoDateSchema = z
  .string()
  .trim()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format")
  .refine((value) => {
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }, "Invalid calendar date");

const MCQ_OPTION_KEYS = [
  ["option_a", "A"],
  ["option_b", "B"],
  ["option_c", "C"],
  ["option_d", "D"],
] as const;

export type McqOptionField = (typeof MCQ_OPTION_KEYS)[number][0];

export function findDuplicateMcqOptions(
  values: Partial<Record<McqOptionField, string>>,
): Array<{ key: McqOptionField; label: string; duplicateOf: string }> {
  const seen = new Map<string, string>();
  const duplicates: Array<{ key: McqOptionField; label: string; duplicateOf: string }> = [];
  for (const [key, label] of MCQ_OPTION_KEYS) {
    const raw = values[key];
    if (typeof raw !== "string") continue;
    const normalized = raw.trim().toLowerCase();
    if (!normalized) continue;
    const first = seen.get(normalized);
    if (first) {
      duplicates.push({ key, label, duplicateOf: first });
    } else {
      seen.set(normalized, label);
    }
  }
  return duplicates;
}

export function addDuplicateOptionIssues(
  values: Partial<Record<McqOptionField, string>>,
  ctx: z.RefinementCtx,
): void {
  for (const dup of findDuplicateMcqOptions(values)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [dup.key],
      message: `Duplicate of Option ${dup.duplicateOf}. All options must be different.`,
    });
  }
}
