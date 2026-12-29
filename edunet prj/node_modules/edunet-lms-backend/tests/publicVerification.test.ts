import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { env } from "../src/config/env.js";
import { runMigrations } from "../src/db/migrate.js";
import { setDb, type Database, type DatabaseClient } from "../src/db/pool.js";
import { seedDatabase } from "../src/db/seed.js";
import { hashPassword } from "../src/utils/password.js";
import { emailWorker } from "../src/workers/emailWorker.js";

const createPgliteAdapter = (pg: PGlite): Database => {
  const execOrQuery = async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
    const trimmed = text.trim().toUpperCase();
    if (
      !params?.length &&
      (trimmed.includes(";\n") || (trimmed.startsWith("CREATE TABLE") && text.split(";").length > 2))
    ) {
      await pg.exec(text);
      return { rows: [] as T[], rowCount: 0 };
    }
    const res = await pg.query<T>(text, params);
    return { rows: res.rows, rowCount: res.affectedRows ?? res.rows.length };
  };
  return {
    query: execOrQuery,
    async connect(): Promise<DatabaseClient> {
      return { query: execOrQuery, release() {} };
    },
    async end() {
      await pg.close();
    },
  };
};

describe("T50 — Public Certificate Verification API (GET /api/public/verify/:certificateUid)", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let originalCertsDir: string;
  let tempCertsDir: string;

  let adminToken = "";
  let trainerId = 0;
  let instId = 0;
  let programId = 0;
  let courseId = 0;
  let modId = 0;
  let batchId = 0;
  let issuedStuId = 0;
  let eligibleUnissuedStuId = 0;
  let revokedStuId = 0;
  let issuedUid = "";
  let revokedUid = "";

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    originalCertsDir = env.CERTIFICATES_DIR;
    tempCertsDir = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-certs-t50-"));
    env.CERTIFICATES_DIR = tempCertsDir;

    pg = new PGlite();
    db = createPgliteAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();

    const adminLogin = await request(app)
      .post("/api/auth/login")
      .send({ role: "SUPER_ADMIN", email: "admin@edunet.org", password: "Admin@123" });
    adminToken = adminLogin.body.data.token;

    const trainerLogin = await request(app)
      .post("/api/auth/login")
      .send({ role: "TRAINER", email: "meena.iyer@edunet.org", password: "Trainer@123" });
    trainerId = trainerLogin.body.data.user.id;

    instId = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0].id;

    const pRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Public Verify Program",
        sponsor: "Edunet Partner",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 50,
        pass_pct: 50,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    programId = pRes.body.data.id;

    const cRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Public Verify Course", description: "Verification test course" });
    courseId = cRes.body.data.id;
    const mRes = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Mod 1")
      .field("material_type", "VIDEO_LINK")
      .field("material_url", "https://example.com/mod1");
    modId = mRes.body.data.id;
    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const mkStudent = async (name: string, email: string, phone: string) => {
      const uRes = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: name,
          email,
          phone,
          role: "STUDENT",
          year: 3,
          branch: "Computer Science",
          gender: "MALE",
        });
      const id = uRes.body.data.id as number;
      await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
        await hashPassword("Student@123"),
        id,
      ]);
      return id;
    };

    issuedStuId = await mkStudent("Verify Valid Student", "valid.t50@edunet.org", "9896000001");
    revokedStuId = await mkStudent("Verify Revoked Student", "revoked.t50@edunet.org", "9896000002");
    eligibleUnissuedStuId = await mkStudent("Verify Unissued Student", "unissued.t50@edunet.org", "9896000003");

    const bRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    batchId = bRes.body.data.id;

    for (const sid of [issuedStuId, revokedStuId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, sid]);
      await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
        batchId,
        sid,
        modId,
      ]);
    }
    const sess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-02-01', 'Day 1', $2) RETURNING id`,
      [batchId, trainerId],
    );
    for (const sid of [issuedStuId, revokedStuId]) {
      await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
        sess.rows[0].id,
        sid,
      ]);
    }

    const closeRes = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closeRes.status).toBe(200);

    const issuedRow = closeRes.body.data.students.find(
      (s: { student_id: number }) => s.student_id === issuedStuId,
    );
    const revokedRow = closeRes.body.data.students.find(
      (s: { student_id: number }) => s.student_id === revokedStuId,
    );
    issuedUid = issuedRow.certificate_uid;
    revokedUid = revokedRow.certificate_uid;

    // Revoke the second student's certificate
    await db.query(
      `UPDATE certificates SET status = 'REVOKED', revoked_at = NOW(), revoked_reason = 'Policy violation'
       WHERE batch_id = $1 AND student_id = $2`,
      [batchId, revokedStuId],
    );

    // Insert an ELIGIBLE-but-unissued certificate row with a UID, plus a NOT_ELIGIBLE row
    await db.query(
      `INSERT INTO certificates (certificate_uid, batch_id, program_id, student_id, is_eligible, status, rejection_reasons)
       VALUES ('EDU-UNISSUED00000000000000000001', $1, $2, $3, TRUE, 'ELIGIBLE', '[]'::jsonb)`,
      [batchId, programId, eligibleUnissuedStuId],
    );
    const notEligStu = await mkStudent("Verify NotEligible Student", "notelig.t50@edunet.org", "9896000004");
    await db.query(
      `INSERT INTO certificates (certificate_uid, batch_id, program_id, student_id, is_eligible, status, rejection_reasons, issued_at)
       VALUES ('EDU-NOTELIG000000000000000000001', $1, $2, $3, FALSE, 'NOT_ELIGIBLE', '["Attendance 0%, needed 50%"]'::jsonb, NOW())`,
      [batchId, programId, notEligStu],
    );
  });

  afterAll(async () => {
    env.CERTIFICATES_DIR = originalCertsDir;
    fs.rmSync(tempCertsDir, { recursive: true, force: true });
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("verifies ISSUED certificates without auth, omits sensitive data, and rejects unknown, malformed, unissued & revoked UIDs", async () => {
    // 1. Valid ISSUED certificate returns public details without Authorization header
    const validRes = await request(app).get(`/api/public/verify/${issuedUid}`);
    expect(validRes.status).toBe(200);
    expect(validRes.body.success).toBe(true);
    expect(validRes.body.data).toMatchObject({
      status: "VALID",
      certificate_uid: issuedUid,
      student_name: "Verify Valid Student",
      program_name: "Public Verify Program",
      sponsor: "Edunet Partner",
    });
    expect(validRes.body.data.issued_at).toBeTruthy();
    expect(validRes.body.data.institution_name).toBeTruthy();

    // Ensure sensitive student & internal metadata fields are NOT exposed
    const keys = Object.keys(validRes.body.data);
    for (const forbidden of [
      "email",
      "phone",
      "student_id",
      "user_id",
      "batch_id",
      "storage_path",
      "signature",
      "pdf_sha256",
      "rejection_reasons",
      "attendance_pct",
      "best_score_pct",
    ]) {
      expect(keys).not.toContain(forbidden);
    }

    // 2. Unknown UID returns 404 NOT_FOUND
    const unknownRes = await request(app).get("/api/public/verify/EDU-DOESNOTEXIST123456");
    expect(unknownRes.status).toBe(404);
    expect(unknownRes.body.error_code).toBe("NOT_FOUND");

    // 3. Missing UID and whitespace/oversized malformed UIDs return 400 VALIDATION_ERROR (never 401)
    const missingRes = await request(app).get("/api/public/verify/");
    expect(missingRes.status).toBe(400);
    expect(missingRes.body.error_code).toBe("VALIDATION_ERROR");
    const blankRes = await request(app).get("/api/public/verify/%20%20%20");
    expect(blankRes.status).toBe(400);
    expect(blankRes.body.error_code).toBe("VALIDATION_ERROR");

    const tooLongRes = await request(app).get(`/api/public/verify/${"A".repeat(150)}`);
    expect(tooLongRes.status).toBe(400);
    expect(tooLongRes.body.error_code).toBe("VALIDATION_ERROR");

    const ctrlRes = await request(app).get("/api/public/verify/EDU%0A123");
    expect(ctrlRes.status).toBe(400);
    expect(ctrlRes.body.error_code).toBe("VALIDATION_ERROR");

    // 4. Unissued ELIGIBLE and NOT_ELIGIBLE certificates are never reported as VALID
    const unissuedRes = await request(app).get("/api/public/verify/EDU-UNISSUED00000000000000000001");
    expect(unissuedRes.status).toBe(404);
    expect(unissuedRes.body.error_code).toBe("NOT_FOUND");

    const notEligRes = await request(app).get("/api/public/verify/EDU-NOTELIG000000000000000000001");
    expect(notEligRes.status).toBe(404);
    expect(notEligRes.body.error_code).toBe("NOT_FOUND");

    // 5. REVOKED certificate is never reported as VALID
    const revokedRes = await request(app).get(`/api/public/verify/${revokedUid}`);
    expect(revokedRes.status).toBe(404);

    // 6. Backend query error returns clean 500 without leaking internals
    const origQuery = db.query.bind(db);
    const dbSpy = vi.spyOn(db, "query").mockRejectedValueOnce(new Error("Simulated DB outage"));
    const errRes = await request(app).get(`/api/public/verify/${issuedUid}`);
    dbSpy.mockRestore();
    expect(errRes.status).toBe(500);
    expect(JSON.stringify(errRes.body)).not.toContain("Simulated DB outage");
    void origQuery;
  });
});
