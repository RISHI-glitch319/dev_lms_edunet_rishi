import fs from "node:fs";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { runMigrations } from "./db/migrate.js";
import { getDb } from "./db/pool.js";
import { batchAssessmentService } from "./services/batchAssessmentService.js";
import { emailWorker } from "./workers/emailWorker.js";

fs.mkdirSync(env.MODULES_DIR, { recursive: true });
fs.mkdirSync(env.CERTIFICATES_DIR, { recursive: true });
fs.mkdirSync(env.IMPORT_ERRORS_DIR, { recursive: true });

await runMigrations(getDb());
await batchAssessmentService.processScheduledTestTransitions().catch((err) => {
  console.error("Initial test lifecycle transition pass failed:", (err as Error).message);
});

const app = createApp();

const testSchedulerTimer = setInterval(() => {
  void batchAssessmentService.processScheduledTestTransitions().catch((err) => {
    console.error("Scheduled test lifecycle transition pass failed:", (err as Error).message);
  });
}, 30_000);
testSchedulerTimer.unref?.();

const server = app.listen(env.PORT, () => {
  console.log(`Edunet LMS API listening on http://localhost:${env.PORT}`);
  console.log(`CORS allowed origins: ${env.CORS_ORIGINS.join(", ")}`);
  console.log(`Email transport: ${env.EMAIL_TRANSPORT}`);
});

const shutdown = async (signal: string) => {
  console.log(`\nReceived ${signal}, shutting down gracefully...`);
  clearInterval(testSchedulerTimer);
  server.close(async () => {
    try {
      await emailWorker.flush();
      await getDb().end();
    } finally {
      process.exit(0);
    }
  });
};

process.on("SIGINT", () => void shutdown("SIGINT"));
process.on("SIGTERM", () => void shutdown("SIGTERM"));
