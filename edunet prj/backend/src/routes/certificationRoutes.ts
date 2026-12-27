import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam } from "../middleware/validate.js";
import { certificationService } from "../services/certificationService.js";
import { ApiError, ErrorCode, sendSuccess } from "../types/api.js";

export const publicVerifyRouter = Router();

// Unauthenticated QR verification endpoint (minimal data only)
publicVerifyRouter.get("/verify", (_req, _res, next) => {
  next(new ApiError(400, ErrorCode.VALIDATION_ERROR, "Certificate UID is required."));
});

publicVerifyRouter.get(
  "/verify/:certificateUid",
  asyncHandler(async (req, res) => {
    const data = await certificationService.verifyPublicCertificate(String(req.params.certificateUid));
    return sendSuccess(res, data);
  }),
);

export const certificationRouter = Router();

certificationRouter.use(requireAuth);

certificationRouter.get(
  "/batches/:id/close-preview",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const preview = await certificationService.getClosePreview(batchId);
    return sendSuccess(res, preview);
  }),
);

const handleCloseBatch = asyncHandler(async (req, res) => {
  const batchId = parseIdParam(req.params.id, "batch ID");
  const summary = await certificationService.closeBatch(batchId);
  return sendSuccess(res, summary);
});

certificationRouter.post("/batches/:id/close", requireRole("SUPER_ADMIN"), handleCloseBatch);
certificationRouter.post("/admin/batches/:id/close", requireRole("SUPER_ADMIN"), handleCloseBatch);

certificationRouter.get(
  "/admin/batches/:id/eligibility",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const eligibility = await certificationService.getAdminBatchEligibility(batchId);
    return sendSuccess(res, eligibility);
  }),
);

certificationRouter.get(
  "/batches/:id/certificates",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const summary = await certificationService.getBatchCertificates(batchId);
    return sendSuccess(res, summary);
  }),
);

const handleGenerateCertificates = asyncHandler(async (req, res) => {
  const batchId = parseIdParam(req.params.id, "batch ID");
  const summary = await certificationService.generateCertificates(batchId);
  return sendSuccess(res, summary);
});

certificationRouter.post(
  "/batches/:id/certificates/generate",
  requireRole("SUPER_ADMIN"),
  handleGenerateCertificates,
);

certificationRouter.post(
  "/batches/:id/retry-certification",
  requireRole("SUPER_ADMIN"),
  handleGenerateCertificates,
);

certificationRouter.get(
  "/student/batches/:id/certificate-status",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const status = await certificationService.getStudentCertificateStatus(batchId, req.user!.id);
    return sendSuccess(res, status);
  }),
);

certificationRouter.get(
  "/student/batches/:id/certificate",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const { filePath, pdf, filename } = await certificationService.getStudentCertificatePdf(batchId, req.user!.id);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `attachment; filename="${filename.replace(/["\r\n]/g, "_")}"`);
    if (filePath) {
      return res.sendFile(filePath);
    }
    return res.send(pdf);
  }),
);
