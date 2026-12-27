import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam, parseOptionalIdQuery } from "../middleware/validate.js";
import {
  adminOpsService,
  createAnnouncementSchema,
  liveSessionSchema,
} from "../services/adminOpsService.js";
import { listAuditLogs } from "../services/auditLogService.js";
import { sendSuccess } from "../types/api.js";

export const adminOpsRouter = Router();

adminOpsRouter.use(requireAuth);

const handleDashboardOverview = asyncHandler(async (_req, res) => {
  const overview = await adminOpsService.getDashboardOverview();
  return sendSuccess(res, overview);
});

adminOpsRouter.get("/admin/dashboard", requireRole("SUPER_ADMIN"), handleDashboardOverview);
adminOpsRouter.get("/admin/dashboard/overview", requireRole("SUPER_ADMIN"), handleDashboardOverview);

// Module H: Reports & CSV Export
adminOpsRouter.get(
  "/admin/reports",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const programId = parseOptionalIdQuery(req.query.program_id, "program_id");
    const institutionId = parseOptionalIdQuery(req.query.institution_id, "institution_id");
    const report = await adminOpsService.getReports({ program_id: programId, institution_id: institutionId });
    return sendSuccess(res, report);
  }),
);

adminOpsRouter.get(
  "/admin/reports/export.csv",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const programId = parseOptionalIdQuery(req.query.program_id, "program_id");
    const institutionId = parseOptionalIdQuery(req.query.institution_id, "institution_id");
    const csv = await adminOpsService.exportReportsCsv({ program_id: programId, institution_id: institutionId });
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", 'attachment; filename="edunet-sponsor-report.csv"');
    res.setHeader("Cache-Control", "no-store");
    return res.send(csv);
  }),
);

// Module I: Admin Requests, Announcements & Messages
adminOpsRouter.get(
  "/admin/requests",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : undefined;
    const requests = await adminOpsService.listRequests(status);
    return sendSuccess(res, requests);
  }),
);

adminOpsRouter.post(
  "/admin/requests/:id/approve",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "request ID");
    const body = z.object({ decision_note: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const decided = await adminOpsService.decideRequest(id, "APPROVED", req.user!.id, body.decision_note);
    return sendSuccess(res, decided);
  }),
);

adminOpsRouter.post(
  "/admin/requests/:id/reject",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "request ID");
    const body = z.object({ decision_note: z.string().trim().min(1, "Provide a reason for rejection").max(500) }).parse(req.body ?? {});
    const decided = await adminOpsService.decideRequest(id, "REJECTED", req.user!.id, body.decision_note);
    return sendSuccess(res, decided);
  }),
);

adminOpsRouter.post(
  "/announcements",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const body = createAnnouncementSchema.parse(req.body);
    const result = await adminOpsService.createAnnouncement(req.user!.id, body);
    return sendSuccess(res, result, 201);
  }),
);

adminOpsRouter.get(
  "/admin/messages",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (_req, res) => {
    const messages = await adminOpsService.listMessages();
    return sendSuccess(res, messages);
  }),
);

adminOpsRouter.get(
  "/admin/audit-logs",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const entityType = typeof req.query.entity_type === "string" ? req.query.entity_type : undefined;
    const entityId = typeof req.query.entity_id === "string" ? req.query.entity_id : undefined;
    const logs = await listAuditLogs({ entity_type: entityType, entity_id: entityId });
    return sendSuccess(res, logs);
  }),
);

// Live classes (Super Admin + Batch Trainer + Enrolled Students read)
adminOpsRouter.get(
  "/batches/:id/live-sessions",
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const sessions = await adminOpsService.listLiveSessions(batchId, req.user!);
    return sendSuccess(res, sessions);
  }),
);

adminOpsRouter.post(
  "/batches/:id/live-sessions",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = liveSessionSchema.parse(req.body);
    const session = await adminOpsService.createLiveSession(batchId, body, req.user!);
    return sendSuccess(res, session, 201);
  }),
);

adminOpsRouter.delete(
  "/live-sessions/:sessionId",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const sessionId = parseIdParam(req.params.sessionId, "session ID");
    await adminOpsService.deleteLiveSession(sessionId, req.user!);
    return sendSuccess(res, { deleted: true, id: sessionId });
  }),
);
