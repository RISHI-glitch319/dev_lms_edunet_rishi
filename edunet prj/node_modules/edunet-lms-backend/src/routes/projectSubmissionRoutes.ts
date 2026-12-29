import { Router, type RequestHandler } from "express";
import { getDb } from "../db/pool.js";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { projectSubmissionUpload } from "../middleware/upload.js";
import { parseIdParam } from "../middleware/validate.js";
import {
  authorizeBatchSubmissionActor,
  authorizeSoloSubmissionActor,
  authorizeTeamSubmissionActor,
  cleanupDiskFiles,
  projectSubmissionService,
  reviewSubmissionSchema,
  submitProjectBodySchema,
} from "../services/projectSubmissionService.js";
import { sendSuccess } from "../types/api.js";

export const projectSubmissionRouter = Router();

projectSubmissionRouter.use(requireAuth);

const uploadProjectFields = projectSubmissionUpload.fields([
  { name: "file", maxCount: 5 },
  { name: "files", maxCount: 5 },
]);

const collectMulterFiles = (
  reqFiles: Express.Multer.File[] | Record<string, Express.Multer.File[]> | undefined,
): Express.Multer.File[] => {
  if (!reqFiles) return [];
  if (Array.isArray(reqFiles)) return reqFiles;
  return [...(reqFiles.file ?? []), ...(reqFiles.files ?? [])];
};

const handleProjectUpload: RequestHandler = (req, res, next) => {
  uploadProjectFields(req, res, (err) => {
    if (err) {
      cleanupDiskFiles(collectMulterFiles(req.files).map((f) => f.path));
      return next(err);
    }
    next();
  });
};

const handleSubmitProject = asyncHandler(async (req, res) => {
  const files = collectMulterFiles(req.files);
  try {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = submitProjectBodySchema.parse(req.body ?? {});
    const { submission, created } = await projectSubmissionService.submitProject({
      batchId,
      studentId: req.user!.id,
      files,
      githubUrl: body.github_url,
      notes: body.notes,
    });
    return sendSuccess(res, submission, created ? 201 : 200);
  } catch (err) {
    cleanupDiskFiles(files.map((f) => f.path));
    throw err;
  }
});

const handleSubmitTeamProject = asyncHandler(async (req, res) => {
  const files = collectMulterFiles(req.files);
  try {
    const teamId = parseIdParam(req.params.id, "team ID");
    const body = submitProjectBodySchema.parse(req.body ?? {});
    const { submission, created } = await projectSubmissionService.submitTeamProject({
      teamId,
      studentId: req.user!.id,
      files,
      githubUrl: body.github_url,
      notes: body.notes,
    });
    return sendSuccess(res, submission, created ? 201 : 200);
  } catch (err) {
    cleanupDiskFiles(files.map((f) => f.path));
    throw err;
  }
});

const handleSubmitSoloProject = asyncHandler(async (req, res) => {
  const files = collectMulterFiles(req.files);
  try {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const body = submitProjectBodySchema.parse(req.body ?? {});
    const { submission, created } = await projectSubmissionService.submitSoloProject({
      batchId,
      studentId: req.user!.id,
      files,
      githubUrl: body.github_url,
      notes: body.notes,
    });
    return sendSuccess(res, submission, created ? 201 : 200);
  } catch (err) {
    cleanupDiskFiles(files.map((f) => f.path));
    throw err;
  }
});

const preAuthorizeTeamSubmit = asyncHandler(async (req, _res, next) => {
  const teamId = parseIdParam(req.params.id, "team ID");
  await authorizeTeamSubmissionActor(getDb(), {
    teamId,
    studentId: req.user!.id,
    checkEligibility: true,
  });
  next();
});

const preAuthorizeSoloSubmit = asyncHandler(async (req, _res, next) => {
  const batchId = parseIdParam(req.params.id, "batch ID");
  await authorizeSoloSubmissionActor(getDb(), {
    batchId,
    studentId: req.user!.id,
    checkEligibility: true,
  });
  next();
});

const preAuthorizeBatchSubmit = asyncHandler(async (req, _res, next) => {
  const batchId = parseIdParam(req.params.id, "batch ID");
  await authorizeBatchSubmissionActor(getDb(), {
    batchId,
    studentId: req.user!.id,
    checkEligibility: true,
  });
  next();
});

projectSubmissionRouter.post(
  "/teams/:id/submit",
  requireRole("STUDENT"),
  preAuthorizeTeamSubmit,
  handleProjectUpload,
  handleSubmitTeamProject,
);

projectSubmissionRouter.post(
  "/batches/:id/project/submit",
  requireRole("STUDENT"),
  preAuthorizeSoloSubmit,
  handleProjectUpload,
  handleSubmitSoloProject,
);

projectSubmissionRouter.post(
  "/batches/:id/project-submissions",
  requireRole("STUDENT"),
  preAuthorizeBatchSubmit,
  handleProjectUpload,
  handleSubmitProject,
);

projectSubmissionRouter.post(
  "/batches/:id/projects/submit",
  requireRole("STUDENT"),
  preAuthorizeBatchSubmit,
  handleProjectUpload,
  handleSubmitProject,
);

const handleGetMyProjectSubmission = asyncHandler(async (req, res) => {
  const batchId = parseIdParam(req.params.id, "batch ID");
  const result = await projectSubmissionService.getMySubmission(batchId, req.user!.id);
  return sendSuccess(res, result);
});

projectSubmissionRouter.get(
  "/batches/:id/my-submission",
  requireRole("STUDENT"),
  handleGetMyProjectSubmission,
);

projectSubmissionRouter.get(
  "/batches/:id/project-submissions/me",
  requireRole("STUDENT"),
  handleGetMyProjectSubmission,
);

projectSubmissionRouter.get(
  "/batches/:id/my-project",
  requireRole("STUDENT"),
  handleGetMyProjectSubmission,
);

projectSubmissionRouter.get(
  "/batches/:id/project-submissions",
  requireRole("TRAINER", "SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const batchId = parseIdParam(req.params.id, "batch ID");
    const status = typeof req.query.status === "string" ? req.query.status : undefined;
    const list = await projectSubmissionService.listBatchSubmissions(batchId, req.user!, status);
    return sendSuccess(res, list);
  }),
);

projectSubmissionRouter.post(
  "/project-submissions/:submissionId/review",
  requireRole("TRAINER", "SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const submissionId = parseIdParam(req.params.submissionId, "submission ID");
    const body = reviewSubmissionSchema.parse(req.body ?? {});
    const reviewed = await projectSubmissionService.reviewSubmission(submissionId, req.user!, body);
    return sendSuccess(res, reviewed);
  }),
);

projectSubmissionRouter.get(
  "/project-submissions/:submissionId",
  requireRole("STUDENT", "TRAINER", "SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const submissionId = parseIdParam(req.params.submissionId, "submission ID");
    const submission = await projectSubmissionService.getSubmissionById(submissionId, req.user!);
    return sendSuccess(res, submission);
  }),
);

projectSubmissionRouter.get(
  "/project-submissions/:submissionId/files/:filename",
  requireRole("STUDENT", "TRAINER", "SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const submissionId = parseIdParam(req.params.submissionId, "submission ID");
    const filename = String(req.params.filename ?? "");
    const { filePath, buffer, downloadName, mimeType } = await projectSubmissionService.getSubmissionFile(
      submissionId,
      filename,
      req.user!,
    );
    res.setHeader("Content-Type", mimeType);
    res.setHeader("Content-Disposition", `attachment; filename="${downloadName.replace(/["\r\n]/g, "_")}"`);
    if (buffer) return res.send(buffer);
    return res.sendFile(filePath!);
  }),
);
