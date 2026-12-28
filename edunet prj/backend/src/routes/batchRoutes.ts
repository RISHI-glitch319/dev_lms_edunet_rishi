import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { studentCsvUpload } from "../middleware/upload.js";
import { parseIdParam, parseOptionalIdQuery } from "../middleware/validate.js";
import {
  batchService,
  createBatchSchema,
  updateBatchSchema,
  updateProjectConfigSchema,
} from "../services/batchService.js";
import { buildStudentImportTemplateCsv, importService } from "../services/importService.js";
import { ApiError, ErrorCode, sendSuccess } from "../types/api.js";

export const batchRouter = Router();

batchRouter.use(requireAuth);

// Downloadable CSV template (matches "Template" button on Batch detail screen)
batchRouter.get(
  "/import-template",
  requireRole("SUPER_ADMIN"),
  (_req, res) => {
    const csv = buildStudentImportTemplateCsv();
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="student-import-template.csv"');
    return res.send(csv);
  },
);

batchRouter.get(
  "/",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const programId = parseOptionalIdQuery(req.query.program_id, "program_id");
    const institutionId = parseOptionalIdQuery(req.query.institution_id, "institution_id");
    const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : undefined;

    const batches = await batchService.list(req.user!, {
      program_id: programId,
      institution_id: institutionId,
      status,
    });
    return sendSuccess(res, batches);
  }),
);

batchRouter.get(
  "/:id/users",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    const roster = await batchService.getBatchUsers(id);
    return sendSuccess(res, roster);
  }),
);

batchRouter.get(
  "/:id/roster",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    const roster = await batchService.getRoster(id);
    return sendSuccess(res, roster);
  }),
);

batchRouter.get(
  "/:id",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    const batch = await batchService.getById(id, req.user!);
    const latestImport =
      req.user!.role === "SUPER_ADMIN" ? await importService.getLatestJob(id) : null;
    return sendSuccess(res, { ...batch, latest_import: latestImport });
  }),
);

batchRouter.post(
  "/",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const body = createBatchSchema.parse(req.body);
    const batch = await batchService.create(body);
    return sendSuccess(res, batch, 201);
  }),
);

const handleUpdateBatch = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "batch ID");
  const body = updateBatchSchema.parse(req.body);
  const batch = await batchService.update(id, body, req.user!);
  return sendSuccess(res, batch);
});

batchRouter.put("/:id", requireRole("SUPER_ADMIN"), handleUpdateBatch);
batchRouter.patch("/:id", requireRole("SUPER_ADMIN"), handleUpdateBatch);

batchRouter.patch(
  "/:id/project-config",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    const body = updateProjectConfigSchema.parse(req.body);
    const updated = await batchService.updateProjectConfig(id, req.user!, body);
    return sendSuccess(res, updated);
  }),
);

batchRouter.delete(
  "/:id",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    await batchService.remove(id);
    return sendSuccess(res, { deleted: true, id });
  }),
);

batchRouter.get(
  "/:id/students",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    const students = await batchService.listStudents(id, req.user!);
    return sendSuccess(res, students);
  }),
);

// F6 — CSV student import (accepts field name `file`)
batchRouter.post(
  "/:id/import-students",
  requireRole("SUPER_ADMIN"),
  studentCsvUpload.single("file"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "batch ID");
    if (!req.file) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Upload a CSV file using form field 'file'.");
    }
    const result = await importService.processCsv(id, req.user!.id, req.file);
    return sendSuccess(res, result, 201);
  }),
);

// Download generated error CSV for an import job (supports optional .csv suffix)
const handleDownloadImportErrors = asyncHandler(async (req, res) => {
  const batchId = parseIdParam(req.params.id, "batch ID");
  const jobId = String(req.params.jobId ?? "").replace(/\.csv$/i, "").trim();
  if (!jobId) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Invalid job ID.");
  }
  const { filePath, buffer, downloadName } = await importService.getErrorCsvFile(batchId, jobId);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="${downloadName.replace(/["\r\n]/g, "_")}"`,
  );
  if (buffer) return res.send(buffer);
  return res.sendFile(filePath!);
});

batchRouter.get("/:id/import-errors/:jobId.csv", requireRole("SUPER_ADMIN"), handleDownloadImportErrors);
batchRouter.get("/:id/import-errors/:jobId", requireRole("SUPER_ADMIN"), handleDownloadImportErrors);
