import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { parse } from "csv-parse";
import { env } from "../config/env.js";
import { getDb, withTransaction } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { EligibilityGender, ProgramRow } from "../types/domain.js";
import { buildCsv } from "../utils/csv.js";
import { generateTemporaryPassword, hashPassword } from "../utils/password.js";
import { emailWorker } from "../workers/emailWorker.js";
import {
  downloadFromSupabaseStorage,
  fromSupabaseRef,
  isSupabaseRef,
  isSupabaseStorageEnabled,
  toSupabaseRef,
  uploadToSupabaseStorage,
} from "./storageService.js";

export const REQUIRED_CSV_COLUMNS = [
  "full_name",
  "email",
  "phone",
  "year",
  "branch",
  "gender",
] as const;

const BRANCH_ALIASES: Record<string, string> = {
  cs: "computer science",
  cse: "computer science",
  "computer science": "computer science",
  "computer science & engineering": "computer science",
  it: "information technology",
  "information technology": "information technology",
  ece: "electronics & communication",
  "electronics & communication": "electronics & communication",
  "electronics and communication": "electronics & communication",
  ee: "electrical engineering",
  eee: "electrical engineering",
  "electrical engineering": "electrical engineering",
  me: "mechanical",
  mech: "mechanical",
  mechanical: "mechanical",
  "mechanical engineering": "mechanical",
  mechatronics: "mechatronics",
  ds: "data science",
  "data science": "data science",
  bca: "bca",
  bsc: "b.sc",
  "b.sc": "b.sc",
  diploma: "diploma",
};

const canonicalBranch = (value: string): string => {
  const key = value.trim().toLowerCase();
  return BRANCH_ALIASES[key] ?? key;
};

const normalizeGender = (value: string): "FEMALE" | "MALE" | "OTHER" | null => {
  const g = value.trim().toUpperCase();
  if (g === "FEMALE" || g === "F") return "FEMALE";
  if (g === "MALE" || g === "M") return "MALE";
  if (g === "OTHER" || g === "NON-BINARY" || g === "NB") return "OTHER";
  return null;
};

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PHONE_RE = /^\d{10}$/;

export type ImportRowStatus = "IMPORTED" | "REJECTED" | "DUPLICATE";

export interface ImportRow {
  row: number;
  email: string;
  full_name: string;
  status: ImportRowStatus;
  errors: string[];
}

export interface ImportRowError {
  row: number;
  email: string;
  reason: string;
  fields?: string[];
}

export interface ImportResult {
  job_id: string;
  batch_id: number;
  batch_code: string;
  filename: string;
  total_rows: number;
  imported: number;
  rejected: number;
  duplicates: number;
  rows: ImportRow[];
  created_count: number;
  rejected_count: number;
  errors: ImportRowError[];
  error_csv_url: string | null;
}

const safeUnlink = (filePath: string) => {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore
  }
};

export const buildStudentImportTemplateCsv = (): string => {
  return buildCsv(
    [...REQUIRED_CSV_COLUMNS],
    [
      ["Aarav Sharma", "aarav.sharma@college.edu.in", "9876543210", 3, "Computer Science", "Male"],
      ["Diya Patel", "diya.patel@college.edu.in", "9876543211", 2, "BCA", "Female"],
    ],
  );
};

export const importService = {
  /**
   * F6 — Streamed CSV student import with per-row atomic transactions.
   * Valid rows are saved and queued for welcome email; invalid/ineligible rows
   * go into a downloadable error CSV report.
   */
  async processCsv(
    batchId: number,
    uploadedBy: number,
    file: Express.Multer.File,
  ): Promise<ImportResult> {
    const db = getDb();

    // Load batch + its inherited program rules
    const batchRes = await db.query<
      ProgramRow & { batch_id: number; batch_code: string; batch_status: string }
    >(
      `SELECT b.id AS batch_id, b.batch_code, b.status AS batch_status, p.*
       FROM batches b
       JOIN programs p ON p.id = b.program_id
       WHERE b.id = $1`,
      [batchId],
    );

    const batch = batchRes.rows[0];
    if (!batch) {
      safeUnlink(file.path);
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    }
    if (batch.batch_status !== "ACTIVE") {
      safeUnlink(file.path);
      throw new ApiError(409, ErrorCode.BATCH_CLOSED, "Cannot import students into a closed batch.");
    }

    const eligibleYears = (batch.eligibility_years as number[]).map(Number);
    const eligibleBranchesCanonical = new Set(
      (batch.eligibility_branches as string[]).map(canonicalBranch),
    );
    const eligibleGender = batch.eligibility_gender as EligibilityGender;

    const errors: ImportRowError[] = [];
    const rows: ImportRow[] = [];
    let totalRows = 0;
    let createdCount = 0;
    let rejectedOnlyCount = 0;
    let duplicateCount = 0;
    let headersValidated = false;
    const seenEmails = new Set<string>();
    const seenPhones = new Set<string>();

    const queuedEmails: Array<{
      userId: number;
      email: string;
      fullName: string;
      temporaryPassword: string;
    }> = [];

    try {
      const readStream = fs.createReadStream(file.path);
      const parser = parse({
        bom: true,
        trim: true,
        skip_empty_lines: true,
        relax_column_count: true,
        columns: (rawHeaders: string[]) => {
          const normalized = rawHeaders.map((h) => h.trim().toLowerCase());
          const missing = REQUIRED_CSV_COLUMNS.filter((col) => !normalized.includes(col));
          if (missing.length > 0) {
            throw new ApiError(
              400,
              ErrorCode.CSV_MISSING_COLUMNS,
              `Missing required CSV columns: ${missing.join(", ")}`,
              { missing, missing_columns: missing, required_columns: [...REQUIRED_CSV_COLUMNS] },
            );
          }
          headersValidated = true;
          return normalized;
        },
      });
      readStream.on("error", (err) => parser.destroy(err));
      readStream.pipe(parser);

      for await (const rawRecord of parser) {
        const record = rawRecord as Record<string, string | undefined>;
        totalRows += 1;
        // Row number includes header row = 1 (matches spreadsheet / screenshot convention)
        const rowNumber = totalRows + 1;

        const fullName = (record.full_name ?? "").trim();
        const email = (record.email ?? "").trim().toLowerCase();
        const phone = (record.phone ?? "").trim().replace(/\s+/g, "");
        const yearRaw = (record.year ?? "").trim();
        const branch = (record.branch ?? "").trim();
        const genderRaw = (record.gender ?? "").trim();

        const missingFields: string[] = [];
        if (!fullName) missingFields.push("full_name");
        if (!email) missingFields.push("email");
        if (!phone) missingFields.push("phone");
        if (!yearRaw) missingFields.push("year");
        if (!branch) missingFields.push("branch");
        if (!genderRaw) missingFields.push("gender");

        const recordRejected = (reasons: string[], fields: string[] = []) => {
          rejectedOnlyCount += 1;
          const reason = reasons.join("; ");
          errors.push({ row: rowNumber, email, reason, ...(fields.length ? { fields } : {}) });
          rows.push({ row: rowNumber, email, full_name: fullName, status: "REJECTED", errors: reasons });
        };

        const recordDuplicate = (reasons: string[], fields: string[] = []) => {
          duplicateCount += 1;
          const reason = reasons.join("; ");
          errors.push({ row: rowNumber, email, reason, ...(fields.length ? { fields } : {}) });
          rows.push({ row: rowNumber, email, full_name: fullName, status: "DUPLICATE", errors: reasons });
        };

        // 1. Field presence, format, and type checks
        const formatReasons: string[] = [];
        const formatFields: string[] = [];

        if (missingFields.length > 0) {
          formatReasons.push(`Missing ${missingFields.join(", ")}`);
          formatFields.push(...missingFields);
        } else if (fullName.length > 160) {
          formatReasons.push("Invalid full_name: keep it under 160 characters");
          formatFields.push("full_name");
        }

        if (email && (!EMAIL_RE.test(email) || email.length > 254)) {
          formatReasons.push("Invalid email format");
          formatFields.push("email");
        }

        if (phone && !PHONE_RE.test(phone)) {
          formatReasons.push("Invalid phone (must be 10 digits)");
          formatFields.push("phone");
        }

        let parsedYear: number | null = null;
        if (yearRaw) {
          const y = Number(yearRaw);
          if (!Number.isInteger(y) || y < 1 || y > 4) {
            formatReasons.push(`Invalid year: ${yearRaw}`);
            formatFields.push("year");
          } else {
            parsedYear = y;
          }
        }

        let parsedGender: "FEMALE" | "MALE" | "OTHER" | null = null;
        if (genderRaw) {
          const g = normalizeGender(genderRaw);
          if (!g) {
            formatReasons.push(`Invalid gender: ${genderRaw}`);
            formatFields.push("gender");
          } else {
            parsedGender = g;
          }
        }

        if (formatReasons.length > 0 || parsedYear === null || parsedGender === null) {
          recordRejected(formatReasons, [...new Set(formatFields)]);
          continue;
        }

        // 2. Duplicate validation (within uploaded CSV and against existing users in DB)
        const dupReasons: string[] = [];
        const dupFields: string[] = [];
        const dupEmailInFile = seenEmails.has(email);
        const dupPhoneInFile = seenPhones.has(phone);
        seenEmails.add(email);
        seenPhones.add(phone);

        if (dupEmailInFile) {
          dupReasons.push("Duplicate email in CSV file");
          dupFields.push("email");
        } else {
          const dupEmailDb = await db.query<{ id: number }>(
            `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
            [email],
          );
          if (dupEmailDb.rows[0]) {
            dupReasons.push("Duplicate email already exists");
            dupFields.push("email");
          }
        }

        if (dupPhoneInFile) {
          dupReasons.push("Duplicate phone in CSV file");
          dupFields.push("phone");
        } else {
          const dupPhoneDb = await db.query<{ id: number }>(
            `SELECT id FROM users WHERE phone = $1`,
            [phone],
          );
          if (dupPhoneDb.rows[0]) {
            dupReasons.push("Duplicate phone already exists");
            dupFields.push("phone");
          }
        }

        if (dupReasons.length > 0) {
          recordDuplicate(dupReasons, dupFields);
          continue;
        }

        // 3. Program eligibility validation
        const eligReasons: string[] = [];
        const eligFields: string[] = [];
        if (!eligibleYears.includes(parsedYear)) {
          eligReasons.push(`Not eligible: year ${parsedYear} (program needs ${eligibleYears.join(", ")})`);
          eligFields.push("year");
        }
        if (!eligibleBranchesCanonical.has(canonicalBranch(branch))) {
          eligReasons.push(`Not eligible: branch ${branch}`);
          eligFields.push("branch");
        }
        if (eligibleGender !== "ANY" && parsedGender !== eligibleGender) {
          eligReasons.push(`Not eligible: gender ${parsedGender} (program needs ${eligibleGender})`);
          eligFields.push("gender");
        }

        if (eligReasons.length > 0) {
          recordRejected(eligReasons, eligFields);
          continue;
        }

        const year = parsedYear;
        const gender = parsedGender;

        // Generate temp password outside transaction so bcrypt doesn't hold DB locks
        const tempPassword = generateTemporaryPassword();
        const passwordHash = await hashPassword(tempPassword);

        // Atomic per-row transaction so valid rows succeed even when other rows fail
        try {
          const inserted = await withTransaction(async (client) => {
            const dupEmail = await client.query<{ id: number }>(
              `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
              [email],
            );
            if (dupEmail.rows[0]) {
              throw new ApiError(409, ErrorCode.USER_EMAIL_EXISTS, "Duplicate email");
            }

            const dupPhone = await client.query<{ id: number }>(
              `SELECT id FROM users WHERE phone = $1`,
              [phone],
            );
            if (dupPhone.rows[0]) {
              throw new ApiError(409, ErrorCode.USER_PHONE_EXISTS, "Duplicate phone");
            }

            const userRes = await client.query<{ id: number }>(
              `INSERT INTO users (
                 full_name, email, phone, password_hash, role,
                 year, branch, gender, is_first_login, is_active, email_status
               ) VALUES ($1,$2,$3,$4,'STUDENT',$5,$6,$7,TRUE,TRUE,'PENDING')
               RETURNING id`,
              [fullName, email, phone, passwordHash, year, branch, gender],
            );
            const userId = userRes.rows[0].id;

            await client.query(
              `INSERT INTO batch_enrollments (batch_id, student_id)
               VALUES ($1, $2)`,
              [batchId, userId],
            );

            return userId;
          });

          createdCount += 1;
          rows.push({ row: rowNumber, email, full_name: fullName, status: "IMPORTED", errors: [] });
          queuedEmails.push({
            userId: inserted,
            email,
            fullName,
            temporaryPassword: tempPassword,
          });
        } catch (rowErr) {
          if (rowErr instanceof ApiError) {
            if (rowErr.status === 409) {
              const dupField = rowErr.errorCode === ErrorCode.USER_PHONE_EXISTS ? "phone" : "email";
              recordDuplicate([rowErr.message], [dupField]);
            } else {
              recordRejected([rowErr.message]);
            }
          } else {
            const pgErr = rowErr as { code?: string; constraint?: string };
            if (pgErr.code === "23505") {
              const isPhone = pgErr.constraint?.includes("phone");
              recordDuplicate(
                [isPhone ? "Duplicate phone" : "Duplicate email"],
                [isPhone ? "phone" : "email"],
              );
            } else {
              recordRejected(["Failed to save row"]);
            }
          }
        }
      }

      if (!headersValidated || totalRows === 0) {
        throw new ApiError(
          400,
          ErrorCode.CSV_EMPTY,
          totalRows === 0 && headersValidated
            ? "CSV file has no student rows."
            : "CSV file is empty.",
        );
      }
    } catch (err) {
      if (err instanceof ApiError) throw err;
      const csvErr = err as { code?: string; message?: string };
      if (typeof csvErr?.code === "string" && csvErr.code.startsWith("CSV_")) {
        throw new ApiError(400, ErrorCode.VALIDATION_ERROR, `Malformed CSV file: ${csvErr.message ?? "invalid syntax."}`);
      }
      throw err;
    } finally {
      safeUnlink(file.path);
    }

    const jobId = crypto.randomUUID();
    let errorCsvFilename: string | null = null;
    if (errors.length > 0) {
      const rawName = `import-errors-${batch.batch_code}-${jobId}.csv`;
      const csvContent = buildCsv(
        ["Row", "Email", "Reason"],
        errors.map((e) => [e.row, e.email, e.reason]),
      );
      if (isSupabaseStorageEnabled()) {
        const key = await uploadToSupabaseStorage(
          `import-errors/${rawName}`,
          Buffer.from(csvContent, "utf8"),
          "text/csv; charset=utf-8",
        );
        errorCsvFilename = toSupabaseRef(key);
      } else {
        fs.mkdirSync(env.IMPORT_ERRORS_DIR, { recursive: true });
        errorCsvFilename = rawName;
        fs.writeFileSync(path.join(env.IMPORT_ERRORS_DIR, errorCsvFilename), csvContent, "utf8");
      }
    }

    await db.query(
      `INSERT INTO import_jobs (
         id, batch_id, uploaded_by, original_filename,
         total_rows, created_count, enrolled_existing_count, rejected_count,
         error_csv_filename, errors_json
       ) VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9::jsonb)`,
      [
        jobId,
        batchId,
        uploadedBy,
        file.originalname,
        totalRows,
        createdCount,
        errors.length,
        errorCsvFilename,
        JSON.stringify(errors),
      ],
    );

    // Dispatch account emails asynchronously after saving rows
    for (const item of queuedEmails) {
      emailWorker.enqueueTempPassword({
        userId: item.userId,
        email: item.email,
        fullName: item.fullName,
        temporaryPassword: item.temporaryPassword,
        isResend: false,
        batchCode: batch.batch_code,
      });
    }

    return {
      job_id: jobId,
      batch_id: batchId,
      batch_code: batch.batch_code,
      filename: file.originalname,
      total_rows: totalRows,
      imported: createdCount,
      rejected: rejectedOnlyCount,
      duplicates: duplicateCount,
      rows,
      created_count: createdCount,
      rejected_count: errors.length,
      errors,
      error_csv_url: errorCsvFilename
        ? `/api/batches/${batchId}/import-errors/${jobId}.csv`
        : null,
    };
  },

  async getLatestJob(batchId: number): Promise<ImportResult | null> {
    const res = await getDb().query<{
      id: string;
      batch_id: number;
      batch_code: string;
      original_filename: string;
      total_rows: number;
      created_count: number;
      rejected_count: number;
      error_csv_filename: string | null;
      errors_json: ImportRowError[];
    }>(
      `SELECT j.id, j.batch_id, b.batch_code, j.original_filename,
              j.total_rows, j.created_count, j.rejected_count,
              j.error_csv_filename, j.errors_json
       FROM import_jobs j
       JOIN batches b ON b.id = j.batch_id
       WHERE j.batch_id = $1
       ORDER BY j.created_at DESC
       LIMIT 1`,
      [batchId],
    );
    const job = res.rows[0];
    if (!job) return null;
    const errs = job.errors_json ?? [];
    const dupCount = errs.filter((e) => e.reason.toLowerCase().includes("duplicate")).length;
    return {
      job_id: job.id,
      batch_id: job.batch_id,
      batch_code: job.batch_code,
      filename: job.original_filename,
      total_rows: job.total_rows,
      imported: job.created_count,
      rejected: Math.max(0, job.rejected_count - dupCount),
      duplicates: dupCount,
      rows: errs.map((e) => ({
        row: e.row,
        email: e.email,
        full_name: "",
        status: e.reason.toLowerCase().includes("duplicate") ? "DUPLICATE" : "REJECTED",
        errors: [e.reason],
      })),
      created_count: job.created_count,
      rejected_count: job.rejected_count,
      errors: errs,
      error_csv_url: job.error_csv_filename
        ? `/api/batches/${job.batch_id}/import-errors/${job.id}.csv`
        : null,
    };
  },

  async getErrorCsvFile(
    batchId: number,
    jobId: string,
  ): Promise<{ filePath?: string; buffer?: Buffer; downloadName: string }> {
    const res = await getDb().query<{
      batch_code: string;
      error_csv_filename: string | null;
      errors_json: ImportRowError[];
    }>(
      `SELECT b.batch_code, j.error_csv_filename, j.errors_json
       FROM import_jobs j
       JOIN batches b ON b.id = j.batch_id
       WHERE j.id = $1 AND j.batch_id = $2`,
      [jobId, batchId],
    );
    const job = res.rows[0];
    if (!job || !job.error_csv_filename) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Error CSV report not found.");
    }

    const downloadName = `import-errors-${job.batch_code}.csv`;
    if (isSupabaseRef(job.error_csv_filename)) {
      const buffer = await downloadFromSupabaseStorage(fromSupabaseRef(job.error_csv_filename));
      if (!buffer) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Error CSV file is no longer available.");
      }
      return { buffer, downloadName };
    }

    const filePath = path.join(env.IMPORT_ERRORS_DIR, path.basename(job.error_csv_filename));
    if (!fs.existsSync(filePath)) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Error CSV file is no longer available.");
    }
    return {
      filePath,
      downloadName,
    };
  },
};
