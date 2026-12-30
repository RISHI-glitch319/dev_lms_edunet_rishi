import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam } from "../middleware/validate.js";
import {
  createSessionSchema,
  createTrainerQuestionSchema,
  learningService,
  saveAttendanceSchema,
  updateTrainerQuestionSchema,
} from "../services/learningService.js";
import { sendSuccess } from "../types/api.js";

export const learningRouter = Router();

learningRouter.use(requireAuth);

// ---------------- Trainer Workspace (Epic 3) ----------------
learningRouter.get(
  "/trainer/batches",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batches = await learningService.listTrainerBatches(req.user!.id);
    return sendSuccess(res, batches);
  }),
);

learningRouter.get(
  "/trainer/dashboard/summary",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const summary = await learningService.getTrainerSummary(req.user!.id);
    return sendSuccess(res, summary);
  }),
);

learningRouter.get(
  "/batches/:id/attendance",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const sessions = await learningService.listAttendanceSessions(batchId, req.user!.id);
    return sendSuccess(res, sessions);
  }),
);

learningRouter.post(
  "/batches/:id/attendance",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = createSessionSchema.parse(req.body);
    const session = await learningService.createAttendanceSession(batchId, req.user!.id, body);
    return sendSuccess(res, session, 201);
  }),
);

learningRouter.get(
  "/attendance-sessions/:id",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const sessionId = parseIdParam(req.params.id, "session ID");
    const detail = await learningService.getAttendanceSession(sessionId, req.user!.id);
    return sendSuccess(res, detail);
  }),
);

learningRouter.put(
  "/attendance-sessions/:id",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const sessionId = parseIdParam(req.params.id, "session ID");
    const body = saveAttendanceSchema.parse(req.body);
    const detail = await learningService.saveAttendanceSession(sessionId, req.user!.id, body);
    return sendSuccess(res, detail);
  }),
);

learningRouter.get(
  "/batches/:id/attendance-summary",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const summary = await learningService.getBatchAttendanceSummary(batchId, req.user!.id);
    return sendSuccess(res, summary);
  }),
);

learningRouter.get(
  "/batches/:id/questions",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const questions = await learningService.listBatchQuestions(batchId, req.user!.id);
    return sendSuccess(res, questions);
  }),
);

learningRouter.post(
  "/batches/:id/questions",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = createTrainerQuestionSchema.parse(req.body);
    const question = await learningService.createBatchQuestion(batchId, req.user!.id, body);
    return sendSuccess(res, question, 201);
  }),
);

learningRouter.put(
  "/batches/:id/questions/:questionId",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const questionId = parseIdParam(req.params.questionId, "question ID");
    const body = createTrainerQuestionSchema.parse(req.body);
    const question = await learningService.updateBatchQuestion(batchId, questionId, req.user!.id, body);
    return sendSuccess(res, question);
  }),
);

learningRouter.patch(
  "/batches/:id/questions/:questionId",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const questionId = parseIdParam(req.params.questionId, "question ID");
    const body = updateTrainerQuestionSchema.parse(req.body);
    const question = await learningService.updateBatchQuestion(batchId, questionId, req.user!.id, body);
    return sendSuccess(res, question);
  }),
);

learningRouter.delete(
  "/batches/:id/questions/:questionId",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const questionId = parseIdParam(req.params.questionId, "question ID");
    const result = await learningService.deleteBatchQuestion(batchId, questionId, req.user!.id);
    return sendSuccess(res, result);
  }),
);

// ---------------- Student Learning Workspace (Epic 3) ----------------
learningRouter.get(
  "/student/enrollments",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const enrollments = await learningService.listStudentEnrollments(req.user!.id);
    return sendSuccess(res, enrollments);
  }),
);

learningRouter.get(
  "/student/dashboard/summary",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const summary = await learningService.getStudentSummary(req.user!.id);
    return sendSuccess(res, summary);
  }),
);

learningRouter.get(
  "/student/batches/:id/course",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const host = req.get("host");
    const originBaseUrl =
      req.headers.origin && host ? `${req.protocol}://${host}` : "";
    const course = await learningService.getStudentBatchCourse(batchId, req.user!.id, originBaseUrl);
    return sendSuccess(res, course);
  }),
);

learningRouter.post(
  "/student/modules/:id/complete",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const moduleId = parseIdParam(req.params.id, "module ID");
    const body = z
      .object({ batch_id: z.coerce.number().int().positive().optional() })
      .parse(req.body ?? {});
    const result = await learningService.completeStudentModule(moduleId, req.user!.id, body.batch_id);
    return sendSuccess(res, result);
  }),
);

learningRouter.get(
  "/student/batches/:id/attendance-summary",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const summary = await learningService.getStudentAttendanceSummary(batchId, req.user!.id);
    return sendSuccess(res, summary);
  }),
);
