import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { env } from "../config/env.js";
import { withTransaction, getDb, type Queryable } from "../db/pool.js";
import { verifyPdfMagicBytes } from "../middleware/upload.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { AuthUser, BatchStatus, ProjectMode } from "../types/domain.js";
import {
  deleteFromSupabaseStorage,
  downloadFromSupabaseStorage,
  isSupabaseStorageEnabled,
  uploadToSupabaseStorage,
} from "./storageService.js";

export interface StoredProjectFile {
  stored_name: string;
  storage_path: string;
  storage_backend?: "supabase" | "local";
  original_name: string;
  mime_type: string;
  size_bytes: number;
  ext: string;
  download_url?: string;
}

export interface SubmissionVersionHistoryItem {
  id: number;
  version: number;
  file_name: string | null;
  file_url: string | null;
  repo_url: string | null;
  submitted_at: string;
  submitted_by: string | { student_id?: number; full_name: string } | null;
  status: "SUBMITTED" | "APPROVED" | "NEEDS_CHANGES";
  feedback: string | null;
  score: number | null;
  reviewed_at: string | null;
}

export interface ProjectSubmissionDto {
  id: number;
  batch_id: number;
  participation_mode: "TEAM" | "SOLO";
  kind?: "TEAM" | "SOLO";
  team_id: number | null;
  team_code?: string | null;
  solo_registration_id: number | null;
  submitted_by: number | null;
  submitted_by_name?: string | null;
  version: number;
  files: StoredProjectFile[];
  file_name: string | null;
  file_url: string | null;
  github_url: string | null;
  repo_url: string | null;
  notes: string | null;
  status: "SUBMITTED" | "APPROVED" | "NEEDS_CHANGES";
  score: number | null;
  feedback: string | null;
  reviewed_by: number | null;
  reviewed_at: string | null;
  submitted_at: string;
  updated_at: string;
  history: SubmissionVersionHistoryItem[];
  score_min?: number;
  score_max?: number;
  leader?: { student_id: number; full_name: string; email?: string } | null;
  members?: Array<{ student_id: number; full_name: string; email: string; role: "LEADER" | "MEMBER" }>;
  student?: { student_id: number; full_name: string; email?: string } | null;
}

export const submitProjectBodySchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const obj = raw as Record<string, unknown>;
    return {
      ...obj,
      github_url: obj.github_url ?? obj.repo_url,
    };
  },
  z.object({
    github_url: z.string().trim().max(500).optional(),
    notes: z.string().trim().max(2000).optional(),
  }),
);

export const reviewSubmissionSchema = z
  .object({
    score: z.coerce.number().finite().min(0, "Score must be between 0 and 100.").max(100, "Score must be between 0 and 100."),
    feedback: z.string().trim().max(5000).optional().default(""),
    status: z.enum(["APPROVED", "NEEDS_CHANGES"]),
    version: z.coerce.number().int().positive().optional(),
  })
  .superRefine((v, ctx) => {
    if (v.status === "NEEDS_CHANGES" && !v.feedback.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["feedback"],
        message: "Feedback is required when requesting changes.",
      });
    }
  });

const ALLOWED_EXTENSIONS = new Set([".pdf", ".ppt", ".ipynb", ".py", ".zip"]);

export function cleanupDiskFiles(paths: string[]): void {
  for (const p of paths) {
    try {
      if (p && fs.existsSync(p)) {
        fs.unlinkSync(p);
      }
    } catch {
      // ignore cleanup failures
    }
  }
}

/**
 * Validates and normalizes an optional GitHub repository URL (`https://github.com/<owner>/<repo>`).
 */
export function validateGitHubRepoUrl(raw?: string | null): string | null {
  if (raw === undefined || raw === null) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid GitHub repository URL.", {
      field: "github_url",
    });
  }

  if (parsed.protocol !== "https:" || parsed.username || parsed.password) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "GitHub repository URL must use clean https:// without credentials.", {
      field: "github_url",
    });
  }

  const host = parsed.hostname.toLowerCase();
  if (host !== "github.com" && host !== "www.github.com") {
    throw new ApiError(
      400,
      ErrorCode.VALIDATION_ERROR,
      "Repository URL must point to github.com (e.g., https://github.com/owner/repo).",
      { field: "github_url" },
    );
  }

  const segments = parsed.pathname.split("/").filter(Boolean);
  if (segments.length !== 2) {
    throw new ApiError(
      400,
      ErrorCode.VALIDATION_ERROR,
      "GitHub repository URL must point directly to a repository (https://github.com/owner/repo).",
      { field: "github_url" },
    );
  }

  const [owner, rawRepo] = segments;
  const normalizedRepo = rawRepo.replace(/\.git$/i, "");
  const ownerOk = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(owner);
  const repoOk = /^[A-Za-z0-9._-]+$/.test(normalizedRepo) && normalizedRepo !== "." && normalizedRepo !== "..";
  if (!ownerOk || !repoOk) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid GitHub owner or repository name.", {
      field: "github_url",
    });
  }

  return `https://github.com/${owner}/${rawRepo}`;
}

export const MAX_PROJECT_FILE_BYTES = Math.round(env.MAX_PROJECT_UPLOAD_MB * 1024 * 1024);

export function validateUploadedProjectFiles(files: Express.Multer.File[]): StoredProjectFile[] {
  const result: StoredProjectFile[] = [];
  for (const file of files) {
    const ext = path.extname(file.originalname).toLowerCase();
    if (!ALLOWED_EXTENSIONS.has(ext)) {
      throw new ApiError(
        400,
        ErrorCode.INVALID_FILE_TYPE,
        "Unsupported file format. Allowed formats: .pdf, .ppt, .ipynb, .py, .zip.",
        { filename: file.originalname },
      );
    }
    if (file.size <= 0) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Uploaded file cannot be empty.", {
        filename: file.originalname,
      });
    }
    if (file.size > MAX_PROJECT_FILE_BYTES) {
      throw new ApiError(
        413,
        ErrorCode.FILE_TOO_LARGE,
        `Uploaded file exceeds the maximum allowed size (${env.MAX_PROJECT_UPLOAD_MB} MB).`,
        { filename: file.originalname, max_bytes: MAX_PROJECT_FILE_BYTES },
      );
    }
    let diskStat: fs.Stats;
    try {
      diskStat = fs.statSync(file.path);
    } catch {
      throw new ApiError(500, ErrorCode.INTERNAL_ERROR, "Uploaded file could not be persisted to storage.", {
        filename: file.originalname,
      });
    }
    if (!diskStat.isFile() || diskStat.size <= 0) {
      throw new ApiError(500, ErrorCode.INTERNAL_ERROR, "Uploaded file in storage is invalid.", {
        filename: file.originalname,
      });
    }
    if (ext === ".pdf" && !verifyPdfMagicBytes(file.path)) {
      throw new ApiError(
        400,
        ErrorCode.INVALID_FILE_TYPE,
        "Uploaded PDF file is invalid or corrupted.",
        { filename: file.originalname },
      );
    }

    const storedName = path.basename(file.filename);
    result.push({
      stored_name: storedName,
      storage_path: `projects/${storedName}`,
      original_name: path.basename(file.originalname),
      mime_type: file.mimetype || "application/octet-stream",
      size_bytes: file.size,
      ext,
    });
  }
  return result;
}

/**
 * Validates submission files, optional GitHub repository URL, and presence of at least one submission artifact.
 */
export function validateSubmissionInput(params: {
  files: Express.Multer.File[];
  githubUrl?: string | null;
}): { normalizedUrl: string | null; parsedFiles: StoredProjectFile[] } {
  const normalizedUrl = validateGitHubRepoUrl(params.githubUrl);
  const parsedFiles = validateUploadedProjectFiles(params.files);

  if (parsedFiles.length === 0 && !normalizedUrl) {
    throw new ApiError(
      400,
      ErrorCode.VALIDATION_ERROR,
      "Provide at least one supported project file (.pdf, .ppt, .ipynb, .py, .zip) or a valid GitHub repository URL.",
    );
  }

  return { normalizedUrl, parsedFiles };
}

interface SubmissionDbRow {
  id: number;
  batch_id: number | null;
  team_id: number | null;
  solo_registration_id: number | null;
  submitted_by: number | null;
  submitted_by_name: string | null;
  version: number;
  is_latest: boolean;
  history_json: SubmissionVersionHistoryItem[] | string | null;
  files_json: StoredProjectFile[] | string;
  github_url: string | null;
  notes: string | null;
  status: "SUBMITTED" | "APPROVED" | "NEEDS_CHANGES";
  score: number | string | null;
  feedback: string | null;
  reviewed_by: number | null;
  reviewed_at: Date | string | null;
  submitted_at: Date | string;
  updated_at: Date | string | null;
  team_batch_id: number | null;
  team_code: string | null;
  team_leader_id: number | null;
  solo_batch_id: number | null;
  solo_student_id: number | null;
}

const toIso = (val: Date | string | null | undefined): string | null => {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
};

const parseJsonArray = <T>(raw: T[] | string | null | undefined): T[] => {
  if (typeof raw === "string") {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? (parsed as T[]) : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
};

const formatSubmissionRow = (row: SubmissionDbRow): ProjectSubmissionDto => {
  const rawFiles = parseJsonArray<StoredProjectFile>(row.files_json);
  const rawHistory = parseJsonArray<SubmissionVersionHistoryItem>(row.history_json);
  const resolvedBatchId = Number(row.batch_id ?? row.team_batch_id ?? row.solo_batch_id);
  const files = rawFiles.map((f) => ({
    ...f,
    download_url: `/api/project-submissions/${row.id}/files/${encodeURIComponent(f.stored_name)}`,
  }));
  const primaryFile = files[0] ?? null;
  const kind: "TEAM" | "SOLO" = row.solo_registration_id ? "SOLO" : "TEAM";

  return {
    id: row.id,
    batch_id: resolvedBatchId,
    participation_mode: kind,
    kind,
    team_id: row.team_id,
    team_code: row.team_code ?? null,
    solo_registration_id: row.solo_registration_id,
    submitted_by: row.submitted_by,
    submitted_by_name: row.submitted_by_name ?? null,
    version: Number(row.version ?? 1),
    files,
    file_name: primaryFile?.original_name ?? null,
    file_url: primaryFile?.download_url ?? null,
    github_url: row.github_url,
    repo_url: row.github_url,
    notes: row.notes,
    status: row.status,
    score: row.score !== null && row.score !== undefined ? Number(row.score) : null,
    feedback: row.feedback,
    reviewed_by: row.reviewed_by,
    reviewed_at: toIso(row.reviewed_at),
    submitted_at: toIso(row.submitted_at)!,
    updated_at: toIso(row.updated_at ?? row.submitted_at)!,
    history: rawHistory,
    score_min: 0,
    score_max: 100,
  };
};

async function fetchSubmissionRowById(db: Queryable, submissionId: number): Promise<SubmissionDbRow | null> {
  const res = await db.query<SubmissionDbRow>(
    `SELECT ps.id, ps.batch_id, ps.team_id, ps.solo_registration_id, ps.submitted_by,
            sub_u.full_name AS submitted_by_name,
            COALESCE(ps.version, 1)::int AS version,
            COALESCE(ps.is_latest, TRUE) AS is_latest,
            COALESCE(ps.history_json, '[]'::jsonb) AS history_json,
            ps.files_json, ps.github_url, ps.notes, ps.status, ps.score, ps.feedback,
            ps.reviewed_by, ps.reviewed_at, ps.submitted_at, ps.updated_at,
            pt.batch_id AS team_batch_id,
            pt.team_code AS team_code,
            pt.leader_id AS team_leader_id,
            psr.batch_id AS solo_batch_id,
            psr.student_id AS solo_student_id
     FROM project_submissions ps
     LEFT JOIN users sub_u ON sub_u.id = ps.submitted_by
     LEFT JOIN project_teams pt ON pt.id = ps.team_id
     LEFT JOIN project_solo_registrations psr ON psr.id = ps.solo_registration_id
     WHERE ps.id = $1`,
    [submissionId],
  );
  return res.rows[0] ?? null;
}

async function loadSubmissionHistory(
  db: Queryable,
  params: { teamId: number | null; soloRegistrationId: number | null; beforeVersion: number },
): Promise<SubmissionVersionHistoryItem[]> {
  const { teamId, soloRegistrationId, beforeVersion } = params;
  const res = soloRegistrationId
    ? await db.query<SubmissionDbRow>(
        `SELECT ps.id, ps.batch_id, ps.team_id, ps.solo_registration_id, ps.submitted_by,
                sub_u.full_name AS submitted_by_name,
                COALESCE(ps.version, 1)::int AS version,
                COALESCE(ps.is_latest, TRUE) AS is_latest,
                COALESCE(ps.history_json, '[]'::jsonb) AS history_json,
                ps.files_json, ps.github_url, ps.notes, ps.status, ps.score, ps.feedback,
                ps.reviewed_by, ps.reviewed_at, ps.submitted_at, ps.updated_at,
                NULL::int AS team_batch_id, NULL::text AS team_code, NULL::int AS team_leader_id,
                psr.batch_id AS solo_batch_id, psr.student_id AS solo_student_id
         FROM project_submissions ps
         LEFT JOIN users sub_u ON sub_u.id = ps.submitted_by
         LEFT JOIN project_solo_registrations psr ON psr.id = ps.solo_registration_id
         WHERE ps.solo_registration_id = $1 AND COALESCE(ps.version, 1) < $2
         ORDER BY COALESCE(ps.version, 1) DESC, ps.id DESC`,
        [soloRegistrationId, beforeVersion],
      )
    : await db.query<SubmissionDbRow>(
        `SELECT ps.id, ps.batch_id, ps.team_id, ps.solo_registration_id, ps.submitted_by,
                sub_u.full_name AS submitted_by_name,
                COALESCE(ps.version, 1)::int AS version,
                COALESCE(ps.is_latest, TRUE) AS is_latest,
                COALESCE(ps.history_json, '[]'::jsonb) AS history_json,
                ps.files_json, ps.github_url, ps.notes, ps.status, ps.score, ps.feedback,
                ps.reviewed_by, ps.reviewed_at, ps.submitted_at, ps.updated_at,
                pt.batch_id AS team_batch_id, pt.team_code AS team_code, pt.leader_id AS team_leader_id,
                NULL::int AS solo_batch_id, NULL::int AS solo_student_id
         FROM project_submissions ps
         LEFT JOIN users sub_u ON sub_u.id = ps.submitted_by
         LEFT JOIN project_teams pt ON pt.id = ps.team_id
         WHERE ps.team_id = $1 AND COALESCE(ps.version, 1) < $2
         ORDER BY COALESCE(ps.version, 1) DESC, ps.id DESC`,
        [teamId, beforeVersion],
      );

  return res.rows.map((r) => {
    const formatted = formatSubmissionRow(r);
    return {
      id: formatted.id,
      version: formatted.version,
      file_name: formatted.file_name,
      file_url: formatted.file_url,
      repo_url: formatted.repo_url,
      submitted_at: formatted.submitted_at,
      submitted_by: r.submitted_by_name
        ? { student_id: r.submitted_by ?? undefined, full_name: r.submitted_by_name }
        : null,
      status: formatted.status,
      feedback: formatted.feedback,
      score: formatted.score,
      reviewed_at: formatted.reviewed_at,
    };
  });
}

async function ensureStudentEnrolled(db: Queryable, batchId: number, studentId: number): Promise<void> {
  const res = await db.query<{ id: number }>(
    `SELECT be.id
     FROM batch_enrollments be
     JOIN users u ON u.id = be.student_id
     WHERE be.batch_id = $1
       AND be.student_id = $2
       AND be.removed_at IS NULL
       AND u.role = 'STUDENT'
       AND u.is_active = TRUE`,
    [batchId, studentId],
  );
  if (!res.rows[0]) {
    throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
  }
}

async function resolveStudentSubmissionTarget(
  db: Queryable,
  batchId: number,
  studentId: number,
): Promise<
  | { kind: "SOLO_REG"; soloRegistrationId: number }
  | { kind: "TEAM"; teamId: number; leaderId: number; isSolo: boolean }
  | null
> {
  const soloRes = await db.query<{ id: number }>(
    `SELECT id FROM project_solo_registrations WHERE batch_id = $1 AND student_id = $2 LIMIT 1`,
    [batchId, studentId],
  );
  if (soloRes.rows[0]) {
    return { kind: "SOLO_REG", soloRegistrationId: soloRes.rows[0].id };
  }

  const teamRes = await db.query<{ id: number; leader_id: number; is_solo: boolean }>(
    `SELECT pt.id, pt.leader_id, pt.is_solo
     FROM project_teams pt
     LEFT JOIN project_team_members ptm ON ptm.team_id = pt.id
     WHERE pt.batch_id = $1
       AND (ptm.student_id = $2 OR pt.leader_id = $2)
     LIMIT 1`,
    [batchId, studentId],
  );
  if (teamRes.rows[0]) {
    return {
      kind: "TEAM",
      teamId: teamRes.rows[0].id,
      leaderId: teamRes.rows[0].leader_id,
      isSolo: Boolean(teamRes.rows[0].is_solo),
    };
  }
  return null;
}

type SubmissionTarget =
  | { kind: "SOLO_REG"; soloRegistrationId: number }
  | { kind: "TEAM"; teamId: number; leaderId: number; isSolo: boolean };

interface ExistingSubmissionRef {
  id: number;
  version: number;
  status: "SUBMITTED" | "APPROVED" | "NEEDS_CHANGES";
  files_json: StoredProjectFile[] | string;
}

/**
 * Checks batch closure, configured `project_deadline`, `project_mode`, and latest review status
 * (`APPROVED` blocked, `SUBMITTED` blocked for resubmit, `NEEDS_CHANGES` allowed before deadline)
 * without altering existing records.
 */
export async function assertSubmissionDeadlineAndReviewEligible(
  db: Queryable,
  params: {
    batchId: number;
    studentId: number;
    target: SubmissionTarget;
    lockRows?: boolean;
  },
): Promise<{ existing: ExistingSubmissionRef | null }> {
  const { batchId, studentId, target, lockRows = false } = params;
  const batchRes = await db.query<{
    id: number;
    status: BatchStatus;
    project_deadline: Date | string | null;
    project_mode: ProjectMode;
  }>(
    `SELECT b.id, b.status, b.project_deadline, p.project_mode
     FROM batches b
     JOIN programs p ON p.id = b.program_id
     WHERE b.id = $1`,
    [batchId],
  );
  const batch = batchRes.rows[0];
  if (!batch) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }

  await ensureStudentEnrolled(db, batchId, studentId);

  if (batch.status === "CLOSED") {
    throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed, so projects cannot be submitted.");
  }

  if (batch.project_deadline && Date.now() > new Date(batch.project_deadline).getTime()) {
    throw new ApiError(
      409,
      ErrorCode.PROJECT_DEADLINE_PASSED,
      "The project submission deadline has passed.",
      { project_deadline: toIso(batch.project_deadline) },
    );
  }

  if (target.kind === "TEAM" && !target.isSolo) {
    if (batch.project_mode === "SOLO") {
      throw new ApiError(
        400,
        ErrorCode.TEAM_CONSTRAINT_VIOLATION,
        "Team project submission is not permitted for a SOLO-only program.",
      );
    }
    if (target.leaderId !== studentId) {
      throw new ApiError(
        403,
        ErrorCode.FORBIDDEN,
        "Only the team leader can submit or resubmit a project on behalf of the team.",
      );
    }
  } else if (batch.project_mode === "TEAM") {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Solo project submission is not permitted for a TEAM-only program.",
    );
  }

  if (lockRows) {
    if (target.kind === "SOLO_REG") {
      await db.query(`SELECT id FROM project_solo_registrations WHERE id = $1 FOR UPDATE`, [
        target.soloRegistrationId,
      ]);
    } else {
      await db.query(`SELECT id FROM project_teams WHERE id = $1 FOR UPDATE`, [target.teamId]);
    }
  }

  const lockSql = lockRows ? " FOR UPDATE" : "";
  const existingRes =
    target.kind === "SOLO_REG"
      ? await db.query<ExistingSubmissionRef>(
          `SELECT id, COALESCE(version, 1)::int AS version, status, files_json
           FROM project_submissions
           WHERE solo_registration_id = $1 AND is_latest = TRUE
           ORDER BY COALESCE(version, 1) DESC, id DESC
           LIMIT 1${lockSql}`,
          [target.soloRegistrationId],
        )
      : await db.query<ExistingSubmissionRef>(
          `SELECT id, COALESCE(version, 1)::int AS version, status, files_json
           FROM project_submissions
           WHERE team_id = $1 AND is_latest = TRUE
           ORDER BY COALESCE(version, 1) DESC, id DESC
           LIMIT 1${lockSql}`,
          [target.teamId],
        );

  const existing = existingRes.rows[0] ?? null;
  if (existing) {
    if (existing.status === "APPROVED") {
      throw new ApiError(
        409,
        ErrorCode.PROJECT_ALREADY_APPROVED,
        "This project submission is already approved and cannot be resubmitted.",
      );
    }
    if (existing.status !== "NEEDS_CHANGES") {
      throw new ApiError(
        409,
        ErrorCode.RESUBMIT_NOT_ALLOWED,
        "Resubmission is allowed only after the trainer marks the previous submission as NEEDS_CHANGES.",
      );
    }
  }

  return { existing };
}

async function executeSubmission(params: {
  studentId: number;
  files: Express.Multer.File[];
  githubUrl?: string;
  notes?: string;
  resolveTarget: (client: Queryable) => Promise<{ batchId: number; target: SubmissionTarget }>;
}): Promise<{ submission: ProjectSubmissionDto; created: boolean }> {
  const { studentId, files, githubUrl, notes, resolveTarget } = params;
  const uploadedPaths = files.map((f) => f.path);
  const uploadedSupabaseKeys: string[] = [];

  try {
    const { normalizedUrl, parsedFiles } = validateSubmissionInput({ files, githubUrl });

    if (isSupabaseStorageEnabled() && parsedFiles.length > 0) {
      const fileByStoredName = new Map(files.map((f) => [path.basename(f.filename), f]));
      for (const parsed of parsedFiles) {
        const multerFile = fileByStoredName.get(parsed.stored_name);
        if (!multerFile) continue;
        const key = await uploadToSupabaseStorage(
          parsed.storage_path,
          multerFile.path,
          parsed.mime_type,
        );
        uploadedSupabaseKeys.push(key);
        parsed.storage_backend = "supabase";
      }
      cleanupDiskFiles(uploadedPaths);
    }

    const submission = await withTransaction(async (client) => {
      const { batchId, target } = await resolveTarget(client);
      const { existing } = await assertSubmissionDeadlineAndReviewEligible(client, {
        batchId,
        studentId,
        target,
        lockRows: true,
      });

      const nextVersion = existing ? Number(existing.version) + 1 : 1;
      if (existing) {
        await client.query(
          `UPDATE project_submissions
           SET is_latest = FALSE, updated_at = NOW()
           WHERE id = $1`,
          [existing.id],
        );
      }

      const insertRes = await client.query<{ id: number }>(
        `INSERT INTO project_submissions
           (batch_id, team_id, solo_registration_id, submitted_by, files_json, github_url, notes, status, version, is_latest)
         VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, 'SUBMITTED', $8, TRUE)
         RETURNING id`,
        [
          batchId,
          target.kind === "TEAM" ? target.teamId : null,
          target.kind === "SOLO_REG" ? target.soloRegistrationId : null,
          studentId,
          JSON.stringify(parsedFiles),
          normalizedUrl,
          notes ?? null,
          nextVersion,
        ],
      );

      return projectSubmissionService.getSubmissionByIdInDb(client, insertRes.rows[0].id);
    });

    return { submission, created: true };
  } catch (err) {
    cleanupDiskFiles(uploadedPaths);
    await deleteFromSupabaseStorage(uploadedSupabaseKeys);
    throw err;
  }
}

export async function authorizeTeamSubmissionActor(
  db: Queryable,
  params: { teamId: number; studentId: number; lockRow?: boolean; checkEligibility?: boolean },
): Promise<{ batchId: number; target: SubmissionTarget }> {
  const { teamId, studentId, lockRow = false, checkEligibility = false } = params;
  const teamRes = await db.query<{
    id: number;
    batch_id: number;
    leader_id: number;
    is_solo: boolean;
  }>(
    `SELECT id, batch_id, leader_id, is_solo
     FROM project_teams
     WHERE id = $1${lockRow ? " FOR UPDATE" : ""}`,
    [teamId],
  );
  const team = teamRes.rows[0];
  if (!team) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Project team not found.");
  }

  await ensureStudentEnrolled(db, team.batch_id, studentId);

  // Confirm active membership row in project_team_members AND active Team Leader role
  const memberRes = await db.query<{ id: number }>(
    `SELECT id
     FROM project_team_members
     WHERE team_id = $1 AND batch_id = $2 AND student_id = $3
     LIMIT 1`,
    [teamId, team.batch_id, studentId],
  );
  if (!memberRes.rows[0]) {
    throw new ApiError(403, ErrorCode.FORBIDDEN, "You are not an active member of this project team.");
  }

  if (team.leader_id !== studentId) {
    throw new ApiError(
      403,
      ErrorCode.FORBIDDEN,
      "Only the team leader can submit or resubmit a project on behalf of the team.",
    );
  }

  const resolved = {
    batchId: team.batch_id,
    target: {
      kind: "TEAM" as const,
      teamId: team.id,
      leaderId: team.leader_id,
      isSolo: Boolean(team.is_solo),
    },
  };
  if (checkEligibility) {
    await assertSubmissionDeadlineAndReviewEligible(db, { ...resolved, studentId });
  }
  return resolved;
}

export async function authorizeSoloSubmissionActor(
  db: Queryable,
  params: { batchId: number; studentId: number; checkEligibility?: boolean },
): Promise<{ batchId: number; target: SubmissionTarget }> {
  const { batchId, studentId, checkEligibility = false } = params;
  const batchExists = await db.query<{ id: number }>(`SELECT id FROM batches WHERE id = $1`, [batchId]);
  if (!batchExists.rows[0]) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }
  await ensureStudentEnrolled(db, batchId, studentId);

  const target = await resolveStudentSubmissionTarget(db, batchId, studentId);
  if (!target) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "You must register for solo participation before submitting a solo project.",
    );
  }
  if (target.kind === "TEAM" && !target.isSolo) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Team participants must submit using the team submission endpoint.",
    );
  }
  if (checkEligibility) {
    await assertSubmissionDeadlineAndReviewEligible(db, { batchId, studentId, target });
  }
  return { batchId, target };
}

export async function authorizeBatchSubmissionActor(
  db: Queryable,
  params: { batchId: number; studentId: number; checkEligibility?: boolean },
): Promise<{ batchId: number; target: SubmissionTarget }> {
  const { batchId, studentId, checkEligibility = false } = params;
  const batchExists = await db.query<{ id: number }>(`SELECT id FROM batches WHERE id = $1`, [batchId]);
  if (!batchExists.rows[0]) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }
  await ensureStudentEnrolled(db, batchId, studentId);

  const target = await resolveStudentSubmissionTarget(db, batchId, studentId);
  if (!target) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "You must register for solo participation or join/create a team before submitting a project.",
    );
  }
  if (target.kind === "TEAM" && !target.isSolo && target.leaderId !== studentId) {
    throw new ApiError(
      403,
      ErrorCode.FORBIDDEN,
      "Only the team leader can submit or resubmit a project on behalf of the team.",
    );
  }
  if (checkEligibility) {
    await assertSubmissionDeadlineAndReviewEligible(db, { batchId, studentId, target });
  }
  return { batchId, target };
}

export const projectSubmissionService = {
  async submitTeamProject(params: {
    teamId: number;
    studentId: number;
    files: Express.Multer.File[];
    githubUrl?: string;
    notes?: string;
  }): Promise<{ submission: ProjectSubmissionDto; created: boolean }> {
    const { teamId, studentId, files, githubUrl, notes } = params;
    return executeSubmission({
      studentId,
      files,
      githubUrl,
      notes,
      resolveTarget: (client) => authorizeTeamSubmissionActor(client, { teamId, studentId, lockRow: true }),
    });
  },

  async submitSoloProject(params: {
    batchId: number;
    studentId: number;
    files: Express.Multer.File[];
    githubUrl?: string;
    notes?: string;
  }): Promise<{ submission: ProjectSubmissionDto; created: boolean }> {
    const { batchId, studentId, files, githubUrl, notes } = params;
    return executeSubmission({
      studentId,
      files,
      githubUrl,
      notes,
      resolveTarget: (client) => authorizeSoloSubmissionActor(client, { batchId, studentId }),
    });
  },

  async submitProject(params: {
    batchId: number;
    studentId: number;
    files: Express.Multer.File[];
    githubUrl?: string;
    notes?: string;
  }): Promise<{ submission: ProjectSubmissionDto; created: boolean }> {
    const { batchId, studentId, files, githubUrl, notes } = params;
    return executeSubmission({
      studentId,
      files,
      githubUrl,
      notes,
      resolveTarget: (client) => authorizeBatchSubmissionActor(client, { batchId, studentId }),
    });
  },

  async getMySubmission(
    batchId: number,
    studentId: number,
  ): Promise<{
    batch_id: number;
    participation_mode: "TEAM" | "SOLO" | null;
    mode: "TEAM" | "SOLO" | null;
    team_code: string | null;
    deadline: string | null;
    can_submit: boolean;
    can_resubmit: boolean;
    reason: string | null;
    history: SubmissionVersionHistoryItem[];
    submission: (ProjectSubmissionDto & {
      submitted_by_name?: string | null;
    }) | null;
  }> {
    const db = getDb();
    const batchRes = await db.query<{
      id: number;
      status: BatchStatus;
      project_deadline: Date | string | null;
    }>(`SELECT id, status, project_deadline FROM batches WHERE id = $1`, [batchId]);
    const batch = batchRes.rows[0];
    if (!batch) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    }

    await ensureStudentEnrolled(db, batchId, studentId);

    const deadlineIso = toIso(batch.project_deadline);
    const deadlinePassed = Boolean(batch.project_deadline && Date.now() > new Date(batch.project_deadline).getTime());
    const batchClosed = batch.status === "CLOSED";

    const target = await resolveStudentSubmissionTarget(db, batchId, studentId);
    if (!target) {
      return {
        batch_id: batchId,
        participation_mode: null,
        mode: null,
        team_code: null,
        deadline: deadlineIso,
        can_submit: false,
        can_resubmit: false,
        reason: "Choose solo or create a team first.",
        history: [],
        submission: null,
      };
    }

    const rowRes =
      target.kind === "SOLO_REG"
        ? await db.query<{ id: number }>(
            `SELECT id
             FROM project_submissions
             WHERE solo_registration_id = $1 AND is_latest = TRUE
             ORDER BY COALESCE(version, 1) DESC, id DESC
             LIMIT 1`,
            [target.soloRegistrationId],
          )
        : await db.query<{ id: number }>(
            `SELECT id
             FROM project_submissions
             WHERE team_id = $1 AND is_latest = TRUE
             ORDER BY COALESCE(version, 1) DESC, id DESC
             LIMIT 1`,
            [target.teamId],
          );

    const mode: "TEAM" | "SOLO" =
      target.kind === "SOLO_REG" || target.isSolo ? "SOLO" : "TEAM";
    const teamCode =
      target.kind === "TEAM" && !target.isSolo
        ? ((
            await db.query<{ team_code: string }>(`SELECT team_code FROM project_teams WHERE id = $1`, [target.teamId])
          ).rows[0]?.team_code ?? null)
        : null;
    const submission = rowRes.rows[0] ? await this.getSubmissionByIdInDb(db, rowRes.rows[0].id) : null;
    const canAct = target.kind === "SOLO_REG" || target.isSolo || target.leaderId === studentId;

    let reason: string | null = null;
    if (!canAct) reason = "Only your Team Leader can submit.";
    else if (submission?.status === "APPROVED") reason = "Your project has been approved, so it's locked.";
    else if (deadlinePassed) reason = "The submission deadline has passed.";
    else if (batchClosed) reason = "This batch is closed.";
    else if (submission && submission.status !== "NEEDS_CHANGES") {
      reason = "You can resubmit only if your trainer asks for changes.";
    }

    const open = canAct && !deadlinePassed && !batchClosed;
    return {
      batch_id: batchId,
      participation_mode: mode,
      mode,
      team_code: teamCode,
      deadline: deadlineIso,
      can_submit: open && !submission,
      can_resubmit: open && submission?.status === "NEEDS_CHANGES",
      reason,
      history: submission?.history ?? [],
      submission,
    };
  },

  async listBatchSubmissions(batchId: number, actor: AuthUser, statusFilter?: string) {
    const db = getDb();
    const batchRes = await db.query<{ id: number; trainer_id: number }>(
      `SELECT id, trainer_id FROM batches WHERE id = $1`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    }
    if (actor.role === "TRAINER" && batch.trainer_id !== actor.id) {
      throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
    }

    const params: unknown[] = [batchId];
    let statusSql = "";
    if (statusFilter !== undefined && statusFilter.trim() !== "") {
      const normalized = statusFilter.trim().toUpperCase();
      if (!["SUBMITTED", "APPROVED", "NEEDS_CHANGES"].includes(normalized)) {
        throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid submission status filter.", {
          allowed: ["SUBMITTED", "APPROVED", "NEEDS_CHANGES"],
        });
      }
      params.push(normalized);
      statusSql = `AND ps.status = $${params.length}`;
    }

    const res = await db.query<{
      id: number;
      team_id: number | null;
      solo_registration_id: number | null;
      team_code: string | null;
      leader_name: string | null;
      student_name: string | null;
      files_json: StoredProjectFile[] | string;
      github_url: string | null;
      version: number;
      submitted_at: Date | string;
      status: "SUBMITTED" | "APPROVED" | "NEEDS_CHANGES";
      score: number | string | null;
    }>(
      `SELECT ps.id, ps.team_id, ps.solo_registration_id,
              pt.team_code,
              lu.full_name AS leader_name,
              su.full_name AS student_name,
              ps.files_json,
              ps.github_url,
              COALESCE(ps.version, 1)::int AS version,
              ps.submitted_at,
              ps.status,
              ps.score
       FROM project_submissions ps
       LEFT JOIN project_teams pt ON pt.id = ps.team_id
       LEFT JOIN users lu ON lu.id = pt.leader_id
       LEFT JOIN project_solo_registrations psr ON psr.id = ps.solo_registration_id
       LEFT JOIN users su ON su.id = psr.student_id
       WHERE COALESCE(ps.batch_id, pt.batch_id, psr.batch_id) = $1
         AND COALESCE(ps.is_latest, TRUE) = TRUE
         ${statusSql}
       ORDER BY ps.submitted_at DESC, ps.id DESC`,
      params,
    );

    return res.rows.map((r) => {
      const files = parseJsonArray<StoredProjectFile>(r.files_json);
      const primaryFile = files[0] ?? null;
      return {
        id: r.id,
        batch_id: batchId,
        team_id: r.team_id,
        solo_registration_id: r.solo_registration_id,
        kind: r.solo_registration_id ? ("SOLO" as const) : ("TEAM" as const),
        team_code: r.team_code ?? null,
        leader_name: r.team_id ? (r.leader_name ?? null) : null,
        student_name: r.solo_registration_id ? (r.student_name ?? null) : null,
        file_name: primaryFile?.original_name ?? null,
        file_url: primaryFile
          ? `/api/project-submissions/${r.id}/files/${encodeURIComponent(primaryFile.stored_name)}`
          : null,
        github_url: r.github_url ?? null,
        repo_url: r.github_url ?? null,
        version: Number(r.version ?? 1),
        submitted_at: toIso(r.submitted_at)!,
        status: r.status,
        score: r.score !== null && r.score !== undefined ? Number(r.score) : null,
      };
    });
  },

  async reviewSubmission(
    submissionId: number,
    actor: AuthUser,
    input: z.infer<typeof reviewSubmissionSchema>,
  ): Promise<ProjectSubmissionDto> {
    return withTransaction(async (client) => {
      const locked = await fetchSubmissionRowById(client, submissionId);
      if (!locked) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Project submission not found.");
      }
      const batchId = Number(locked.batch_id ?? locked.team_batch_id ?? locked.solo_batch_id);
      const batchRes = await client.query<{ trainer_id: number }>(`SELECT trainer_id FROM batches WHERE id = $1`, [
        batchId,
      ]);
      if (actor.role === "TRAINER" && batchRes.rows[0]?.trainer_id !== actor.id) {
        throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
      }

      await client.query(`SELECT id FROM project_submissions WHERE id = $1 FOR UPDATE`, [submissionId]);
      const fresh = (await fetchSubmissionRowById(client, submissionId))!;
      const currentVersion = Number(fresh.version ?? 1);
      if (!fresh.is_latest || (input.version !== undefined && input.version !== currentVersion)) {
        const latestRes = fresh.solo_registration_id
          ? await client.query<{ version: number }>(
              `SELECT COALESCE(MAX(version), 1)::int AS version FROM project_submissions WHERE solo_registration_id = $1`,
              [fresh.solo_registration_id],
            )
          : await client.query<{ version: number }>(
              `SELECT COALESCE(MAX(version), 1)::int AS version FROM project_submissions WHERE team_id = $1`,
              [fresh.team_id],
            );
        throw new ApiError(409, ErrorCode.NOT_LATEST_VERSION, "A newer version has been submitted.", {
          latest_version: Number(latestRes.rows[0]?.version ?? currentVersion),
        });
      }
      if (fresh.status === "APPROVED") {
        throw new ApiError(409, ErrorCode.PROJECT_ALREADY_APPROVED, "This submission is already approved.");
      }

      await client.query(
        `UPDATE project_submissions
         SET status = $1,
             score = $2,
             feedback = $3,
             reviewed_by = $4,
             reviewed_at = NOW(),
             updated_at = NOW()
         WHERE id = $5`,
        [input.status, input.score, input.feedback.trim() || null, actor.id, submissionId],
      );

      return this.getSubmissionByIdInDb(client, submissionId);
    });
  },

  async getSubmissionByIdInDb(db: Queryable, submissionId: number): Promise<ProjectSubmissionDto> {
    const row = (await fetchSubmissionRowById(db, submissionId))!;
    const dto = formatSubmissionRow(row);
    dto.history = await loadSubmissionHistory(db, {
      teamId: dto.team_id,
      soloRegistrationId: dto.solo_registration_id,
      beforeVersion: dto.version,
    });
    if (dto.solo_registration_id && row.solo_student_id) {
      const sRes = await db.query<{ id: number; full_name: string; email: string }>(
        `SELECT id, full_name, email FROM users WHERE id = $1`,
        [row.solo_student_id],
      );
      if (sRes.rows[0]) {
        dto.student = { student_id: sRes.rows[0].id, full_name: sRes.rows[0].full_name, email: sRes.rows[0].email };
      }
      dto.members = [];
      dto.leader = null;
    } else if (dto.team_id) {
      const mRes = await db.query<{ id: number; full_name: string; email: string }>(
        `SELECT u.id, u.full_name, u.email
         FROM project_team_members ptm
         JOIN users u ON u.id = ptm.student_id
         WHERE ptm.team_id = $1
         ORDER BY CASE WHEN u.id = $2 THEN 0 ELSE 1 END, u.full_name ASC`,
        [dto.team_id, row.team_leader_id ?? 0],
      );
      dto.members = mRes.rows.map((m) => ({
        student_id: m.id,
        full_name: m.full_name,
        email: m.email,
        role: m.id === row.team_leader_id ? "LEADER" : "MEMBER",
      }));
      const leaderRow = mRes.rows.find((m) => m.id === row.team_leader_id);
      dto.leader = leaderRow
        ? { student_id: leaderRow.id, full_name: leaderRow.full_name, email: leaderRow.email }
        : null;
      dto.student = null;
    }
    return dto;
  },

  async getSubmissionById(submissionId: number, actor: AuthUser): Promise<ProjectSubmissionDto> {
    const db = getDb();
    const row = await fetchSubmissionRowById(db, submissionId);
    if (!row) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Project submission not found.");
    }

    const dto = await this.getSubmissionByIdInDb(db, submissionId);

    if (actor.role === "SUPER_ADMIN") {
      return dto;
    }

    if (actor.role === "TRAINER") {
      const batchRes = await db.query<{ trainer_id: number }>(`SELECT trainer_id FROM batches WHERE id = $1`, [
        dto.batch_id,
      ]);
      if (!batchRes.rows[0] || batchRes.rows[0].trainer_id !== actor.id) {
        throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
      }
      return dto;
    }

    // Student authorization: must own the solo registration or belong to the team in this batch
    if (dto.solo_registration_id) {
      const ownerRes = await db.query<{ id: number }>(
        `SELECT id FROM project_solo_registrations WHERE id = $1 AND student_id = $2`,
        [dto.solo_registration_id, actor.id],
      );
      if (!ownerRes.rows[0]) {
        throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to this submission.");
      }
      await ensureStudentEnrolled(db, dto.batch_id, actor.id);
      return dto;
    }

    const memberRes = await db.query<{ id: number }>(
      `SELECT pt.id
       FROM project_teams pt
       LEFT JOIN project_team_members ptm ON ptm.team_id = pt.id
       WHERE pt.id = $1 AND (ptm.student_id = $2 OR pt.leader_id = $2)
       LIMIT 1`,
      [dto.team_id, actor.id],
    );
    if (!memberRes.rows[0]) {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to this submission.");
    }
    await ensureStudentEnrolled(db, dto.batch_id, actor.id);
    return dto;
  },

  async getSubmissionFile(
    submissionId: number,
    storedName: string,
    actor: AuthUser,
  ): Promise<{ filePath?: string; buffer?: Buffer; downloadName: string; mimeType: string }> {
    const dto = await this.getSubmissionById(submissionId, actor);
    const safeStored = path.basename(storedName);
    const match = dto.files.find((f) => f.stored_name === safeStored);
    if (!match) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Requested submission file not found.");
    }

    const downloadName = match.original_name;
    const mimeType = match.mime_type || "application/octet-stream";

    if (match.storage_backend === "supabase") {
      const buffer = await downloadFromSupabaseStorage(match.storage_path || `projects/${safeStored}`);
      if (!buffer) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Uploaded file could not be found in storage.");
      }
      return { buffer, downloadName, mimeType };
    }

    const resolvedDir = path.resolve(env.PROJECTS_DIR);
    const resolvedFile = path.resolve(resolvedDir, safeStored);
    if (!resolvedFile.startsWith(`${resolvedDir}${path.sep}`)) {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "Invalid file path.");
    }
    if (!fs.existsSync(resolvedFile)) {
      if (isSupabaseStorageEnabled()) {
        const buffer = await downloadFromSupabaseStorage(match.storage_path || `projects/${safeStored}`);
        if (buffer) return { buffer, downloadName, mimeType };
      }
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Uploaded file could not be found on disk.");
    }

    return {
      filePath: resolvedFile,
      downloadName,
      mimeType,
    };
  },
};
