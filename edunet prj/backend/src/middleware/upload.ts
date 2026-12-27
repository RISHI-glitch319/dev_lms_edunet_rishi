import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import multer from "multer";
import { env } from "../config/env.js";
import { ApiError, ErrorCode } from "../types/api.js";

const ensureDir = (dir: string) => {
  fs.mkdirSync(dir, { recursive: true });
};

/** Upload config for course module PDFs (PDF only, max 20 MB by default). */
export const modulePdfUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureDir(env.MODULES_DIR);
      cb(null, env.MODULES_DIR);
    },
    filename: (_req, _file, cb) => {
      cb(null, `${Date.now()}-${crypto.randomUUID()}.pdf`);
    },
  }),
  limits: {
    fileSize: Math.round(env.MAX_MODULE_PDF_MB * 1024 * 1024),
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const mimeOk = file.mimetype === "application/pdf";
    if (ext !== ".pdf" || !mimeOk) {
      return cb(new ApiError(400, ErrorCode.INVALID_FILE_TYPE, "Only PDF files are allowed for module uploads."));
    }
    cb(null, true);
  },
});

/** Verifies the uploaded file genuinely starts with `%PDF-` magic bytes. */
export const verifyPdfMagicBytes = (filePath: string): boolean => {
  let fd: number | null = null;
  try {
    fd = fs.openSync(filePath, "r");
    const header = Buffer.alloc(5);
    const bytesRead = fs.readSync(fd, header, 0, 5, 0);
    return bytesRead === 5 && header.toString("ascii") === "%PDF-";
  } catch {
    return false;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
};

/** Upload config for student CSV import (CSV only, max 5 MB per screenshot). */
export const studentCsvUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureDir(env.IMPORT_ERRORS_DIR);
      const tmpDir = path.join(env.STORAGE_ROOT, "tmp");
      ensureDir(tmpDir);
      cb(null, tmpDir);
    },
    filename: (_req, _file, cb) => {
      cb(null, `import-${Date.now()}-${crypto.randomUUID()}.csv`);
    },
  }),
  limits: {
    fileSize: Math.round(env.MAX_IMPORT_CSV_MB * 1024 * 1024),
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const allowedMimes = new Set([
      "text/csv",
      "application/csv",
      "application/vnd.ms-excel",
      "text/plain",
      "application/octet-stream",
    ]);
    if (ext !== ".csv" || (file.mimetype && !allowedMimes.has(file.mimetype))) {
      return cb(
        new ApiError(400, ErrorCode.INVALID_FILE_TYPE, "Only CSV files are allowed (up to 5 MB)."),
      );
    }
    cb(null, true);
  },
});

const ALLOWED_PROJECT_EXTENSIONS = new Set([".pdf", ".ppt", ".ipynb", ".py", ".zip"]);
const BLOCKED_PROJECT_MIMES = new Set([
  "text/html",
  "application/javascript",
  "text/javascript",
  "application/x-msdownload",
  "application/x-sh",
  "application/x-executable",
]);

/** Upload config for capstone project submissions (.pdf, .ppt, .ipynb, .py, .zip, max 20 MB). */
export const projectSubmissionUpload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureDir(env.PROJECTS_DIR);
      cb(null, env.PROJECTS_DIR);
    },
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase();
      cb(null, `proj-${Date.now()}-${crypto.randomUUID()}${ext}`);
    },
  }),
  limits: {
    fileSize: Math.round(env.MAX_PROJECT_UPLOAD_MB * 1024 * 1024),
  },
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_PROJECT_EXTENSIONS.has(ext) || BLOCKED_PROJECT_MIMES.has(file.mimetype?.toLowerCase())) {
      return cb(
        new ApiError(
          400,
          ErrorCode.INVALID_FILE_TYPE,
          "Unsupported file format. Allowed formats: .pdf, .ppt, .ipynb, .py, .zip.",
          { allowed_extensions: Array.from(ALLOWED_PROJECT_EXTENSIONS) },
        ),
      );
    }
    cb(null, true);
  },
});
