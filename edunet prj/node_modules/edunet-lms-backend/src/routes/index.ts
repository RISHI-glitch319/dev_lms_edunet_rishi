import { Router } from "express";
import { getDb } from "../db/pool.js";
import { sendSuccess } from "../types/api.js";
import { adminOpsRouter } from "./adminOpsRoutes.js";
import { assessmentRouter } from "./assessmentRoutes.js";
import { authRouter } from "./authRoutes.js";
import { batchRouter } from "./batchRoutes.js";
import { certificationRouter, publicVerifyRouter } from "./certificationRoutes.js";
import { courseRouter } from "./courseRoutes.js";
import { institutionRouter } from "./institutionRoutes.js";
import { learningRouter } from "./learningRoutes.js";
import { programRouter } from "./programRoutes.js";
import { projectSubmissionRouter } from "./projectSubmissionRoutes.js";
import { projectTeamRouter } from "./projectTeamRoutes.js";
import { userRouter } from "./userRoutes.js";

export const apiRouter = Router();

apiRouter.get("/health", async (_req, res) => {
  try {
    await getDb().query("SELECT 1");
    return sendSuccess(res, { status: "ok", database: "connected" });
  } catch {
    return res.status(503).json({
      success: false,
      error_code: "DATABASE_UNAVAILABLE",
      message: "Database connection failed.",
      details: {},
    });
  }
});

// Public unauthenticated endpoints first
apiRouter.use("/public", publicVerifyRouter);
apiRouter.use("/auth", authRouter);

// Authenticated resource routers
apiRouter.use("/programs", programRouter);
apiRouter.use("/institutions", institutionRouter);
apiRouter.use("/courses", courseRouter);
apiRouter.use("/batches", batchRouter);
apiRouter.use("/users", userRouter);
apiRouter.use("/", learningRouter);
apiRouter.use("/", assessmentRouter);
apiRouter.use("/", certificationRouter);
apiRouter.use("/", projectTeamRouter);
apiRouter.use("/", projectSubmissionRouter);
apiRouter.use("/", adminOpsRouter);
