import { z } from "zod";

export const STRICT_EMAIL_RE =
  /^[A-Za-z0-9](?:[A-Za-z0-9._%+-]*[A-Za-z0-9])?@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;

export const strictEmailSchema = (message = "Enter a valid email") =>
  z
    .string()
    .trim()
    .min(1, "Enter an email")
    .max(254, "That email is too long")
    .refine((v) => !v.includes("..") && STRICT_EMAIL_RE.test(v), message);
