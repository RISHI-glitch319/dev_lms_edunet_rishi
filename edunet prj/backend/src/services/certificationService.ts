import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import PDFDocument from "pdfkit";
import QRCode from "qrcode";
import { env } from "../config/env.js";
import { getDb, withTransaction, type Queryable } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import {
  deleteFromSupabaseStorage,
  downloadFromSupabaseStorage,
  existsInSupabaseStorage,
  fromSupabaseRef,
  isSupabaseRef,
  isSupabaseStorageEnabled,
  toSupabaseRef,
  uploadToSupabaseStorage,
} from "./storageService.js";

export type CertificateLifecycleStatus = "NOT_ELIGIBLE" | "ELIGIBLE" | "ISSUED" | "REVOKED";

export interface StudentGateEvaluation {
  student_id: number;
  full_name: string;
  email: string;
  attendance_pct: number;
  required_attendance_pct: number;
  best_score_pct: number | null;
  required_pass_pct: number;
  completed_modules: number;
  total_modules: number;
  project_status: string | null;
  project_required: boolean;
  is_eligible: boolean;
  eligibility_status: "ELIGIBLE" | "NOT_ELIGIBLE";
  certificate_status?: CertificateLifecycleStatus;
  rejection_reasons: string[];
  certificate_uid?: string | null;
  issued_at?: string | null;
  pdf_url?: string | null;
  storage_path?: string | null;
  pdf_sha256?: string | null;
  signature?: string | null;
}

export interface StructuredIneligibilityReason {
  code: string;
  message: string;
  required?: number | null;
  actual?: number | null;
}

export function toStructuredIneligibilityReason(raw: string): StructuredIneligibilityReason {
  const msg = String(raw ?? "").trim();
  const attMatch = /^Attendance\s+([\d.]+)%,\s*needed\s+([\d.]+)%$/i.exec(msg);
  if (attMatch) {
    return {
      code: "ATTENDANCE_BELOW_MIN",
      message: msg,
      required: Number(attMatch[2]),
      actual: Number(attMatch[1]),
    };
  }
  const noAttMatch = /^(?:No attendance sessions recorded|Attendance not recorded for student),\s*needed\s+([\d.]+)%$/i.exec(msg);
  if (noAttMatch) {
    return {
      code: "ATTENDANCE_BELOW_MIN",
      message: msg,
      required: Number(noAttMatch[1]),
      actual: null,
    };
  }
  const scoreMatch = /^Score\s+([\d.]+)%,\s*needed\s+([\d.]+)%$/i.exec(msg);
  if (scoreMatch) {
    return {
      code: "ASSESSMENT_BELOW_MIN",
      message: msg,
      required: Number(scoreMatch[2]),
      actual: Number(scoreMatch[1]),
    };
  }
  const noTestMatch = /^(?:Test not attempted|Test attempt incomplete\/ungraded),\s*needed\s+([\d.]+)%$/i.exec(msg);
  if (noTestMatch) {
    return {
      code: "ASSESSMENT_BELOW_MIN",
      message: msg,
      required: Number(noTestMatch[1]),
      actual: null,
    };
  }
  const modMatch = /^Modules\s+(\d+)\s+of\s+(\d+)$/i.exec(msg);
  if (modMatch) {
    const completed = Number(modMatch[1]);
    const total = Number(modMatch[2]);
    return {
      code: "COURSE_INCOMPLETE",
      message: msg,
      required: 100,
      actual: total > 0 ? Math.round((completed / total) * 1000) / 10 : null,
    };
  }
  if (/^Project/i.test(msg)) {
    return {
      code: "PROJECT_NOT_APPROVED",
      message: msg,
    };
  }
  return {
    code: "ELIGIBILITY_FAILED",
    message: msg,
  };
}

export interface BatchCloseEvaluation {
  batch_id: number;
  batch_code: string;
  status: string;
  cert_generation_status?: string;
  rules: {
    min_attendance_pct: number;
    pass_pct: number;
    project_required: boolean;
  };
  total_students: number;
  eligible_count: number;
  ineligible_count: number;
  students: StudentGateEvaluation[];
  batch?: {
    id: number;
    status: "CLOSED";
    closedAt: string;
  };
  eligibility?: {
    status: "PENDING" | "COMPLETED";
  };
}

export interface StudentCertificateStatusDto {
  batch_id: number;
  batch_code: string;
  program_name: string;
  batch_status: string;
  status: "ELIGIBLE" | "NOT_ELIGIBLE" | "PENDING";
  certificate_status?: CertificateLifecycleStatus | "PENDING";
  is_eligible: boolean | null;
  certificate_uid: string | null;
  issued_at: string | null;
  pdf_url: string | null;
  pdf_sha256?: string | null;
  rejection_reasons: string[];
}

const toIsoNullable = (val: string | Date | null | undefined): string | null => {
  if (!val) return null;
  const d = val instanceof Date ? val : new Date(val);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

const parseRejectionReasons = (raw: unknown): string[] => {
  if (Array.isArray(raw)) return raw.map((x) => String(x));
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.map((x) => String(x)) : [];
    } catch {
      return [];
    }
  }
  return [];
};

async function computeEvaluation(db: Queryable, batchId: number): Promise<BatchCloseEvaluation> {
  const batchRes = await db.query<{
    id: number;
    batch_code: string;
    status: string;
    cert_generation_status: string;
    course_id: number;
    min_attendance_pct: number | string;
    pass_pct: number | string;
    project_required: boolean;
  }>(
    `SELECT b.id, b.batch_code, b.status, b.cert_generation_status, b.course_id,
            p.min_attendance_pct, p.pass_pct, p.project_required
     FROM batches b
     JOIN programs p ON p.id = b.program_id
     WHERE b.id = $1`,
    [batchId],
  );
  const batch = batchRes.rows[0];
  if (!batch) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");

  const minAtt = Number(batch.min_attendance_pct);
  const passPct = Number(batch.pass_pct);
  if (!Number.isFinite(minAtt) || minAtt < 0 || minAtt > 100 || !Number.isFinite(passPct) || passPct < 0 || passPct > 100) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid program certificate eligibility thresholds.");
  }

  const [enrollmentsRes, sessionsRes, modulesRes, schedulesRes, batchTestsRes] = await Promise.all([
    db.query<{ student_id: number; full_name: string; email: string }>(
      `SELECT be.student_id, u.full_name, u.email
       FROM batch_enrollments be
       JOIN users u ON u.id = be.student_id
       WHERE be.batch_id = $1 AND be.removed_at IS NULL
       ORDER BY u.full_name ASC, u.id ASC`,
      [batchId],
    ),
    db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM attendance_sessions WHERE batch_id = $1`,
      [batchId],
    ),
    db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM course_modules WHERE course_id = $1`,
      [batch.course_id],
    ),
    db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM test_schedules WHERE batch_id = $1`,
      [batchId],
    ),
    db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count
       FROM tests
       WHERE batch_id = $1 AND (is_published = TRUE OR opened_at IS NOT NULL)`,
      [batchId],
    ),
  ]);

  const totalSessions = Number(sessionsRes.rows[0]?.count ?? 0);
  const totalModules = Number(modulesRes.rows[0]?.count ?? 0);
  const hasTests =
    Number(schedulesRes.rows[0]?.count ?? 0) > 0 || Number(batchTestsRes.rows[0]?.count ?? 0) > 0;

  const [attCountsRes, modProgressRes, attemptsRes, projectsRes] = await Promise.all([
    db.query<{ student_id: number; present_count: number; total_recorded: number }>(
      `SELECT ar.student_id,
              COUNT(*) FILTER (WHERE ar.present = TRUE)::int AS present_count,
              COUNT(*)::int AS total_recorded
       FROM attendance_records ar
       JOIN attendance_sessions s ON s.id = ar.session_id
       WHERE s.batch_id = $1
       GROUP BY ar.student_id`,
      [batchId],
    ),
    db.query<{ student_id: number; completed_count: number }>(
      `SELECT mp.student_id, COUNT(DISTINCT mp.module_id)::int AS completed_count
       FROM module_progress mp
       JOIN course_modules cm ON cm.id = mp.module_id
       WHERE mp.batch_id = $1 AND cm.course_id = $2
       GROUP BY mp.student_id`,
      [batchId, batch.course_id],
    ),
    db.query<{
      student_id: number;
      best_score: number | null;
      any_passed: boolean;
      has_incomplete: boolean;
    }>(
      `SELECT student_id,
              MAX(score_pct) FILTER (WHERE status <> 'IN_PROGRESS' AND score_pct IS NOT NULL)::float AS best_score,
              BOOL_OR(COALESCE(passed, FALSE)) FILTER (WHERE status <> 'IN_PROGRESS') AS any_passed,
              BOOL_OR(status = 'IN_PROGRESS' OR score_pct IS NULL) AS has_incomplete
       FROM test_attempts
       WHERE batch_id = $1
       GROUP BY student_id`,
      [batchId],
    ),
    db.query<{ student_id: number; status: string | null }>(
      `SELECT student_id, status
       FROM (
         SELECT ptm.student_id, ps.status
         FROM project_team_members ptm
         LEFT JOIN project_submissions ps ON ps.team_id = ptm.team_id AND COALESCE(ps.is_latest, TRUE) = TRUE
         WHERE ptm.batch_id = $1
         UNION ALL
         SELECT pt.leader_id AS student_id, ps.status
         FROM project_teams pt
         LEFT JOIN project_submissions ps ON ps.team_id = pt.id AND COALESCE(ps.is_latest, TRUE) = TRUE
         WHERE pt.batch_id = $1
         UNION ALL
         SELECT psr.student_id, ps.status
         FROM project_solo_registrations psr
         LEFT JOIN project_submissions ps ON ps.solo_registration_id = psr.id AND COALESCE(ps.is_latest, TRUE) = TRUE
         WHERE psr.batch_id = $1
       ) proj_rows
       ORDER BY CASE WHEN status = 'APPROVED' THEN 0 WHEN status IS NOT NULL THEN 1 ELSE 2 END`,
      [batchId],
    ),
  ]);

  const attMap = new Map(
    attCountsRes.rows.map((r) => [
      r.student_id,
      { present: Number(r.present_count), recorded: Number(r.total_recorded) },
    ]),
  );
  const modMap = new Map(modProgressRes.rows.map((r) => [r.student_id, Number(r.completed_count)]));
  const testMap = new Map(attemptsRes.rows.map((r) => [r.student_id, r]));
  const projMap = new Map<number, string | null>();
  for (const row of projectsRes.rows) {
    if (!projMap.has(row.student_id)) {
      projMap.set(row.student_id, row.status);
    }
  }

  const students: StudentGateEvaluation[] = enrollmentsRes.rows.map((s) => {
    const reasons: string[] = [];
    const att = attMap.get(s.student_id);
    const present = att?.present ?? 0;
    const recorded = att?.recorded ?? 0;
    const attendancePct =
      totalSessions === 0 ? 0 : Math.round((present / totalSessions) * 1000) / 10;

    if (totalSessions === 0 && minAtt > 0) {
      reasons.push(`No attendance sessions recorded, needed ${minAtt}%`);
    } else if (recorded === 0 && minAtt > 0) {
      reasons.push(`Attendance not recorded for student, needed ${minAtt}%`);
    } else if (attendancePct < minAtt) {
      reasons.push(`Attendance ${attendancePct}%, needed ${minAtt}%`);
    }

    const attempt = testMap.get(s.student_id);
    const bestScore = attempt?.best_score !== undefined && attempt?.best_score !== null
      ? Number(attempt.best_score)
      : null;
    if (hasTests) {
      if (bestScore === null) {
        reasons.push(
          attempt?.has_incomplete
            ? `Test attempt incomplete/ungraded, needed ${passPct}%`
            : `Test not attempted, needed ${passPct}%`,
        );
      } else if (bestScore < passPct) {
        reasons.push(`Score ${bestScore}%, needed ${passPct}%`);
      }
    }

    const completedModules = modMap.get(s.student_id) ?? 0;
    if (totalModules > 0 && completedModules < totalModules) {
      reasons.push(`Modules ${completedModules} of ${totalModules}`);
    }

    const projStatus = projMap.get(s.student_id) ?? null;
    if (batch.project_required && projStatus !== "APPROVED") {
      reasons.push(
        projStatus
          ? `Project status is ${projStatus}, Approved required`
          : "Project not submitted/approved",
      );
    }

    const isEligible = reasons.length === 0;
    return {
      student_id: s.student_id,
      full_name: s.full_name,
      email: s.email,
      attendance_pct: attendancePct,
      required_attendance_pct: minAtt,
      best_score_pct: bestScore,
      required_pass_pct: passPct,
      completed_modules: completedModules,
      total_modules: totalModules,
      project_status: projStatus,
      project_required: Boolean(batch.project_required),
      is_eligible: isEligible,
      eligibility_status: isEligible ? "ELIGIBLE" : "NOT_ELIGIBLE",
      rejection_reasons: reasons,
    };
  });

  const eligibleCount = students.filter((s) => s.is_eligible).length;
  return {
    batch_id: batch.id,
    batch_code: batch.batch_code,
    status: batch.status,
    cert_generation_status: batch.cert_generation_status,
    rules: {
      min_attendance_pct: minAtt,
      pass_pct: passPct,
      project_required: Boolean(batch.project_required),
    },
    total_students: students.length,
    eligible_count: eligibleCount,
    ineligible_count: students.length - eligibleCount,
    students,
  };
}

/** 128-bit CSPRNG Base62/hex certificate identifier (unguessable). */
function generateCertificateUid(): string {
  return `EDU-${crypto.randomBytes(16).toString("hex").toUpperCase()}`;
}

function computeCertificateSignature(params: {
  certificate_uid: string;
  student_id: number;
  program_id: number;
  batch_id: number;
  issued_at: string;
  pdf_sha256: string;
}): string {
  const payload = [
    params.certificate_uid,
    params.student_id,
    params.program_id,
    params.batch_id,
    params.issued_at,
    params.pdf_sha256,
  ].join("|");
  return crypto.createHmac("sha256", env.JWT_SECRET).update(payload).digest("hex");
}

function safeUnlink(filePath: string | null | undefined): void {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup failures
  }
}

function resolveStoredCertificatePath(storagePath: string): string {
  const certDir = path.resolve(env.CERTIFICATES_DIR);
  const fileName = path.basename(storagePath);
  const resolved = path.resolve(certDir, fileName);
  if (!resolved.startsWith(`${certDir}${path.sep}`)) {
    throw new ApiError(403, ErrorCode.FORBIDDEN, "Invalid certificate storage path.");
  }
  return resolved;
}

export interface CertificateTemplateData {
  certificate_uid: string;
  student_name: string;
  program_name: string;
  sponsor: string;
  institution_name: string;
  batch_code?: string;
  batch_start_date?: string;
  batch_end_date?: string;
  issued_at: Date;
  template_id: string | null;
}

function validateCertificateTemplateData(data: CertificateTemplateData): void {
  const missing: string[] = [];
  if (!data.certificate_uid?.trim()) missing.push("certificate_uid");
  if (!data.student_name?.trim()) missing.push("student_name");
  if (!data.program_name?.trim()) missing.push("program_name");
  if (!data.institution_name?.trim()) missing.push("institution_name");
  if (!(data.issued_at instanceof Date) || Number.isNaN(data.issued_at.getTime())) missing.push("issued_at");
  if (missing.length > 0) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, `Missing required certificate template field(s): ${missing.join(", ")}.`, {
      missing,
    });
  }
}

function buildCertificateVerificationUrl(certificateUid: string): string {
  const uid = certificateUid.trim();
  if (!uid) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "certificate_uid is required to generate verification QR.");
  }
  const base = env.APP_BASE_URL.replace(/\/+$/, "");
  return `${base}/verify/${encodeURIComponent(uid)}`;
}

async function buildCertificatePdfBuffer(data: CertificateTemplateData): Promise<Buffer> {
  validateCertificateTemplateData(data);

  const { verifyUrl, qrBuffer } = await certificationService.generateCertificateQrCode(data.certificate_uid);
  const templateId = data.template_id?.trim() || "cert-standard";
  const accentColor = templateId === "cert-merit" ? "#0F766E" : templateId === "cert-cobranded" ? "#1D4ED8" : "#2B547E";
  const batchPeriod =
    data.batch_start_date && data.batch_end_date ? ` (${data.batch_start_date} to ${data.batch_end_date})` : "";

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", layout: "landscape", margin: 50 });
    const chunks: Buffer[] = [];
    doc.on("data", (c: Buffer) => chunks.push(c));
    doc.on("end", () => resolve(Buffer.concat(chunks)));
    doc.on("error", reject);

    doc.rect(24, 24, doc.page.width - 48, doc.page.height - 48).lineWidth(3).stroke("#1E3A5F");
    doc.rect(32, 32, doc.page.width - 64, doc.page.height - 64).lineWidth(1).stroke(accentColor);

    doc.fontSize(13).fillColor(accentColor).text("EDUNET FOUNDATION · UNIFIED LMS", { align: "center" });
    doc.moveDown(0.5);
    doc
      .fontSize(28)
      .fillColor("#1E3A5F")
      .text(templateId === "cert-merit" ? "CERTIFICATE OF MERIT" : "CERTIFICATE OF COMPLETION", { align: "center" });
    doc.moveDown(1);

    doc.fontSize(14).fillColor("#334155").text("This is to certify that", { align: "center" });
    doc.moveDown(0.4);
    doc.fontSize(26).fillColor("#0F172A").text(data.student_name.trim(), { align: "center" });
    doc.moveDown(0.6);

    doc.fontSize(14).fillColor("#334155").text("has successfully completed the requirements of", { align: "center" });
    doc.moveDown(0.3);
    doc.fontSize(20).fillColor("#1E3A5F").text(data.program_name.trim(), { align: "center" });
    doc.moveDown(0.3);
    doc
      .fontSize(12)
      .fillColor("#475569")
      .text(
        `Sponsored by ${data.sponsor || "Edunet Partner"} · ${data.institution_name.trim()}${
          data.batch_code ? ` · Batch ${data.batch_code}${batchPeriod}` : ""
        }`,
        { align: "center" },
      );

    // Designated QR verification area in bottom-right corner
    const bottomY = doc.page.height - 175;
    const qrX = doc.page.width - 185;
    doc.rect(qrX - 6, bottomY - 16, 122, 122).lineWidth(0.75).stroke("#CBD5E1");
    doc.image(qrBuffer, qrX, bottomY - 10, { width: 110 });

    doc
      .fontSize(10)
      .fillColor("#475569")
      .text(`Issued Date: ${data.issued_at.toISOString().slice(0, 10)}`, 60, bottomY + 15)
      .text(`Certificate UID: ${data.certificate_uid}`, 60, bottomY + 32)
      .text(`Template: ${templateId}`, 60, bottomY + 49)
      .text(`Verify at: ${verifyUrl}`, 60, bottomY + 66);

    doc.end();
  });
}

async function loadBatchCertificateMetadata(db: Queryable, batchId: number) {
  const res = await db.query<{
    program_id: number;
    batch_code: string;
    start_date: string;
    end_date: string;
    program_name: string;
    sponsor: string;
    cert_template_id: string | null;
    institution_name: string;
  }>(
    `SELECT b.program_id, b.batch_code,
            TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date,
            TO_CHAR(b.end_date, 'YYYY-MM-DD') AS end_date,
            p.name AS program_name, p.sponsor, p.cert_template_id,
            i.name AS institution_name
     FROM batches b
     JOIN programs p ON p.id = b.program_id
     JOIN institutions i ON i.id = b.institution_id
     WHERE b.id = $1`,
    [batchId],
  );
  if (!res.rows[0]) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  return res.rows[0];
}

async function syncEligibilityRecords(
  client: Queryable,
  batchId: number,
  programId: number,
  evaluation: BatchCloseEvaluation,
) {
  const existingRes = await client.query<{
    student_id: number;
    status: CertificateLifecycleStatus;
    certificate_uid: string | null;
    issued_at: Date | string | null;
    pdf_url: string | null;
    storage_path: string | null;
    pdf_sha256: string | null;
    signature: string | null;
  }>(
    `SELECT student_id, status, certificate_uid, issued_at, pdf_url, storage_path, pdf_sha256, signature
     FROM certificates
     WHERE batch_id = $1`,
    [batchId],
  );
  const existingMap = new Map(existingRes.rows.map((r) => [r.student_id, r]));

  for (const s of evaluation.students) {
    const prev = existingMap.get(s.student_id);
    if (prev?.status === "REVOKED") continue;

    if (s.is_eligible) {
      if (prev?.status === "ISSUED" && prev.certificate_uid && prev.issued_at) {
        continue;
      }
      await client.query(
        `INSERT INTO certificates
           (certificate_uid, batch_id, program_id, student_id, is_eligible, status, rejection_reasons, pdf_url, issued_at)
         VALUES (NULL, $1, $2, $3, TRUE, 'ELIGIBLE', '[]'::jsonb, NULL, NULL)
         ON CONFLICT (batch_id, student_id)
         DO UPDATE SET
           program_id = EXCLUDED.program_id,
           is_eligible = TRUE,
           status = CASE WHEN certificates.status IN ('ISSUED', 'REVOKED') THEN certificates.status ELSE 'ELIGIBLE' END,
           rejection_reasons = '[]'::jsonb`,
        [batchId, programId, s.student_id],
      );
    } else {
      await client.query(
        `INSERT INTO certificates
           (certificate_uid, batch_id, program_id, student_id, is_eligible, status, rejection_reasons, pdf_url, storage_path, file_size_bytes, pdf_sha256, signature, issued_at)
         VALUES (NULL, $1, $2, $3, FALSE, 'NOT_ELIGIBLE', $4::jsonb, NULL, NULL, NULL, NULL, NULL, NULL)
         ON CONFLICT (batch_id, student_id)
         DO UPDATE SET
           program_id = EXCLUDED.program_id,
           certificate_uid = NULL,
           is_eligible = FALSE,
           status = 'NOT_ELIGIBLE',
           rejection_reasons = EXCLUDED.rejection_reasons,
           pdf_url = NULL,
           storage_path = NULL,
           file_size_bytes = NULL,
           pdf_sha256 = NULL,
           signature = NULL,
           generation_error = NULL,
           issued_at = NULL`,
        [batchId, programId, s.student_id, JSON.stringify(s.rejection_reasons)],
      );
    }
  }
}

async function executeCertificationProcessing(batchId: number): Promise<BatchCloseEvaluation> {
  try {
    return await certificationService.processBatchEligibilityAndCertificates(batchId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Eligibility processing failed.";
    await getDb().query(
      `UPDATE batches
       SET cert_generation_status = 'FAILED',
           cert_evaluation_error = $2,
           updated_at = NOW()
       WHERE id = $1`,
      [batchId, message.slice(0, 1000)],
    );
    if (err instanceof ApiError) {
      throw new ApiError(err.status, err.errorCode, err.message, {
        ...(err.details ?? {}),
        batch_id: batchId,
        batch_status: "CLOSED",
        cert_generation_status: "FAILED",
      });
    }
    throw new ApiError(
      500,
      ErrorCode.INTERNAL_ERROR,
      "Batch closed, but certificate eligibility processing failed. Retry certification processing without re-closing.",
      {
        batch_id: batchId,
        batch_status: "CLOSED",
        cert_generation_status: "FAILED",
        cause: message,
      },
    );
  }
}

export const certificationService = {
  async getClosePreview(batchId: number): Promise<BatchCloseEvaluation> {
    return computeEvaluation(getDb(), batchId);
  },

  async generateCertificateQrCode(certificateUid: string): Promise<{ verifyUrl: string; qrBuffer: Buffer }> {
    const verifyUrl = buildCertificateVerificationUrl(certificateUid);
    const qrBuffer = await QRCode.toBuffer(verifyUrl, {
      errorCorrectionLevel: "M",
      width: 240,
      margin: 2,
    });
    if (!Buffer.isBuffer(qrBuffer) || qrBuffer.length === 0) {
      throw new Error("Generated QR code buffer is empty.");
    }
    return { verifyUrl, qrBuffer };
  },

  async renderCertificatePdf(data: CertificateTemplateData): Promise<Buffer> {
    return buildCertificatePdfBuffer(data);
  },

  generateCertificateUid(): string {
    return generateCertificateUid();
  },

  async allocateUniqueCertificateUid(db: Queryable): Promise<string> {
    for (let attempt = 0; attempt < 5; attempt++) {
      const candidate = certificationService.generateCertificateUid();
      if (!candidate || !/^EDU-[A-Z0-9_-]{8,}$/i.test(candidate)) {
        continue;
      }
      const existsRes = await db.query<{ id: number }>(
        `SELECT id FROM certificates WHERE certificate_uid = $1 LIMIT 1`,
        [candidate],
      );
      if (existsRes.rows.length === 0) {
        return candidate;
      }
    }
    throw new ApiError(500, ErrorCode.INTERNAL_ERROR, "Unable to allocate a unique certificate_uid.");
  },

  async storeCertificatePdfFile(
    certificateUid: string,
    pdfBuffer: Buffer,
  ): Promise<{ storage_path: string; absolute_path: string | null; file_size_bytes: number; pdf_sha256: string }> {
    if (!Buffer.isBuffer(pdfBuffer) || pdfBuffer.length === 0) {
      throw new Error("Generated certificate PDF buffer is empty.");
    }
    const safeName = `${certificateUid.replace(/[^A-Za-z0-9_-]/g, "")}.pdf`;
    const pdfSha256 = crypto.createHash("sha256").update(pdfBuffer).digest("hex");

    if (isSupabaseStorageEnabled()) {
      const objectKey = await uploadToSupabaseStorage(
        `certificates/${safeName}`,
        pdfBuffer,
        "application/pdf",
      );
      return {
        storage_path: toSupabaseRef(objectKey),
        absolute_path: null,
        file_size_bytes: pdfBuffer.length,
        pdf_sha256: pdfSha256,
      };
    }

    const certDir = path.resolve(env.CERTIFICATES_DIR);
    fs.mkdirSync(certDir, { recursive: true });
    const finalPath = path.resolve(certDir, safeName);
    if (!finalPath.startsWith(`${certDir}${path.sep}`)) {
      throw new Error("Invalid certificate output file path.");
    }
    const tempPath = path.resolve(certDir, `.${safeName}.${process.pid}.${Date.now()}.tmp`);
    try {
      fs.writeFileSync(tempPath, pdfBuffer);
      const stat = fs.statSync(tempPath);
      if (!stat.isFile() || stat.size <= 0) {
        throw new Error("Stored certificate PDF file is empty.");
      }
      fs.renameSync(tempPath, finalPath);
      return {
        storage_path: `certificates/${safeName}`,
        absolute_path: finalPath,
        file_size_bytes: stat.size,
        pdf_sha256: pdfSha256,
      };
    } catch (err) {
      safeUnlink(tempPath);
      throw err;
    }
  },

  async processBatchEligibilityAndCertificates(batchId: number): Promise<BatchCloseEvaluation> {
    const db = getDb();
    const { evaluation, batchMeta } = await withTransaction(async (client) => {
      const ev = await computeEvaluation(client, batchId);
      const meta = await loadBatchCertificateMetadata(client, batchId);
      await syncEligibilityRecords(client, batchId, meta.program_id, ev);
      return { evaluation: ev, batchMeta: meta };
    });

    const certsRes = await db.query<{
      student_id: number;
      status: CertificateLifecycleStatus;
      certificate_uid: string | null;
      issued_at: Date | string | null;
      pdf_url: string | null;
      storage_path: string | null;
      pdf_sha256: string | null;
      signature: string | null;
    }>(
      `SELECT student_id, status, certificate_uid, issued_at, pdf_url, storage_path, pdf_sha256, signature
       FROM certificates
       WHERE batch_id = $1`,
      [batchId],
    );
    const certMap = new Map(certsRes.rows.map((r) => [r.student_id, r]));
    const generationFailures: Array<{ student_id: number; error: string }> = [];

    for (const s of evaluation.students) {
      const row = certMap.get(s.student_id);
      if (!s.is_eligible || !row || row.status === "REVOKED") continue;

      let storedExists = false;
      if (row.status === "ISSUED" && row.certificate_uid && row.issued_at && row.storage_path) {
        storedExists = isSupabaseRef(row.storage_path)
          ? await existsInSupabaseStorage(fromSupabaseRef(row.storage_path))
          : fs.existsSync(resolveStoredCertificatePath(row.storage_path));
      }
      if (storedExists) {
        continue;
      }

      const issuedAt = row.issued_at ? new Date(row.issued_at) : new Date();
      const issuedAtIso = issuedAt.toISOString();
      const pdfUrl = `/api/student/batches/${batchId}/certificate`;
      let writtenAbsPath: string | null = null;
      let writtenSupabaseRef: string | null = null;

      try {
        const certificateUid = row.certificate_uid ?? (await certificationService.allocateUniqueCertificateUid(db));
        const pdfBuffer = await certificationService.renderCertificatePdf({
          certificate_uid: certificateUid,
          student_name: s.full_name,
          program_name: batchMeta.program_name,
          sponsor: batchMeta.sponsor,
          institution_name: batchMeta.institution_name,
          batch_code: batchMeta.batch_code,
          batch_start_date: batchMeta.start_date,
          batch_end_date: batchMeta.end_date,
          issued_at: issuedAt,
          template_id: batchMeta.cert_template_id,
        });

        const stored = await certificationService.storeCertificatePdfFile(certificateUid, pdfBuffer);
        writtenAbsPath = stored.absolute_path;
        writtenSupabaseRef = isSupabaseRef(stored.storage_path) ? stored.storage_path : null;

        const signature = computeCertificateSignature({
          certificate_uid: certificateUid,
          student_id: s.student_id,
          program_id: batchMeta.program_id,
          batch_id: batchId,
          issued_at: issuedAtIso,
          pdf_sha256: stored.pdf_sha256,
        });

        await db.query(
          `UPDATE certificates
           SET certificate_uid = $1,
               program_id = $2,
               is_eligible = TRUE,
               status = 'ISSUED',
               rejection_reasons = '[]'::jsonb,
               pdf_url = $3,
               storage_path = $4,
               file_size_bytes = $5,
               pdf_sha256 = $6,
               signature = $7,
               generation_error = NULL,
               issued_at = $8
           WHERE batch_id = $9 AND student_id = $10 AND status <> 'REVOKED'`,
          [
            certificateUid,
            batchMeta.program_id,
            pdfUrl,
            stored.storage_path,
            stored.file_size_bytes,
            stored.pdf_sha256,
            signature,
            issuedAtIso,
            batchId,
            s.student_id,
          ],
        );

        certMap.set(s.student_id, {
          student_id: s.student_id,
          status: "ISSUED",
          certificate_uid: certificateUid,
          issued_at: issuedAtIso,
          pdf_url: pdfUrl,
          storage_path: stored.storage_path,
          pdf_sha256: stored.pdf_sha256,
          signature,
        });
      } catch (err) {
        safeUnlink(writtenAbsPath);
        if (writtenSupabaseRef) {
          await deleteFromSupabaseStorage([fromSupabaseRef(writtenSupabaseRef)]);
        }
        const msg = err instanceof Error ? err.message : "Certificate generation failed.";
        generationFailures.push({ student_id: s.student_id, error: msg });
        await db.query(
          `UPDATE certificates
           SET status = CASE WHEN status IN ('ISSUED', 'REVOKED') THEN status ELSE 'ELIGIBLE' END,
               issued_at = CASE WHEN status IN ('ISSUED', 'REVOKED') THEN issued_at ELSE NULL END,
               storage_path = CASE WHEN status IN ('ISSUED', 'REVOKED') THEN storage_path ELSE NULL END,
               file_size_bytes = CASE WHEN status IN ('ISSUED', 'REVOKED') THEN file_size_bytes ELSE NULL END,
               pdf_sha256 = CASE WHEN status IN ('ISSUED', 'REVOKED') THEN pdf_sha256 ELSE NULL END,
               signature = CASE WHEN status IN ('ISSUED', 'REVOKED') THEN signature ELSE NULL END,
               generation_error = $3
           WHERE batch_id = $1 AND student_id = $2`,
          [batchId, s.student_id, msg.slice(0, 1000)],
        );
      }
    }

    if (generationFailures.length > 0) {
      throw new ApiError(
        500,
        ErrorCode.INTERNAL_ERROR,
        `Certificate generation failed for ${generationFailures.length} eligible student(s). Retry certificate generation without re-closing.`,
        { failed_students: generationFailures },
      );
    }

    await db.query(
      `UPDATE batches
       SET cert_generation_status = 'COMPLETED',
           cert_evaluation_error = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [batchId],
    );

    const students: StudentGateEvaluation[] = evaluation.students.map((s) => {
      const saved = certMap.get(s.student_id);
      if (!saved) return s;
      return {
        ...s,
        certificate_status: saved.status,
        certificate_uid: saved.certificate_uid ?? null,
        issued_at: toIsoNullable(saved.issued_at),
        pdf_url: saved.pdf_url ?? null,
        storage_path: saved.storage_path ?? null,
        pdf_sha256: saved.pdf_sha256 ?? null,
        signature: saved.signature ?? null,
      };
    });

    return {
      ...evaluation,
      status: "CLOSED",
      cert_generation_status: "COMPLETED",
      students,
    };
  },

  async closeBatch(batchId: number): Promise<BatchCloseEvaluation> {
    await withTransaction(async (client) => {
      const lockRes = await client.query<{
        id: number;
        status: string;
        cert_generation_status: string;
      }>(
        `SELECT id, status, cert_generation_status FROM batches WHERE id = $1 FOR UPDATE`,
        [batchId],
      );
      const row = lockRes.rows[0];
      if (!row) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
      if (row.cert_generation_status === "IN_PROGRESS") {
        throw new ApiError(
          409,
          ErrorCode.CERTIFICATE_GENERATION_IN_PROGRESS,
          "Certificate generation is currently in progress for this batch.",
        );
      }
      if (row.status === "CLOSED") {
        throw new ApiError(409, ErrorCode.BATCH_ALREADY_CLOSED, "Batch is already closed.");
      }

      // Persist batch closure first so initiation failures never require a duplicate batch closure.
      await client.query(
        `UPDATE batches
         SET status = 'CLOSED',
             closed_at = COALESCE(closed_at, NOW()),
             cert_generation_status = 'IN_PROGRESS',
             cert_evaluation_error = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [batchId],
      );
    });

    const result = await executeCertificationProcessing(batchId);
    const closedAtRes = await getDb().query<{ closed_at: Date | string | null }>(
      `SELECT closed_at FROM batches WHERE id = $1`,
      [batchId],
    );
    const closedAtIso = toIsoNullable(closedAtRes.rows[0]?.closed_at) ?? new Date().toISOString();
    return {
      ...result,
      batch: {
        id: batchId,
        status: "CLOSED",
        closedAt: closedAtIso,
      },
      eligibility: {
        status: "COMPLETED",
      },
    };
  },

  async generateCertificates(batchId: number): Promise<BatchCloseEvaluation> {
    await withTransaction(async (client) => {
      const lockRes = await client.query<{
        id: number;
        status: string;
        cert_generation_status: string;
      }>(
        `SELECT id, status, cert_generation_status FROM batches WHERE id = $1 FOR UPDATE`,
        [batchId],
      );
      const row = lockRes.rows[0];
      if (!row) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
      if (row.status !== "CLOSED") {
        throw new ApiError(409, ErrorCode.CONFLICT, "Batch must be closed before generating certificates.");
      }
      if (row.cert_generation_status === "IN_PROGRESS") {
        throw new ApiError(
          409,
          ErrorCode.CERTIFICATE_GENERATION_IN_PROGRESS,
          "Certificate generation is already in progress for this batch.",
        );
      }

      await client.query(
        `UPDATE batches
         SET cert_generation_status = 'IN_PROGRESS',
             cert_evaluation_error = NULL,
             updated_at = NOW()
         WHERE id = $1`,
        [batchId],
      );
    });

    return executeCertificationProcessing(batchId);
  },

  async getBatchCertificates(batchId: number): Promise<BatchCloseEvaluation> {
    const db = getDb();
    const evaluation = await computeEvaluation(db, batchId);
    if (evaluation.status !== "CLOSED") {
      throw new ApiError(409, ErrorCode.CONFLICT, "Batch has not been closed for certification yet.");
    }

    const certsRes = await db.query<{
      student_id: number;
      status: CertificateLifecycleStatus;
      certificate_uid: string | null;
      is_eligible: boolean;
      rejection_reasons: unknown;
      pdf_url: string | null;
      storage_path: string | null;
      pdf_sha256: string | null;
      signature: string | null;
      issued_at: Date | string | null;
    }>(
      `SELECT student_id, status, certificate_uid, is_eligible, rejection_reasons, pdf_url, storage_path, pdf_sha256, signature, issued_at
       FROM certificates
       WHERE batch_id = $1`,
      [batchId],
    );
    const certMap = new Map(certsRes.rows.map((r) => [r.student_id, r]));

    const students = evaluation.students.map((s) => {
      const cert = certMap.get(s.student_id);
      if (!cert) return s;
      const isEligible = Boolean(cert.is_eligible) && cert.status !== "REVOKED";
      return {
        ...s,
        is_eligible: isEligible,
        eligibility_status: (isEligible ? "ELIGIBLE" : "NOT_ELIGIBLE") as "ELIGIBLE" | "NOT_ELIGIBLE",
        certificate_status: cert.status,
        rejection_reasons: parseRejectionReasons(cert.rejection_reasons),
        certificate_uid: cert.certificate_uid ?? null,
        issued_at: toIsoNullable(cert.issued_at),
        pdf_url: cert.pdf_url ?? null,
        storage_path: cert.storage_path ?? null,
        pdf_sha256: cert.pdf_sha256 ?? null,
        signature: cert.signature ?? null,
      };
    });
    const eligibleCount = students.filter((s) => s.is_eligible).length;
    return {
      ...evaluation,
      eligible_count: eligibleCount,
      ineligible_count: students.length - eligibleCount,
      students,
    };
  },

  async getAdminBatchEligibility(batchId: number): Promise<{
    status: "PENDING" | "COMPLETED";
    summary: { evaluated: number; eligible: number; notEligible: number };
    students: Array<{
      studentId: number;
      name: string;
      email: string;
      status: "ELIGIBLE" | "NOT_ELIGIBLE";
      reasons: StructuredIneligibilityReason[];
    }>;
  }> {
    const db = getDb();
    const batchRes = await db.query<{ status: string; cert_generation_status: string }>(
      `SELECT status, cert_generation_status FROM batches WHERE id = $1`,
      [batchId],
    );
    const batchRow = batchRes.rows[0];
    if (!batchRow) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    }
    if (batchRow.status !== "CLOSED") {
      throw new ApiError(409, ErrorCode.BATCH_NOT_CLOSED, "Batch has not been closed for certification yet.");
    }
    if (batchRow.cert_generation_status === "IN_PROGRESS") {
      return {
        status: "PENDING",
        summary: { evaluated: 0, eligible: 0, notEligible: 0 },
        students: [],
      };
    }

    const summary = await this.getBatchCertificates(batchId);
    const students = summary.students.map((s) => ({
      studentId: s.student_id,
      name: s.full_name,
      email: s.email,
      status: s.is_eligible ? ("ELIGIBLE" as const) : ("NOT_ELIGIBLE" as const),
      reasons: s.is_eligible ? [] : s.rejection_reasons.map(toStructuredIneligibilityReason),
    }));
    const eligibleCount = students.filter((s) => s.status === "ELIGIBLE").length;
    return {
      status: "COMPLETED",
      summary: {
        evaluated: students.length,
        eligible: eligibleCount,
        notEligible: students.length - eligibleCount,
      },
      students,
    };
  },

  async getStudentCertificateStatus(batchId: number, studentId: number): Promise<StudentCertificateStatusDto> {
    const db = getDb();
    const batchRes = await db.query<{
      id: number;
      batch_code: string;
      status: string;
      program_name: string;
    }>(
      `SELECT b.id, b.batch_code, b.status, p.name AS program_name
       FROM batches b
       JOIN programs p ON p.id = b.program_id
       WHERE b.id = $1`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    }

    const enrolledRes = await db.query<{ id: number }>(
      `SELECT id FROM batch_enrollments WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
      [batchId, studentId],
    );
    if (!enrolledRes.rows[0]) {
      throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You are not enrolled in this batch.");
    }

    const certRes = await db.query<{
      status: CertificateLifecycleStatus;
      certificate_uid: string | null;
      is_eligible: boolean;
      rejection_reasons: unknown;
      pdf_url: string | null;
      pdf_sha256: string | null;
      issued_at: Date | string | null;
    }>(
      `SELECT status, certificate_uid, is_eligible, rejection_reasons, pdf_url, pdf_sha256, issued_at
       FROM certificates
       WHERE batch_id = $1 AND student_id = $2`,
      [batchId, studentId],
    );
    const cert = certRes.rows[0];
    if (!cert) {
      return {
        batch_id: batch.id,
        batch_code: batch.batch_code,
        program_name: batch.program_name,
        batch_status: batch.status,
        status: "PENDING",
        certificate_status: "PENDING",
        is_eligible: null,
        certificate_uid: null,
        issued_at: null,
        pdf_url: null,
        pdf_sha256: null,
        rejection_reasons: [],
      };
    }

    const isRevoked = cert.status === "REVOKED";
    const isEligible = Boolean(cert.is_eligible) && !isRevoked;
    return {
      batch_id: batch.id,
      batch_code: batch.batch_code,
      program_name: batch.program_name,
      batch_status: batch.status,
      status: cert.status === "ISSUED" ? "ELIGIBLE" : isRevoked || !isEligible ? "NOT_ELIGIBLE" : "PENDING",
      certificate_status: cert.status,
      is_eligible: isEligible,
      certificate_uid: cert.certificate_uid ?? null,
      issued_at: toIsoNullable(cert.issued_at),
      pdf_url: cert.pdf_url ?? null,
      pdf_sha256: cert.pdf_sha256 ?? null,
      rejection_reasons: parseRejectionReasons(cert.rejection_reasons),
    };
  },

  async getStudentCertificatePdf(batchId: number, studentId: number): Promise<{
    filePath?: string;
    pdf?: Buffer;
    filename: string;
  }> {
    const db = getDb();
    const batchExists = await db.query<{ id: number }>(`SELECT id FROM batches WHERE id = $1`, [batchId]);
    if (!batchExists.rows[0]) {
      throw new ApiError(404, ErrorCode.CERTIFICATE_NOT_FOUND, "Batch not found.");
    }

    const enrolledRes = await db.query<{ id: number }>(
      `SELECT id FROM batch_enrollments WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
      [batchId, studentId],
    );
    if (!enrolledRes.rows[0]) {
      throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You are not enrolled in this batch.");
    }

    const certRes = await db.query<{
      status: CertificateLifecycleStatus;
      certificate_uid: string | null;
      is_eligible: boolean;
      rejection_reasons: string[];
      storage_path: string | null;
      issued_at: string | Date | null;
      batch_code: string;
      start_date: string;
      end_date: string;
      student_name: string;
      program_name: string;
      sponsor: string;
      cert_template_id: string | null;
      institution_name: string;
    }>(
      `SELECT c.status, c.certificate_uid, c.is_eligible, c.rejection_reasons, c.storage_path, c.issued_at,
              b.batch_code,
              TO_CHAR(b.start_date, 'YYYY-MM-DD') AS start_date,
              TO_CHAR(b.end_date, 'YYYY-MM-DD') AS end_date,
              u.full_name AS student_name,
              p.name AS program_name,
              p.sponsor,
              p.cert_template_id,
              i.name AS institution_name
       FROM certificates c
       JOIN users u ON u.id = c.student_id
       JOIN batches b ON b.id = c.batch_id
       JOIN programs p ON p.id = b.program_id
       JOIN institutions i ON i.id = b.institution_id
       WHERE c.batch_id = $1 AND c.student_id = $2`,
      [batchId, studentId],
    );
    const cert = certRes.rows[0];
    if (!cert) {
      throw new ApiError(404, ErrorCode.CERTIFICATE_NOT_FOUND, "Batch has not been closed for certification yet.");
    }
    if (cert.status === "REVOKED") {
      throw new ApiError(403, ErrorCode.CERTIFICATE_REVOKED, "This certificate has been revoked.");
    }
    if (!cert.is_eligible || cert.status === "NOT_ELIGIBLE") {
      throw new ApiError(
        403,
        ErrorCode.FORBIDDEN,
        "You are not eligible for a certificate in this batch.",
        { reasons: cert.rejection_reasons ?? [] },
      );
    }
    if (cert.status !== "ISSUED" || !cert.certificate_uid || !cert.issued_at) {
      throw new ApiError(409, ErrorCode.CERTIFICATE_NOT_ISSUED, "Certificate has not been issued yet.");
    }

    if (cert.storage_path) {
      const filename = `certificate-${cert.certificate_uid}.pdf`;
      if (isSupabaseRef(cert.storage_path)) {
        const pdf = await downloadFromSupabaseStorage(fromSupabaseRef(cert.storage_path));
        if (!pdf) {
          throw new ApiError(500, ErrorCode.INTERNAL_ERROR, "Stored certificate PDF file could not be found.");
        }
        return { pdf, filename };
      }
      const filePath = resolveStoredCertificatePath(cert.storage_path);
      if (!fs.existsSync(filePath)) {
        throw new ApiError(500, ErrorCode.INTERNAL_ERROR, "Stored certificate PDF file could not be found.");
      }
      return {
        filePath,
        filename,
      };
    }

    const pdf = await certificationService.renderCertificatePdf({
      certificate_uid: cert.certificate_uid,
      student_name: cert.student_name,
      program_name: cert.program_name,
      sponsor: cert.sponsor,
      institution_name: cert.institution_name,
      batch_code: cert.batch_code,
      batch_start_date: cert.start_date,
      batch_end_date: cert.end_date,
      issued_at: new Date(cert.issued_at),
      template_id: cert.cert_template_id,
    });
    return { pdf, filename: `certificate-${cert.certificate_uid}.pdf` };
  },

  async verifyPublicCertificate(certificateUid: string) {
    const uid = certificateUid.trim();
    if (!uid || uid.length > 128 || /[\s\x00-\x1f]/.test(uid)) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid certificate UID format.");
    }

    const res = await getDb().query<{
      certificate_uid: string;
      issued_at: Date | string;
      student_name: string;
      program_name: string;
      sponsor: string;
      institution_name: string;
    }>(
      `SELECT c.certificate_uid,
              c.issued_at,
              u.full_name AS student_name,
              p.name AS program_name,
              p.sponsor,
              i.name AS institution_name
       FROM certificates c
       JOIN users u ON u.id = c.student_id
       JOIN batches b ON b.id = c.batch_id
       JOIN programs p ON p.id = b.program_id
       JOIN institutions i ON i.id = b.institution_id
       WHERE c.certificate_uid = $1
         AND c.status = 'ISSUED'
         AND c.is_eligible = TRUE
         AND c.issued_at IS NOT NULL`,
      [uid],
    );
    const cert = res.rows[0];
    if (!cert) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Certificate not found.");
    }
    const issuedAt = toIsoNullable(cert.issued_at);
    return {
      status: "VALID" as const,
      certificate_uid: cert.certificate_uid,
      student_name: cert.student_name,
      program_name: cert.program_name,
      sponsor: cert.sponsor,
      institution_name: cert.institution_name,
      issued_at: issuedAt,
      certificate: {
        studentName: cert.student_name,
        programName: cert.program_name,
        issuedAt,
      },
    };
  },
};
