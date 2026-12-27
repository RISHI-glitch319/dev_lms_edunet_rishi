import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam, parseOptionalIdQuery } from "../middleware/validate.js";
import {
  createInstitutionSchema,
  institutionService,
  updateInstitutionSchema,
} from "../services/institutionService.js";
import { sendSuccess } from "../types/api.js";

export const institutionRouter = Router();

institutionRouter.use(requireAuth, requireRole("SUPER_ADMIN"));

institutionRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const q = typeof req.query.q === "string" ? req.query.q : undefined;
    const activeOnly = req.query.active_only === "true" || req.query.is_active === "true";
    const programId = parseOptionalIdQuery(req.query.program_id, "program_id");

    const institutions = await institutionService.list(q, activeOnly, programId);
    return sendSuccess(res, institutions);
  }),
);

institutionRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "institution ID");
    const institution = await institutionService.getById(id);
    return sendSuccess(res, institution);
  }),
);

institutionRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = createInstitutionSchema.parse(req.body);
    const institution = await institutionService.create(body, req.user!);
    return sendSuccess(res, institution, 201);
  }),
);

const handleUpdate = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "institution ID");
  const body = updateInstitutionSchema.parse(req.body);
  const institution = await institutionService.update(id, body, req.user!);
  return sendSuccess(res, institution);
});

const handleArchive = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "institution ID");
  const institution = await institutionService.archive(id, req.user!);
  return sendSuccess(res, institution);
});

const handleReactivate = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "institution ID");
  const institution = await institutionService.reactivate(id, req.user!);
  return sendSuccess(res, institution);
});

institutionRouter.put("/:id", handleUpdate);
institutionRouter.patch("/:id", handleUpdate);
institutionRouter.post("/:id/archive", handleArchive);
institutionRouter.patch("/:id/archive", handleArchive);
institutionRouter.post("/:id/reactivate", handleReactivate);
institutionRouter.patch("/:id/reactivate", handleReactivate);

institutionRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "institution ID");
    await institutionService.remove(id, req.user!);
    return sendSuccess(res, { deleted: true, id });
  }),
);
