import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam } from "../middleware/validate.js";
import { createTeamSchema, projectTeamService } from "../services/projectTeamService.js";
import { sendSuccess } from "../types/api.js";

export const projectTeamRouter = Router();

projectTeamRouter.use(requireAuth);

projectTeamRouter.get(
  "/batches/:id/my-team",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const result = await projectTeamService.getMyParticipation(batchId, req.user!.id);
    return sendSuccess(res, result);
  }),
);

projectTeamRouter.get(
  "/batches/:id/available-students",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const rawSearch =
      typeof req.query.q === "string"
        ? req.query.q
        : typeof req.query.search === "string"
          ? req.query.search
          : undefined;
    const students = await projectTeamService.listAvailableStudents(batchId, req.user!.id, rawSearch);
    return sendSuccess(res, students);
  }),
);

projectTeamRouter.post(
  "/batches/:id/solo",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const solo = await projectTeamService.registerSolo(batchId, req.user!.id);
    return sendSuccess(res, solo, 201);
  }),
);

projectTeamRouter.post(
  "/batches/:id/teams",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = createTeamSchema.parse(req.body);
    const team = await projectTeamService.createTeam(batchId, req.user!.id, body);
    return sendSuccess(res, team, 201);
  }),
);

projectTeamRouter.delete(
  "/teams/:id/members/:studentId",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const teamId = parseIdParam(req.params.id, "team ID");
    const studentId = parseIdParam(req.params.studentId, "student ID");
    const team = await projectTeamService.removeMember(teamId, studentId, req.user!.id);
    return sendSuccess(res, team);
  }),
);
