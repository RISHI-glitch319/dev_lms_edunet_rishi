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
