import { Router } from "express";
import { env } from "../config/env.js";
import { authenticate, requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { modulePdfUpload } from "../middleware/upload.js";
import { parseIdParam } from "../middleware/validate.js";
import {
  courseService,
  createCourseSchema,
  reorderModulesSchema,
  updateCourseSchema,
} from "../services/courseService.js";
import { sendSuccess } from "../types/api.js";

export const courseRouter = Router();

// Role-checked PDF material stream (accepts Bearer header or scoped ?token= for browser <object>/HEAD)
courseRouter.get(
  "/:id/modules/:moduleId/material",
  authenticate({ allowQueryMaterialToken: true }),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const moduleId = parseIdParam(req.params.moduleId, "module ID");
    const { filePath, buffer, downloadName } = await courseService.getModulePdfFile(
      courseId,
      moduleId,
      req.user!.role,
    );
    // Allow frontend app origins (e.g. http://localhost:5173) to embed this PDF in <object>
    res.removeHeader("X-Frame-Options");
    res.setHeader(
      "Content-Security-Policy",
      `frame-ancestors 'self' ${env.CORS_ORIGINS.join(" ")}`,
    );
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader(
      "Content-Disposition",
      `inline; filename="${downloadName.replace(/["\r\n]/g, "_")}"`,
    );
    if (buffer) return res.send(buffer);
    return res.sendFile(filePath!);
  }),
);

courseRouter.use(requireAuth);

// List courses: admins see all (draft + published), others see published only
courseRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const publishedOnly = req.query.published === "true";
    const courses = await courseService.list(req.user!.role, publishedOnly);
    return sendSuccess(res, courses);
  }),
);

// Get course detail + ordered modules (404 for unpublished courses when non-admin)
courseRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "course ID");
    const course = await courseService.getById(id, req.user!.role);
    return sendSuccess(res, course);
  }),
);

// Super Admin mutations below
courseRouter.post(
  "/",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const body = createCourseSchema.parse(req.body);
    const course = await courseService.create(body);
    return sendSuccess(res, course, 201);
  }),
);

const handleUpdateCourse = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "course ID");
  const body = updateCourseSchema.parse(req.body);
  const course = await courseService.update(id, body);
  return sendSuccess(res, course);
});

courseRouter.put("/:id", requireRole("SUPER_ADMIN"), handleUpdateCourse);
courseRouter.patch("/:id", requireRole("SUPER_ADMIN"), handleUpdateCourse);

courseRouter.delete(
  "/:id",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "course ID");
    await courseService.deleteCourse(id);
    return sendSuccess(res, { deleted: true, id });
  }),
);

courseRouter.post(
  "/:id/modules",
  requireRole("SUPER_ADMIN"),
  modulePdfUpload.single("file"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "course ID");
    const moduleItem = await courseService.addModule(id, req.body ?? {}, req.file);
    return sendSuccess(res, moduleItem, 201);
  }),
);

const handleReorderModules = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "course ID");
  const body = reorderModulesSchema.parse(req.body);
  const modules = await courseService.reorderModules(id, body.module_ids);
  return sendSuccess(res, modules);
});

courseRouter.patch("/:id/modules/order", requireRole("SUPER_ADMIN"), handleReorderModules);
courseRouter.patch("/:id/modules/reorder", requireRole("SUPER_ADMIN"), handleReorderModules);

const handleUpdateModule = asyncHandler(async (req, res) => {
  const courseId = parseIdParam(req.params.id, "course ID");
  const moduleId = parseIdParam(req.params.moduleId, "module ID");
  const moduleItem = await courseService.updateModule(courseId, moduleId, req.body ?? {}, req.file);
  return sendSuccess(res, moduleItem);
});

courseRouter.put(
  "/:id/modules/:moduleId",
  requireRole("SUPER_ADMIN"),
  modulePdfUpload.single("file"),
  handleUpdateModule,
);
courseRouter.patch(
  "/:id/modules/:moduleId",
  requireRole("SUPER_ADMIN"),
  modulePdfUpload.single("file"),
  handleUpdateModule,
);

courseRouter.post(
  "/:id/modules/:moduleId/upload",
  requireRole("SUPER_ADMIN"),
  modulePdfUpload.single("file"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const moduleId = parseIdParam(req.params.moduleId, "module ID");
    const moduleItem = await courseService.uploadModulePdf(courseId, moduleId, req.file);
    return sendSuccess(res, moduleItem);
  }),
);

courseRouter.delete(
  "/:id/modules/:moduleId",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const courseId = parseIdParam(req.params.id, "course ID");
    const moduleId = parseIdParam(req.params.moduleId, "module ID");
    await courseService.deleteModule(courseId, moduleId);
    return sendSuccess(res, { deleted: true });
  }),
);

courseRouter.patch(
  "/:id/publish",
  requireRole("SUPER_ADMIN"),
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "course ID");
    const course = await courseService.publish(id);
    return sendSuccess(res, course);
  }),
);
