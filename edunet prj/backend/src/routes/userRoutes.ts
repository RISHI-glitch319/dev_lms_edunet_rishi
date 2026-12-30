import { Router } from "express";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { asyncHandler } from "../middleware/errorHandler.js";
import { parseIdParam } from "../middleware/validate.js";
import { createUserSchema, updateUserSchema, userService } from "../services/userService.js";
import { sendSuccess } from "../types/api.js";

export const userRouter = Router();

userRouter.use(requireAuth, requireRole("SUPER_ADMIN"));

userRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const page = req.query.page ? Number(req.query.page) : undefined;
    const limit = req.query.limit ? Number(req.query.limit) : undefined;
    const batchId = req.query.batch_id ? parseIdParam(String(req.query.batch_id), "batch_id") : undefined;
    const data = await userService.list({
      q: typeof req.query.q === "string" ? req.query.q : undefined,
      role: typeof req.query.role === "string" ? req.query.role.toUpperCase() : undefined,
      email_status:
        typeof req.query.email_status === "string"
          ? req.query.email_status.toUpperCase()
          : undefined,
      is_active: typeof req.query.is_active === "string" ? req.query.is_active : undefined,
      is_locked: typeof req.query.is_locked === "string" ? req.query.is_locked : undefined,
      batch_id: batchId,
      page,
      limit,
    });
    return sendSuccess(res, data);
  }),
);

userRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "user ID");
    const user = await userService.getById(id);
    return sendSuccess(res, user);
  }),
);

userRouter.post(
  "/",
  asyncHandler(async (req, res) => {
    const body = createUserSchema.parse(req.body);
    const user = await userService.create(body);
    return sendSuccess(res, user, 201);
  }),
);

const handleUpdateUser = asyncHandler(async (req, res) => {
  const id = parseIdParam(req.params.id, "user ID");
  const body = updateUserSchema.parse(req.body);
  const user = await userService.update(id, body, req.user!.id);
  return sendSuccess(res, user);
});

userRouter.put("/:id", handleUpdateUser);
userRouter.patch("/:id", handleUpdateUser);

userRouter.patch(
  "/:id/activate",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "user ID");
    const user = await userService.activate(id);
    return sendSuccess(res, user);
  }),
);

userRouter.patch(
  "/:id/deactivate",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "user ID");
    const user = await userService.deactivate(id, req.user!.id);
    return sendSuccess(res, user);
  }),
);

userRouter.delete(
  "/:id",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "user ID");
    const result = await userService.delete(id, req.user!.id);
    return sendSuccess(res, result);
  }),
);

userRouter.post(
  "/:id/resend-invite",
  asyncHandler(async (req, res) => {
    const id = parseIdParam(req.params.id, "user ID");
    const result = await userService.resendInvite(id);
    return sendSuccess(res, result);
  }),
);
