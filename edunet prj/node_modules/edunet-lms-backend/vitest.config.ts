import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    testTimeout: 20_000,
    hookTimeout: 20_000,
    env: {
      NODE_ENV: "test",
      CORS_ORIGIN: "http://localhost:5173",
      SIMULATE_EMAIL_FAIL_DOMAINS: "fail.example",
      EMAIL_TRANSPORT: "mock",
    },
  },
});
