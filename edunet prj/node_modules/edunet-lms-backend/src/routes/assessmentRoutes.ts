import { Router } from "express";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { studentCsvUpload } from "../middleware/upload.js";
import { parseIdParam } from "../middleware/validate.js";
import {
  assessmentService,
  questionInputSchema,
  testInputSchema,
  updateQuestionSchema,
  updateTestSchema,
} from "../services/assessmentService.js";
import {
  batchAssessmentService,
  createBatchTestSchema,
  saveAnswersSchema,
  submitAnswersSchema,
} from "../services/batchAssessmentService.js";
import { ApiError, ErrorCode, sendSuccess } from "../types/api.js";

export const assessmentRouter = Router();

assessmentRouter.use(requireAuth);

// Course Question Bank (Super Admin)
assessmentRouter.get(
  "/courses/:id/questions",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const moduleId = req.query.module_id ? parseIdParam(String(req.query.module_id), "module_id") : undefined;
    const questions = await assessmentService.listQuestions(courseId, moduleId);
    return sendSuccess(res, questions);
  }),
);

assessmentRouter.post(
  "/courses/:id/questions",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const body = questionInputSchema.parse(req.body);
    const question = await assessmentService.createQuestion(courseId, body);
    return sendSuccess(res, question, 201);
  }),
);

assessmentRouter.patch(
  "/courses/:id/questions/:questionId",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const questionId = parseIdParam(req.params.questionId, "question ID");
    const body = updateQuestionSchema.parse(req.body);
    const question = await assessmentService.updateQuestion(courseId, questionId, body);
    return sendSuccess(res, question);
  }),
);

assessmentRouter.post(
  "/courses/:id/questions/import",
  requireRole("SUPER_ADMIN"),
  studentCsvUpload.single("file"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    if (!req.file) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Upload a CSV file using form field 'file'.");
    }
    const result = await assessmentService.importQuestionsCsv(courseId, req.file.path);
    return sendSuccess(res, result, 201);
  }),
);

// Trainer-flagged questions queue
assessmentRouter.get(
  "/admin/question-flags",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === "string" ? req.query.status.toUpperCase() : undefined;
    const flags = await assessmentService.listQuestionFlags(status);
    return sendSuccess(res, flags);
  }),
);

assessmentRouter.patch(
  "/admin/question-flags/:id/resolve",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "flag ID");
    const body = z.object({ resolution_note: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const flag = await assessmentService.resolveQuestionFlag(id, req.user!.id, body.resolution_note);
    return sendSuccess(res, flag);
  }),
);

// Course Tests (Super Admin)
assessmentRouter.get(
  "/courses/:id/tests",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const tests = await assessmentService.listTests(courseId);
    return sendSuccess(res, tests);
  }),
);

assessmentRouter.post(
  "/courses/:id/tests",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const body = testInputSchema.parse(req.body);
    const test = await assessmentService.createTest(courseId, body);
    return sendSuccess(res, test, 201);
  }),
);

assessmentRouter.patch(
  "/courses/:id/tests/:testId",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const testId = parseIdParam(req.params.testId, "test ID");
    const body = updateTestSchema.parse(req.body);
    const test = await assessmentService.updateTest(courseId, testId, body);
    return sendSuccess(res, test);
  }),
);

assessmentRouter.patch(
  "/tests/:id/status",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const testId = parseIdParam(req.params.id, "test ID");
    const body = z.object({ status: z.enum(["DRAFT", "READY"]) }).parse(req.body);
    const test = await assessmentService.setTestStatus(testId, body.status);
    return sendSuccess(res, test);
  }),
);

// Schedule a READY test onto a batch
assessmentRouter.post(
  "/batches/:id/test-schedules",
  requireRole("SUPER_ADMIN", "TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = z
      .object({
        test_id: z.coerce.number().int().positive(),
        open_at: z.string().datetime(),
        close_at: z.string().datetime(),
      })
      .refine((v) => new Date(v.close_at) > new Date(v.open_at), {
        message: "close_at must be after open_at",
      })
      .parse(req.body);
    const schedule = await assessmentService.scheduleTestForBatch(
      batchId,
      body.test_id,
      body.open_at,
      body.close_at,
      req.user!,
    );
    return sendSuccess(res, schedule, 201);
  }),
);

// ---------------- Epic 3 Batch Assessments (Trainer: ELAM-191, 193) ----------------
assessmentRouter.get(
  "/batches/:id/tests",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const tests = await batchAssessmentService.listBatchTests(batchId, req.user!.id);
    return sendSuccess(res, tests);
  }),
);

assessmentRouter.post(
  "/batches/:id/tests",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = createBatchTestSchema.parse(req.body);
    const test = await batchAssessmentService.createBatchTest(batchId, req.user!.id, body);
    return sendSuccess(res, test, 201);
  }),
);

assessmentRouter.patch(
  "/tests/:id/publish",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const testId = parseIdParam(req.params.id, "test ID");
    const test = await batchAssessmentService.publishBatchTest(testId, req.user!.id);
    return sendSuccess(res, test);
  }),
);

assessmentRouter.get(
  "/trainer/tests/:id/results",
  requireRole("TRAINER"),
  asyncHandler(async (req, res) => {
    const testId = parseIdParam(req.params.id, "test ID");
    const results = await batchAssessmentService.getTrainerTestResults(testId, req.user!.id);
    return sendSuccess(res, results);
  }),
);

// ---------------- Epic 3 Batch Assessments (Student: ELAM-192, 193, 194, 195, 196) ----------------
assessmentRouter.get(
  "/student/tests",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const tests = await batchAssessmentService.listStudentTests(req.user!.id);
    return sendSuccess(res, tests);
  }),
);

assessmentRouter.get(
  "/student/tests/:id",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const testId = parseIdParam(req.params.id, "test ID");
    const test = await batchAssessmentService.getStudentTest(testId, req.user!.id);
    return sendSuccess(res, test);
  }),
);

assessmentRouter.post(
  "/tests/:id/start",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const testId = parseIdParam(req.params.id, "test ID");
    const attempt = await batchAssessmentService.startAttempt(testId, req.user!.id);
    return sendSuccess(res, attempt, 201);
  }),
);

assessmentRouter.get(
  "/test-attempts/:id",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const attemptId = parseIdParam(req.params.id, "attempt ID");
    const attempt = await batchAssessmentService.getAttempt(attemptId, req.user!.id);
    return sendSuccess(res, attempt);
  }),
);

assessmentRouter.patch(
  "/test-attempts/:id/autosave",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const attemptId = parseIdParam(req.params.id, "attempt ID");
    const body = saveAnswersSchema.parse(req.body);
    const result = await batchAssessmentService.autosaveAttempt(attemptId, req.user!.id, body);
    return sendSuccess(res, result);
  }),
);

assessmentRouter.post(
  "/test-attempts/:id/submit",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const attemptId = parseIdParam(req.params.id, "attempt ID");
    const body = submitAnswersSchema.parse(req.body ?? {});
    const result = await batchAssessmentService.submitAttempt(attemptId, req.user!.id, body);
    return sendSuccess(res, result);
  }),
);

assessmentRouter.get(
  "/student/tests/:id/results",
  requireRole("STUDENT"),
  asyncHandler(async (req, res) => {
    const testId = parseIdParam(req.params.id, "test ID");
    const results = await batchAssessmentService.getStudentTestResults(testId, req.user!.id);
    return sendSuccess(res, results);
  }),
);
