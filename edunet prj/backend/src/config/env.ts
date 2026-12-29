import "dotenv/config";
import path from "node:path";
import { z } from "zod";

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(4000),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  CORS_ORIGIN: z.string().default("http://localhost:5173"),
  APP_BASE_URL: z.string().url().default("http://localhost:5173"),

  DATABASE_URL: z.string().url().default(
    "postgresql://edunet:edunet@localhost:5432/edunet_lms"
  ),

  JWT_SECRET: z.string().min(16, "JWT_SECRET must be at least 16 characters").default("dev-only-change-me-jwt-secret-key"),
  JWT_EXPIRES_IN: z.string().default("8h"),
  PASSWORD_RESET_TTL_MINUTES: z.coerce.number().int().positive().default(60),
  MAX_FAILED_LOGIN_ATTEMPTS: z.coerce.number().int().min(1).max(20).default(5),

  STORAGE_DIR: z.string().default("./storage"),
  SUPABASE_URL: z.string().url().optional().or(z.literal("")).default(""),
  SUPABASE_SERVICE_ROLE_KEY: z.string().optional().default(""),
  SUPABASE_STORAGE_BUCKET: z.string().trim().min(1).default("lms-storage"),
  MAX_MODULE_PDF_MB: z.coerce.number().positive().default(20),
  MAX_PROJECT_UPLOAD_MB: z.coerce.number().positive().default(20),
  MAX_IMPORT_CSV_MB: z.coerce.number().positive().default(5),

  EMAIL_TRANSPORT: z.enum(["smtp", "brevo", "resend", "mock"]).default("mock"),
  EMAIL_FROM: z.string().default("Edunet LMS <noreply@edunetfoundation.org>"),
  BREVO_API_KEY: z.string().optional().default(""),
  RESEND_API_KEY: z.string().optional().default(""),
  SMTP_HOST: z.string().optional().default(""),
  SMTP_PORT: z.coerce.number().int().positive().default(587),
  SMTP_SECURE: z
    .string()
    .optional()
    .transform((v) => v === "true"),
  SMTP_USER: z.string().optional().default(""),
  SMTP_PASS: z.string().optional().default(""),
  SIMULATE_EMAIL_FAIL_DOMAINS: z.string().optional().default(""),
}).superRefine((data, ctx) => {
  if (
  data.NODE_ENV === "production" &&
  /localhost|127\.0\.0\.1/.test(new URL(data.DATABASE_URL).hostname)
) {
  ctx.addIssue({
    code: z.ZodIssueCode.custom,
    path: ["DATABASE_URL"],
    message: "Production DATABASE_URL must point to a remote database.",
  });
}
  if (
    data.NODE_ENV === "production" &&
    (data.JWT_SECRET === "dev-only-change-me-jwt-secret-key" || data.JWT_SECRET.length < 32)
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ["JWT_SECRET"],
      message: "JWT_SECRET must be set to a random value of at least 32 characters in production.",
    });
  }
});

const parsed = envSchema.safeParse(process.env);
if (!parsed.success) {
  console.error("Invalid environment configuration:", parsed.error.flatten().fieldErrors);
  process.exit(1);
}

export const env = {
  ...parsed.data,
  STORAGE_ROOT: path.resolve(parsed.data.STORAGE_DIR),
  MODULES_DIR: path.resolve(parsed.data.STORAGE_DIR, "modules"),
  PROJECTS_DIR: path.resolve(parsed.data.STORAGE_DIR, "projects"),
  CERTIFICATES_DIR: path.resolve(parsed.data.STORAGE_DIR, "certificates"),
  IMPORT_ERRORS_DIR: path.resolve(parsed.data.STORAGE_DIR, "import-errors"),
  CORS_ORIGINS: parsed.data.CORS_ORIGIN.split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean),
  SIMULATE_FAIL_DOMAINS: parsed.data.SIMULATE_EMAIL_FAIL_DOMAINS.split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
};
