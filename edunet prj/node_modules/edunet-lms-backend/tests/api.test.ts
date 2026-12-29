import { PGlite } from "@electric-sql/pglite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { setDb, type Database, type DatabaseClient } from "../src/db/pool.js";
import { seedDatabase } from "../src/db/seed.js";
import { emailWorker } from "../src/workers/emailWorker.js";

/** Wraps PGlite (real PostgreSQL 16 WASM) in our minimal Database interface. */
const createPgliteAdapter = (pg: PGlite): Database => {
  const execOrQuery = async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
    const trimmed = text.trim().toUpperCase();
    // Multi-statement DDL migration files use `exec`; parameterized queries use `query`
    if (!params?.length && (trimmed.includes(";\n") || trimmed.startsWith("CREATE TABLE") && text.split(";").length > 2)) {
      await pg.exec(text);
      return { rows: [] as T[], rowCount: 0 };
    }
    const res = await pg.query<T>(text, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  };

  return {
    query: execOrQuery,
    async connect(): Promise<DatabaseClient> {
      return {
        query: execOrQuery,
        release() {
          // single embedded connection; no-op
        },
      };
    },
    async end() {
      await pg.close();
    },
  };
};

describe("Edunet Unified LMS Backend API (Built Frontend Scope)", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let studentToken: string;
  let trainerToken: string;
  let tmpStorage: string;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    process.env.SIMULATE_EMAIL_FAIL_DOMAINS = "fail.example";
    tmpStorage = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-test-"));

    pg = new PGlite();
    db = createPgliteAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();
  });

  afterAll(async () => {
    await emailWorker.flush();
    setDb(null);
    await db.end();
    fs.rmSync(tmpStorage, { recursive: true, force: true });
  });

  it("GET /api/health returns connected status", async () => {
    const res = await request(app).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      success: true,
      data: { status: "ok", database: "connected" },
    });
  });

  describe("Module A — Auth, Lockout, First-Login, Forgot/Reset Password (F1, F1b, F8)", () => {
    it("logs in Super Admin and supports /api/auth/me", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: "admin@edunet.org", password: "Admin@123" });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.token).toBeTruthy();
      expect(res.body.data.user.role).toBe("SUPER_ADMIN");
      expect(res.body.data.user.password_hash).toBeUndefined();
      adminToken = res.body.data.token;

      const meRes = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(meRes.status).toBe(200);
      expect(meRes.body.data.user.email).toBe("admin@edunet.org");
    });

    it("blocks deactivated accounts with 403 AUTH_ACCOUNT_INACTIVE", async () => {
      const res = await request(app)
        .post("/api/auth/login")
        .send({ email: "arun.das@edunet.org", password: "Trainer@123" });

      expect(res.status).toBe(403);
      expect(res.body.error_code).toBe("AUTH_ACCOUNT_INACTIVE");
    });

    it("enforces FORCE_PASSWORD_CHANGE on first login until password is updated", async () => {
      const loginRes = await request(app)
        .post("/api/auth/login")
        .send({ email: "trainer@edunet.org", password: "Temp@123" });

      expect(loginRes.status).toBe(200);
      expect(loginRes.body.data.user.is_first_login).toBe(true);
      trainerToken = loginRes.body.data.token;

      // Accessing another endpoint while is_first_login=true must return 403 FORCE_PASSWORD_CHANGE
      const blocked = await request(app)
        .get("/api/batches")
        .set("Authorization", `Bearer ${trainerToken}`);
      expect(blocked.status).toBe(403);
      expect(blocked.body.error_code).toBe("FORCE_PASSWORD_CHANGE");

      // Changing password clears is_first_login, revokes the old JWT, and issues a fresh one
      const changeRes = await request(app)
        .post("/api/auth/change-password")
        .set("Authorization", `Bearer ${trainerToken}`)
        .send({ current_password: "Temp@123", new_password: "NewTrainer@123" });
      expect(changeRes.status).toBe(200);
      expect(changeRes.body.data.user.is_first_login).toBe(false);
      expect(changeRes.body.data.token).toBeTruthy();

      const oldTokenRes = await request(app)
        .get("/api/batches")
        .set("Authorization", `Bearer ${trainerToken}`);
      expect(oldTokenRes.status).toBe(401);

      trainerToken = changeRes.body.data.token;

      // Now trainer can view own batches with the new token
      const allowed = await request(app)
        .get("/api/batches")
        .set("Authorization", `Bearer ${trainerToken}`);
      expect(allowed.status).toBe(200);
      expect(Array.isArray(allowed.body.data)).toBe(true);
    });

    it("locks account after 5 failed attempts and unlocks via password reset", async () => {
      for (let i = 1; i <= 4; i++) {
        const res = await request(app)
          .post("/api/auth/login")
          .send({ email: "student@edunet.org", password: "WrongPassword1" });
        expect(res.status).toBe(401);
        expect(res.body.error_code).toBe("AUTH_INVALID_CREDENTIALS");
        expect(res.body.details.attempts_left).toBe(5 - i);
      }

      const lockRes = await request(app)
        .post("/api/auth/login")
        .send({ email: "student@edunet.org", password: "WrongPassword1" });
      expect(lockRes.status).toBe(423);
      expect(lockRes.body.error_code).toBe("AUTH_ACCOUNT_LOCKED");

      // Even correct password is blocked while locked
      const stillLocked = await request(app)
        .post("/api/auth/login")
        .send({ email: "student@edunet.org", password: "Student@123" });
      expect(stillLocked.status).toBe(423);

      // Forgot password returns same success for existing & unknown email
      const forgotUnknown = await request(app)
        .post("/api/auth/forgot-password")
        .send({ email: "does-not-exist@edunet.org" });
      const forgotKnown = await request(app)
        .post("/api/auth/forgot-password")
        .send({ email: "student@edunet.org" });
      expect(forgotUnknown.status).toBe(200);
      expect(forgotKnown.status).toBe(200);
      expect(forgotUnknown.body).toEqual(forgotKnown.body);

      // Invalid token fails
      const badReset = await request(app)
        .post("/api/auth/reset-password")
        .send({ token: "not-a-valid-token", new_password: "Unlocked@123" });
      expect(badReset.status).toBe(400);
      expect(badReset.body.error_code).toBe("RESET_TOKEN_INVALID");

      // Direct DB token check: insert known hashed token to verify unlock flow
      const { generateResetToken } = await import("../src/utils/tokens.js");
      const { rawToken, tokenHash } = generateResetToken();
      const studentRow = await db.query<{ id: number }>(
        "SELECT id FROM users WHERE LOWER(email) = 'student@edunet.org'",
      );
      await db.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [studentRow.rows[0].id, tokenHash, new Date(Date.now() + 600_000).toISOString()],
      );

      const resetRes = await request(app)
        .post("/api/auth/reset-password")
        .send({ token: rawToken, new_password: "Unlocked@123" });
      expect(resetRes.status).toBe(200);

      // Login succeeds now
      const unlockedLogin = await request(app)
        .post("/api/auth/login")
        .send({ email: "student@edunet.org", password: "Unlocked@123" });
      expect(unlockedLogin.status).toBe(200);
      studentToken = unlockedLogin.body.data.token;

      // Another password reset must immediately revoke the previously issued JWT everywhere
      const secondReset = generateResetToken();
      await db.query(
        `INSERT INTO password_reset_tokens (user_id, token_hash, expires_at)
         VALUES ($1, $2, $3)`,
        [studentRow.rows[0].id, secondReset.tokenHash, new Date(Date.now() + 600_000).toISOString()],
      );
      const secondResetRes = await request(app)
        .post("/api/auth/reset-password")
        .send({ token: secondReset.rawToken, new_password: "Unlocked@456" });
      expect(secondResetRes.status).toBe(200);

      const revokedRes = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${studentToken}`);
      expect(revokedRes.status).toBe(401);

      const reloginRes = await request(app)
        .post("/api/auth/login")
        .send({ email: "student@edunet.org", password: "Unlocked@456" });
      expect(reloginRes.status).toBe(200);
      studentToken = reloginRes.body.data.token;

      // Single-use: reusing the second token must fail
      const reuseRes = await request(app)
        .post("/api/auth/reset-password")
        .send({ token: secondReset.rawToken, new_password: "Unlocked@789" });
      expect(reuseRes.status).toBe(400);
      expect(reuseRes.body.error_code).toBe("RESET_TOKEN_INVALID");
    });

    it("renders production HTML + text password reset email and escapes HTML", async () => {
      const { buildPasswordResetEmail } = await import("../src/workers/emailWorker.js");
      const msg = buildPasswordResetEmail(
        "https://lms.edunetfoundation.org/reset-password?token=abc&x=\"1\"",
        60,
        "Edunet Unified LMS",
      );
      expect(msg.subject).toBe("Reset Password Notification");
      expect(msg.text).toContain("This password reset link will expire in 60 minutes.");
      expect(msg.text).toContain("If you did not request a password reset, no further action is required.");
      expect(msg.html).toContain(">\n                      Reset Password\n                    </a>");
      expect(msg.html).toContain("If you're having trouble clicking the &ldquo;Reset Password&rdquo; button");
      expect(msg.html).not.toContain('&x="1"');
      expect(msg.html).toContain("&amp;x=&quot;1&quot;");
    });

    it("blocks non-admin roles from admin endpoints (403 Forbidden)", async () => {
      const res = await request(app)
        .get("/api/programs")
        .set("Authorization", `Bearer ${studentToken}`);
      expect(res.status).toBe(403);
      expect(res.body.error_code).toBe("FORBIDDEN");
    });
  });

  describe("Module B — Programs & Rules Engine (F2, P1)", () => {
    it("lists seeded programs with batch counts", async () => {
      const res = await request(app)
        .get("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThanOrEqual(4);
    });

    it("rejects TEAM mode with max_team_size < 2", async () => {
      const res = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Invalid Team Program",
          sponsor: "Shell India",
          eligibility_years: [3, 4],
          eligibility_branches: ["Computer Science"],
          min_attendance_pct: 70,
          pass_pct: 60,
          project_mode: "TEAM",
          max_team_size: 1,
        });
      expect(res.status).toBe(400);
      expect(res.body.error_code).toBe("VALIDATION_ERROR");
    });

    it("creates and updates a program with rules stored as data", async () => {
      const createRes = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Code Unnati — Women in AI",
          code_prefix: "CUA",
          sponsor: "SAP",
          eligibility_years: [2, 3],
          eligibility_branches: ["Computer Science", "IT"],
          eligibility_gender: "FEMALE",
          min_attendance_pct: 75,
          pass_pct: 65,
          max_retakes: 2,
          project_mode: "TEAM",
          max_team_size: 4,
          project_required: true,
          trainer_messaging_enabled: false,
        });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data.code_prefix).toBe("CUA");
      expect(createRes.body.data.eligibility_gender).toBe("FEMALE");
      expect(createRes.body.data.trainer_messaging_enabled).toBe(false);

      const patchRes = await request(app)
        .patch(`/api/programs/${createRes.body.data.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ pass_pct: 70 });
      expect(patchRes.status).toBe(200);
      expect(patchRes.body.data.pass_pct).toBe(70);
    });
  });

  describe("Module C — Institutions (F3)", () => {
    it("creates, searches, and rejects duplicate code with 409", async () => {
      const payload = {
        name: "Sardar Patel Institute of Technology",
        code: "SPIT-MH-099",
        state: "Maharashtra",
        district: "Mumbai",
        contact_person: "Dr. N. Joshi",
        contact_phone: "9820133445",
        contact_email: "tpo@spit.ac.in",
      };
      const createRes = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(payload);
      expect(createRes.status).toBe(201);

      const dupRes = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ ...payload, code: "spit-mh-099" });
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.error_code).toBe("DUPLICATE_INSTITUTION_CODE");

      const searchRes = await request(app)
        .get("/api/institutions?q=Sardar")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(searchRes.status).toBe(200);
      expect(searchRes.body.data.some((i: { code: string }) => i.code === "SPIT-MH-099")).toBe(true);
    });

    it("rejects invalid phone number", async () => {
      const res = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Bad Phone College",
          code: "BAD-001",
          contact_phone: "12345",
          contact_email: "ok@college.edu",
        });
      expect(res.status).toBe(400);
    });
  });

  describe("Module D — Course Builder (F4)", () => {
    let draftCourseId: number;
    let mod1Id: number;
    let mod2Id: number;

    it("creates a draft course, hides it from students (404), and blocks publishing empty course", async () => {
      const createRes = await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Green Cloud Fundamentals", description: "Intro course" });
      expect(createRes.status).toBe(201);
      expect(createRes.body.data.is_published).toBe(false);
      draftCourseId = createRes.body.data.id;

      // Student cannot see draft course
      const studentRes = await request(app)
        .get(`/api/courses/${draftCourseId}`)
        .set("Authorization", `Bearer ${studentToken}`);
      expect(studentRes.status).toBe(404);

      // Admin cannot publish empty course
      const publishRes = await request(app)
        .patch(`/api/courses/${draftCourseId}/publish`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(publishRes.status).toBe(400);
      expect(publishRes.body.error_code).toBe("COURSE_HAS_NO_MODULES");
    });

    it("adds VIDEO_LINK and PDF modules, reorders them, deletes one, and publishes", async () => {
      const videoRes = await request(app)
        .post(`/api/courses/${draftCourseId}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "Cloud Basics Video",
          material_type: "VIDEO_LINK",
          material_url: "https://www.youtube.com/watch?v=cloud-basics",
        });
      expect(videoRes.status).toBe(201);
      mod1Id = videoRes.body.data.id;

      // Upload a valid minimal PDF
      const fakePdf = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n", "ascii");
      const pdfRes = await request(app)
        .post(`/api/courses/${draftCourseId}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .field("title", "Architecture Handbook")
        .field("material_type", "PDF")
        .attach("file", fakePdf, { filename: "handbook.pdf", contentType: "application/pdf" });
      expect(pdfRes.status).toBe(201);
      expect(pdfRes.body.data.material_type).toBe("PDF");
      mod2Id = pdfRes.body.data.id;

      // Reject disguised non-PDF file
      const badPdfRes = await request(app)
        .post(`/api/courses/${draftCourseId}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .field("title", "Bad PDF")
        .field("material_type", "PDF")
        .attach("file", Buffer.from("not a pdf"), { filename: "fake.pdf", contentType: "application/pdf" });
      expect(badPdfRes.status).toBe(400);
      expect(badPdfRes.body.error_code).toBe("INVALID_FILE_TYPE");

      // Reorder modules
      const reorderRes = await request(app)
        .patch(`/api/courses/${draftCourseId}/modules/reorder`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ module_ids: [mod2Id, mod1Id] });
      expect(reorderRes.status).toBe(200);
      expect(reorderRes.body.data[0].id).toBe(mod2Id);
      expect(reorderRes.body.data[0].sequence_order).toBe(1);

      // Publish course
      const pubRes = await request(app)
        .patch(`/api/courses/${draftCourseId}/publish`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(pubRes.status).toBe(200);
      expect(pubRes.body.data.is_published).toBe(true);

      // Now student can view course AND download its PDF
      const studentView = await request(app)
        .get(`/api/courses/${draftCourseId}`)
        .set("Authorization", `Bearer ${studentToken}`);
      expect(studentView.status).toBe(200);
      expect(studentView.body.data.modules.length).toBe(2);

      const pdfDownload = await request(app)
        .get(`/api/courses/${draftCourseId}/modules/${mod2Id}/material`)
        .set("Authorization", `Bearer ${studentToken}`);
      expect(pdfDownload.status).toBe(200);
      expect(pdfDownload.headers["content-type"]).toContain("application/pdf");
    });
  });

  describe("Module E — Batches & CSV Student Import (F5, F6)", () => {
    let createdBatchId: number;

    it("rejects unpublished course and invalid dates when creating a batch", async () => {
      const programs = (await request(app).get("/api/programs").set("Authorization", `Bearer ${adminToken}`)).body.data;
      const institutions = (await request(app).get("/api/institutions").set("Authorization", `Bearer ${adminToken}`)).body.data;
      const courses = (await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`)).body.data;
      const trainers = (await request(app).get("/api/users?role=TRAINER&is_active=true").set("Authorization", `Bearer ${adminToken}`)).body.data.users;

      const draftCourse = courses.find((c: { is_published: boolean }) => !c.is_published);
      const pubCourse = courses.find((c: { is_published: boolean }) => c.is_published);
      const aicteProg = programs.find((p: { name: string }) => p.name.includes("AICTE Virtual Internship"));

      const badDates = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: aicteProg.id,
          institution_id: institutions[0].id,
          course_id: pubCourse.id,
          trainer_id: trainers[0].id,
          start_date: "2027-05-01",
          end_date: "2027-04-01",
        });
      expect(badDates.status).toBe(400);

      const draftRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: aicteProg.id,
          institution_id: institutions[0].id,
          course_id: draftCourse.id,
          trainer_id: trainers[0].id,
          start_date: "2027-03-10",
          end_date: "2027-05-30",
        });
      expect(draftRes.status).toBe(400);
      expect(draftRes.body.error_code).toBe("COURSE_NOT_PUBLISHED");

      const okRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: aicteProg.id,
          institution_id: institutions[0].id,
          course_id: pubCourse.id,
          trainer_id: trainers[0].id,
          start_date: "2027-03-10",
          end_date: "2027-05-30",
        });
      expect(okRes.status).toBe(201);
      expect(okRes.body.data.batch_code).toMatch(/^AICTE-\d{4}-001$/);
      expect(okRes.body.data.status).toBe("ACTIVE");
      createdBatchId = okRes.body.data.id;
    });

    it("downloads CSV import template", async () => {
      const res = await request(app)
        .get("/api/batches/import-template")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.text).toContain("full_name,email,phone,year,branch,gender");
    });

    it("imports valid rows, rejects invalid/duplicate/ineligible rows, and serves error CSV", async () => {
      const csv = [
        "full_name,email,phone,year,branch,gender",
        "Neha Verma,neha.verma@psg.ac.in,9000010001,2,Computer Science,Female",
        "Rohan FailMail,rohan@fail.example,9000010002,3,BCA,Male",
        "Duplicate Email,ananya@psg.ac.in,9000010003,2,Computer Science,Female",
        "Year One Student,y1@psg.ac.in,9000010004,1,Computer Science,Male",
        "Wrong Branch,civ@psg.ac.in,9000010005,2,Civil,Male",
        "Missing Phone,np@psg.ac.in,,2,Computer Science,Female",
      ].join("\n");

      const importRes = await request(app)
        .post(`/api/batches/${createdBatchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(csv, "utf8"), { filename: "students.csv", contentType: "text/csv" });

      expect(importRes.status).toBe(201);
      expect(importRes.body.data.total_rows).toBe(6);
      expect(importRes.body.data.created_count).toBe(2);
      expect(importRes.body.data.rejected_count).toBe(4);
      expect(importRes.body.data.error_csv_url).toBeTruthy();

      const errorCsvRes = await request(app)
        .get(importRes.body.data.error_csv_url)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(errorCsvRes.status).toBe(200);
      expect(errorCsvRes.text).toContain("Duplicate email");
      expect(errorCsvRes.text).toContain("Not eligible: year 1");
      expect(errorCsvRes.text).toContain("Not eligible: branch Civil");
      expect(errorCsvRes.text).toContain("Missing phone");

      // Wait for async EmailWorker to process queued welcome emails
      await emailWorker.flush();

      const usersRes = await request(app)
        .get("/api/users?q=rohan@fail.example")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(usersRes.body.data.users[0].email_status).toBe("FAILED");
    });

    it("rejects CSV missing required columns", async () => {
      const badCsv = "name,email\nAlice,alice@test.edu\n";
      const res = await request(app)
        .post(`/api/batches/${createdBatchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(badCsv, "utf8"), { filename: "bad.csv", contentType: "text/csv" });
      expect(res.status).toBe(400);
      expect(res.body.error_code).toBe("CSV_MISSING_COLUMNS");
      expect(res.body.details.missing).toEqual(["full_name", "phone", "year", "branch", "gender"]);
    });

    it("rejects importing students into a CLOSED batch", async () => {
      await db.query("UPDATE batches SET status = 'CLOSED' WHERE id = $1", [createdBatchId]);
      const csv = "full_name,email,phone,year,branch,gender\nBob,bob@psg.ac.in,9000010099,2,Computer Science,Male\n";
      const res = await request(app)
        .post(`/api/batches/${createdBatchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(csv, "utf8"), { filename: "closed.csv", contentType: "text/csv" });
      expect(res.status).toBe(409);
      expect(res.body.error_code).toBe("BATCH_CLOSED");
      await db.query("UPDATE batches SET status = 'ACTIVE' WHERE id = $1", [createdBatchId]);
    });
  });

  describe("Module F — User Directory & Resend Invite (F7)", () => {
    it("filters users by role and email_status and returns failed email count", async () => {
      const res = await request(app)
        .get("/api/users?email_status=FAILED")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(res.status).toBe(200);
      expect(res.body.data.summary.failed_emails).toBeGreaterThanOrEqual(2);
      expect(res.body.data.users.every((u: { email_status: string }) => u.email_status === "FAILED")).toBe(true);
    });

    it("resends invite, updates email_status to SENT, and sets is_first_login=true", async () => {
      const listRes = await request(app)
        .get("/api/users?q=rahul.d@gecn.ac.in")
        .set("Authorization", `Bearer ${adminToken}`);
      const rahul = listRes.body.data.users[0];
      expect(rahul.email_status).toBe("FAILED");

      const resendRes = await request(app)
        .post(`/api/users/${rahul.id}/resend-invite`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(resendRes.status).toBe(200);
      expect(resendRes.body.data.email_status).toBe("SENT");
      expect(resendRes.body.data.user.is_first_login).toBe(true);
      expect(resendRes.body.data.message).toContain("rahul.d@gecn.ac.in");
      // Old password must no longer work
      const oldLogin = await request(app)
        .post("/api/auth/login")
        .send({ email: "rahul.d@gecn.ac.in", password: "Temp@1234" });
      expect(oldLogin.status).toBe(401);
    });

    it("toggles active status and prevents self-deactivation", async () => {
      const meRes = await request(app)
        .get("/api/auth/me")
        .set("Authorization", `Bearer ${adminToken}`);
      const selfToggle = await request(app)
        .patch(`/api/users/${meRes.body.data.user.id}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ is_active: false });
      expect(selfToggle.status).toBe(400);
      expect(selfToggle.body.error_code).toBe("CANNOT_DEACTIVATE_SELF");
    });
  });

  describe("Program & Institution Deletion & Archive Policy", () => {
    it("allows permanent delete when a Program or Institution has never had any batch", async () => {
      const progRes = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Disposable Program",
          sponsor: "Test",
          eligibility_years: [2, 3],
          eligibility_branches: ["CS"],
          min_attendance_pct: 70,
          pass_pct: 60,
          project_mode: "SOLO",
          max_team_size: 1,
        });
      expect(progRes.status).toBe(201);
      const progId = progRes.body.data.id as number;

      const delProg = await request(app)
        .delete(`/api/programs/${progId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delProg.status).toBe(200);

      const getProg = await request(app)
        .get(`/api/programs/${progId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(getProg.status).toBe(404);

      const instRes = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Disposable College",
          code: "DISP-01",
          state: "KA",
          district: "BLR",
          contact_person: "Test",
          contact_phone: "9876500001",
          contact_email: "disp@college.edu",
        });
      expect(instRes.status).toBe(201);
      const instId = instRes.body.data.id as number;

      const delInst = await request(app)
        .delete(`/api/institutions/${instId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delInst.status).toBe(200);
    });

    it("blocks both delete and archive while active batches exist; allows archive after closing, hides from active_only & new batches, keeps visible in history, and allows reactivation", async () => {
      // Create fresh Program, Institution, Published Course, and Active Batch
      const progRes = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Policy Lifecycle Program",
          sponsor: "Shell",
          eligibility_years: [2, 3, 4],
          eligibility_branches: ["CS"],
          min_attendance_pct: 70,
          pass_pct: 60,
          project_mode: "SOLO",
          max_team_size: 1,
        });
      const programId = progRes.body.data.id as number;

      const instRes = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Policy College",
          code: "POL-01",
          state: "KA",
          district: "BLR",
          contact_person: "TPO",
          contact_phone: "9876500002",
          contact_email: "pol@college.edu",
        });
      const institutionId = instRes.body.data.id as number;

      const coursesRes = await request(app)
        .get("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`);
      const publishedCourse = coursesRes.body.data.find((c: { is_published: boolean }) => c.is_published);

      const usersRes = await request(app)
        .get("/api/users?role=TRAINER")
        .set("Authorization", `Bearer ${adminToken}`);
      const activeTrainer = usersRes.body.data.users.find((u: { is_active: boolean }) => u.is_active);

      const batchRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourse.id,
          trainer_id: activeTrainer.id,
          start_date: "2026-12-20",
          end_date: "2027-02-20",
        });
      expect(batchRes.status).toBe(201);
      const batchId = batchRes.body.data.id as number;

      // 1. Active batch exists -> block BOTH delete and archive for Program & Institution
      const delProgActive = await request(app)
        .delete(`/api/programs/${programId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delProgActive.status).toBe(409);
      expect(delProgActive.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");

      const archProgActive = await request(app)
        .patch(`/api/programs/${programId}/archive`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(archProgActive.status).toBe(409);
      expect(archProgActive.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");

      const delInstActive = await request(app)
        .delete(`/api/institutions/${institutionId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delInstActive.status).toBe(409);
      expect(delInstActive.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");

      const archInstActive = await request(app)
        .patch(`/api/institutions/${institutionId}/archive`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(archInstActive.status).toBe(409);
      expect(archInstActive.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");

      // 2. Close batch -> items must stay ACTIVE automatically (never auto-archived)
      await db.query("UPDATE batches SET status = 'CLOSED' WHERE id = $1", [batchId]);
      const progAfterClose = await request(app)
        .get(`/api/programs/${programId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(progAfterClose.body.data.is_active).toBe(true);
      expect(progAfterClose.body.data.status).toBe("ACTIVE");

      // 3. Only closed batches -> delete still blocked, archive allowed
      const delProgClosed = await request(app)
        .delete(`/api/programs/${programId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delProgClosed.status).toBe(409);
      expect(delProgClosed.body.error_code).toBe("ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY");
      expect(delProgClosed.body.data).toBeUndefined();
      expect(delProgClosed.body.details.count).toBe(1);

      const delInstClosed = await request(app)
        .delete(`/api/institutions/${institutionId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delInstClosed.status).toBe(409);
      expect(delInstClosed.body.error_code).toBe("ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY");

      const archProg = await request(app)
        .patch(`/api/programs/${programId}/archive`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(archProg.status).toBe(200);
      expect(archProg.body.data.is_active).toBe(false);
      expect(archProg.body.data.status).toBe("ARCHIVED");
      expect(archProg.body.data.archived_at).toBeTruthy();

      const archInst = await request(app)
        .patch(`/api/institutions/${institutionId}/archive`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(archInst.status).toBe(200);
      expect(archInst.body.data.is_active).toBe(false);
      expect(archInst.body.data.status).toBe("ARCHIVED");

      // Editing an archived program/institution is blocked
      const editArchProg = await request(app)
        .put(`/api/programs/${programId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ sponsor: "New Sponsor" });
      expect(editArchProg.status).toBe(409);
      expect(editArchProg.body.error_code).toBe("ENTITY_ARCHIVED");

      // Re-creating institution with archived code returns INSTITUTION_CODE_ARCHIVED + details
      const dupArchInst = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Policy College Copy",
          code: "POL-01",
          state: "KA",
          district: "BLR",
          contact_person: "TPO",
          contact_phone: "9876500002",
          contact_email: "pol@college.edu",
        });
      expect(dupArchInst.status).toBe(409);
      expect(dupArchInst.body.error_code).toBe("INSTITUTION_CODE_ARCHIVED");
      expect(dupArchInst.body.details.institution_id).toBe(institutionId);

      // 4. Hidden when creating new batches (active_only=true + POST /api/batches blocked)
      const activeProgs = await request(app)
        .get("/api/programs?active_only=true")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(activeProgs.body.data.some((p: { id: number }) => p.id === programId)).toBe(false);

      const activeInsts = await request(app)
        .get("/api/institutions?active_only=true")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(activeInsts.body.data.some((i: { id: number }) => i.id === institutionId)).toBe(false);

      const blockedBatch = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourse.id,
          trainer_id: activeTrainer.id,
          start_date: "2027-03-01",
          end_date: "2027-05-01",
        });
      expect(blockedBatch.status).toBe(409);
      expect(blockedBatch.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");

      // 5. Still visible in full list (reports/history) and batch history
      const allProgs = await request(app)
        .get("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(allProgs.body.data.some((p: { id: number }) => p.id === programId)).toBe(true);

      const batchHistory = await request(app)
        .get(`/api/batches/${batchId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(batchHistory.status).toBe(200);
      expect(batchHistory.body.data.program_name).toBe("Policy Lifecycle Program");
      expect(batchHistory.body.data.institution_name).toBe("Policy College");

      // 6. Super Admin can reactivate both and create new batches again
      const reactProg = await request(app)
        .patch(`/api/programs/${programId}/reactivate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(reactProg.status).toBe(200);
      expect(reactProg.body.data.is_active).toBe(true);
      expect(reactProg.body.data.status).toBe("ACTIVE");
      expect(reactProg.body.data.archived_at).toBeNull();

      // Still blocked while institution is archived
      const instStillArchived = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourse.id,
          trainer_id: activeTrainer.id,
          start_date: "2027-03-01",
          end_date: "2027-05-01",
        });
      expect(instStillArchived.status).toBe(409);
      expect(instStillArchived.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");

      const reactInst = await request(app)
        .patch(`/api/institutions/${institutionId}/reactivate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(reactInst.status).toBe(200);
      expect(reactInst.body.data.is_active).toBe(true);

      const newBatchAfterReactivate = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourse.id,
          trainer_id: activeTrainer.id,
          start_date: "2027-03-01",
          end_date: "2027-05-01",
        });
      expect(newBatchAfterReactivate.status).toBe(201);
      const newBatchId = newBatchAfterReactivate.body.data.id as number;

      // Empty batch can be updated via PUT and deleted via DELETE
      const putBatch = await request(app)
        .put(`/api/batches/${newBatchId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourse.id,
          trainer_id: activeTrainer.id,
          start_date: "2027-03-05",
          end_date: "2027-05-10",
        });
      expect(putBatch.status).toBe(200);

      const delEmptyBatch = await request(app)
        .delete(`/api/batches/${newBatchId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delEmptyBatch.status).toBe(200);

      // Batch with records cannot be deleted
      const batchesList = await request(app)
        .get("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`);
      const usedBatch = batchesList.body.data.find((b: { student_count: number }) => b.student_count > 0);
      expect(usedBatch).toBeDefined();
      const delUsedBatch = await request(app)
        .delete(`/api/batches/${usedBatch.id}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delUsedBatch.status).toBe(409);
      expect(delUsedBatch.body.error_code).toBe("BATCH_HAS_RECORDS");
    });

    it("supports login role mismatch check and course delete / module order routes", async () => {
      const mismatch = await request(app)
        .post("/api/auth/login")
        .send({ role: "STUDENT", email: "admin@edunet.org", password: "Admin@123" });
      expect(mismatch.status).toBe(403);
      expect(mismatch.body.error_code).toBe("AUTH_ROLE_MISMATCH");

      const cRes = await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Temp Course", description: "Test" });
      expect(cRes.status).toBe(201);
      const cid = cRes.body.data.id as number;

      const putC = await request(app)
        .put(`/api/courses/${cid}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Temp Course Renamed", description: "Updated" });
      expect(putC.status).toBe(200);

      const m1 = await request(app)
        .post(`/api/courses/${cid}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .field("title", "Mod A")
        .field("material_type", "VIDEO_LINK")
        .field("material_url", "https://example.com/a");
      expect(m1.status).toBe(201);

      const m2 = await request(app)
        .post(`/api/courses/${cid}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .field("title", "Mod B")
        .field("material_type", "VIDEO_LINK")
        .field("material_url", "https://example.com/b");
      expect(m2.status).toBe(201);

      const reorder = await request(app)
        .patch(`/api/courses/${cid}/modules/order`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ module_ids: [m2.body.data.id, m1.body.data.id] });
      expect(reorder.status).toBe(200);

      const delCourse = await request(app)
        .delete(`/api/courses/${cid}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delCourse.status).toBe(200);
    });
  });
});
