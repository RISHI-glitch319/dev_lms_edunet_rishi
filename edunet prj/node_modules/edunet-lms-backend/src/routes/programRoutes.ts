import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam } from "../middleware/validate.js";
import {
  createProgramSchema,
  programService,
  updateProgramSchema,
} from "../services/programService.js";
import { sendSuccess } from "../types/api.js";

export const programRouter = Router();

programRouter.use(requireAuth, requireRole("SUPER_ADMIN"));

programRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const activeOnly = req.query.active_only === "true" || req.query.is_active === "true";
    const programs = await programService.list(activeOnly);
    return sendSuccess(res, programs);
  }),
);

programRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "program ID");
    const program = await programService.getById(id);
    return sendSuccess(res, program);
  }),
);

programRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = createProgramSchema.parse(req.body);
    const program = await programService.create(body, req.user!);
    return sendSuccess(res, program, 201);
  }),
);

const handleUpdate = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "program ID");
  const body = updateProgramSchema.parse(req.body);
  const program = await programService.update(id, body, req.user!);
  return sendSuccess(res, program);
});

const handleArchive = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "program ID");
  const program = await programService.archive(id, req.user!);
  return sendSuccess(res, program);
});

const handleReactivate = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "program ID");
  const program = await programService.reactivate(id, req.user!);
  return sendSuccess(res, program);
});

programRouter.put("/:id", handleUpdate);
programRouter.patch("/:id", handleUpdate);
programRouter.post("/:id/archive", handleArchive);
programRouter.patch("/:id/archive", handleArchive);
programRouter.post("/:id/reactivate", handleReactivate);
programRouter.patch("/:id/reactivate", handleReactivate);

programRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "program ID");
    await programService.remove(id, req.user!);
    return sendSuccess(res, { deleted: true, id });
  }),
);
