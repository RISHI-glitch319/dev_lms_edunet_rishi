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
import { certificationService } from "../src/services/certificationService.js";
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

describe("Batch Closure & Certificate Eligibility Evaluation", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let originalCertsDir: string;
  let tempCertsDir: string;

  let adminToken = "";
  let trainerToken = "";
  let trainerId = 0;
  let instId = 0;
  let courseId = 0;
  let modId = 0;

  const students: Array<{ id: number; token: string; email: string; name: string }> = [];

  const login = async (role: "SUPER_ADMIN" | "TRAINER" | "STUDENT", email: string, password: string) => {
    const res = await request(app).post("/api/auth/login").send({ role, email, password });
    expect(res.status).toBe(200);
    return res.body.data as { token: string; user: { id: number } };
  };

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    originalCertsDir = env.CERTIFICATES_DIR;
    tempCertsDir = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-certs-t47-"));
    env.CERTIFICATES_DIR = tempCertsDir;
    pg = new PGlite();
    db = createPgliteAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();

    adminToken = (await login("SUPER_ADMIN", "admin@edunet.org", "Admin@123")).token;
    const tr = await login("TRAINER", "meena.iyer@edunet.org", "Trainer@123");
    trainerToken = tr.token;
    trainerId = tr.user.id;

    instId = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0].id;

    const cRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Certification Eval Course", description: "Course for cert gate testing" });
    expect(cRes.status).toBe(201);
    courseId = cRes.body.data.id as number;

    const mRes = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Core Module")
      .field("material_type", "VIDEO_LINK")
      .field("material_url", "https://example.com/core");
    expect(mRes.status).toBe(201);
    modId = mRes.body.data.id as number;

    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    for (let i = 1; i <= 5; i++) {
      const email = `cert.stu${i}@edunet.org`;
      const phone = `989400000${i}`;
      const uRes = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: `Cert Student ${i}`,
          email,
          phone,
          role: "STUDENT",
          year: 3,
          branch: "Computer Science",
          gender: "FEMALE",
        });
      expect(uRes.status).toBe(201);
      const id = uRes.body.data.id as number;
      await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
        await hashPassword("Student@123"),
        id,
      ]);
      const logged = await login("STUDENT", email, "Student@123");
      students.push({ id, token: logged.token, email, name: `Cert Student ${i}` });
    }
  });

  afterAll(async () => {
    env.CERTIFICATES_DIR = originalCertsDir;
    fs.rmSync(tempCertsDir, { recursive: true, force: true });
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("enforces Super Admin RBAC, evaluates program thresholds & Epic 3 batch tests, records reasons, and prevents duplicate certs", async () => {
    const pRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Full Gate Cert Program",
        sponsor: "Edunet Foundation",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "BOTH",
        max_team_size: 3,
        project_required: true,
      });
    expect(pRes.status).toBe(201);

    const bRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: pRes.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(bRes.status).toBe(201);
    const batchId = bRes.body.data.id as number;

    for (const s of students) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, s.id]);
    }

    // RBAC & invalid/nonexistent ID checks
    expect((await request(app).post(`/api/batches/${batchId}/close`)).status).toBe(401);
    expect(
      (await request(app).post(`/api/batches/${batchId}/close`).set("Authorization", `Bearer ${trainerToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).post(`/api/batches/${batchId}/close`).set("Authorization", `Bearer ${students[0].token}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/batches/${batchId}/close-preview`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).post(`/api/batches/999999/close`).set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(404);
    expect(
      (await request(app).post(`/api/batches/abc/close`).set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(400);

    // Before closing: GET /batches/:id/certificates and /admin/batches/:id/eligibility return 409; student certificate-status returns PENDING
    expect(
      (await request(app).get(`/api/batches/${batchId}/certificates`).set("Authorization", `Bearer ${adminToken}`))
        .status,
    ).toBe(409);
    const adminEligBefore = await request(app)
      .get(`/api/admin/batches/${batchId}/eligibility`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminEligBefore.status).toBe(409);
    expect(adminEligBefore.body.error_code).toBe("BATCH_NOT_CLOSED");
    const pendingRes = await request(app)
      .get(`/api/student/batches/${batchId}/certificate-status`)
      .set("Authorization", `Bearer ${students[0].token}`);
    expect(pendingRes.status).toBe(200);
    expect(pendingRes.body.data.status).toBe("PENDING");

    // 4 attendance sessions:
    // s0: 4/4 (100%), s1: 2/4 (50% < 75%), s2: 4/4 (100%), s3: 4/4 (100%), s4: 3/4 (75%)
    for (let d = 1; d <= 4; d++) {
      const sRow = await db.query<{ id: number }>(
        `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
         VALUES ($1, $2, $3, $4) RETURNING id`,
        [batchId, `2027-02-0${d}`, `Session ${d}`, trainerId],
      );
      const sessId = sRow.rows[0].id;
      const statuses = [true, d <= 2, true, true, d <= 3];
      for (let i = 0; i < 5; i++) {
        await db.query(
          `INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, $3)`,
          [sessId, students[i].id, statuses[i]],
        );
      }
    }

    // Course modules completed for s0, s1, s2, s3; NOT s4
    for (const s of [students[0], students[1], students[2], students[3]]) {
      await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
        batchId,
        s.id,
        modId,
      ]);
    }

    // Epic 3 batch test in `tests` (published, no legacy test_schedules row!)
    const testInsert = await db.query<{ id: number }>(
      `INSERT INTO tests (course_id, batch_id, title, question_count, duration_min, is_published, opens_at, closes_at, opened_at)
       VALUES ($1, $2, 'Batch Final Exam', 10, 30, TRUE, NOW() - INTERVAL '2 hours', NOW() + INTERVAL '2 hours', NOW() - INTERVAL '2 hours')
       RETURNING id`,
      [courseId, batchId],
    );
    const batchTestId = testInsert.rows[0].id;

    // s0: attempt1=45%, retake attempt2=88% (>= 60%) -> PASS
    // s1: 72% (fails attendance only)
    // s2: 40% (< 60%) -> FAIL score
    // s3: only IN_PROGRESS incomplete attempt -> FAIL incomplete test
    // s4: 80%, passes attendance & project, fails modules
    await db.query(
      `INSERT INTO test_attempts (batch_id, test_id, student_id, attempt_number, score_pct, passed, status)
       VALUES
         ($1, $2, $3, 1, 45, FALSE, 'SUBMITTED'),
         ($1, $2, $3, 2, 88, TRUE, 'SUBMITTED'),
         ($1, $2, $4, 1, 72, TRUE, 'SUBMITTED'),
         ($1, $2, $5, 1, 40, FALSE, 'SUBMITTED'),
         ($1, $2, $6, 1, NULL, NULL, 'IN_PROGRESS'),
         ($1, $2, $7, 1, 80, TRUE, 'AUTO_SUBMITTED')`,
      [batchId, batchTestId, students[0].id, students[1].id, students[2].id, students[3].id, students[4].id],
    );

    // Projects: s0 (Solo APPROVED), s1 (Solo APPROVED), s2 (Solo APPROVED), s3 (Solo NEEDS_CHANGES), s4 (Solo APPROVED)
    for (let i = 0; i < 5; i++) {
      const reg = await db.query<{ id: number }>(
        `INSERT INTO project_solo_registrations (batch_id, student_id) VALUES ($1, $2) RETURNING id`,
        [batchId, students[i].id],
      );
      await db.query(
        `INSERT INTO project_submissions (batch_id, solo_registration_id, submitted_by, github_url, status, is_latest)
         VALUES ($1, $2, $3, $4, $5, TRUE)`,
        [batchId, reg.rows[0].id, students[i].id, `https://github.com/edunet-org/cert-s${i}`, i === 3 ? "NEEDS_CHANGES" : "APPROVED"],
      );
    }

    // Preview confirms 1 eligible (s0) and 4 ineligible with exact reasons
    const previewRes = await request(app)
      .get(`/api/batches/${batchId}/close-preview`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data).toMatchObject({
      batch_id: batchId,
      status: "ACTIVE",
      total_students: 5,
      eligible_count: 1,
      ineligible_count: 4,
    });

    // Close batch concurrently -> exactly one 200 and one 409; no duplicate certs!
    const [closeA, closeB] = await Promise.all([
      request(app).post(`/api/batches/${batchId}/close`).set("Authorization", `Bearer ${adminToken}`),
      request(app).post(`/api/batches/${batchId}/close`).set("Authorization", `Bearer ${adminToken}`),
    ]);
    expect([closeA.status, closeB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const okClose = closeA.status === 200 ? closeA : closeB;

    expect(okClose.body.data).toMatchObject({
      status: "CLOSED",
      cert_generation_status: "COMPLETED",
      eligible_count: 1,
      ineligible_count: 4,
    });

    const evalStudents = okClose.body.data.students as Array<{
      student_id: number;
      is_eligible: boolean;
      eligibility_status: string;
      rejection_reasons: string[];
      certificate_uid: string | null;
      best_score_pct: number | null;
    }>;
    const byId = new Map(evalStudents.map((s) => [s.student_id, s]));

    expect(byId.get(students[0].id)).toMatchObject({
      is_eligible: true,
      eligibility_status: "ELIGIBLE",
      best_score_pct: 88,
      rejection_reasons: [],
    });
    expect(byId.get(students[0].id)!.certificate_uid).toMatch(/^EDU-/);

    expect(byId.get(students[1].id)!.is_eligible).toBe(false);
    expect(byId.get(students[1].id)!.certificate_uid).toBeNull();
    expect(byId.get(students[1].id)!.rejection_reasons).toEqual(["Attendance 50%, needed 75%"]);

    expect(byId.get(students[2].id)!.is_eligible).toBe(false);
    expect(byId.get(students[2].id)!.rejection_reasons).toEqual(["Score 40%, needed 60%"]);

    expect(byId.get(students[3].id)!.is_eligible).toBe(false);
    expect(byId.get(students[3].id)!.rejection_reasons).toEqual([
      "Test attempt incomplete/ungraded, needed 60%",
      "Project status is NEEDS_CHANGES, Approved required",
    ]);

    expect(byId.get(students[4].id)!.is_eligible).toBe(false);
    expect(byId.get(students[4].id)!.rejection_reasons).toEqual(["Modules 0 of 1"]);

    // Repeated generation call is idempotent: preserves original UID and creates no duplicates
    const origUid = byId.get(students[0].id)!.certificate_uid!;
    const regenRes = await request(app)
      .post(`/api/batches/${batchId}/certificates/generate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(regenRes.status).toBe(200);
    const regenS0 = regenRes.body.data.students.find((x: { student_id: number }) => x.student_id === students[0].id);
    expect(regenS0.certificate_uid).toBe(origUid);

    const dbCerts = await db.query<{ student_id: number; certificate_uid: string | null; is_eligible: boolean }>(
      `SELECT student_id, certificate_uid, is_eligible FROM certificates WHERE batch_id = $1`,
      [batchId],
    );
    expect(dbCerts.rows).toHaveLength(5);
    expect(dbCerts.rows.filter((r) => r.certificate_uid !== null)).toHaveLength(1);

    // Persisted admin certificate listing matches
    const adminCertsRes = await request(app)
      .get(`/api/batches/${batchId}/certificates`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminCertsRes.status).toBe(200);
    expect(adminCertsRes.body.data.eligible_count).toBe(1);

    // Student endpoints: s0 gets ELIGIBLE + PDF + public verification; s2 gets NOT_ELIGIBLE + reasons + 403 on PDF
    const s0Status = await request(app)
      .get(`/api/student/batches/${batchId}/certificate-status`)
      .set("Authorization", `Bearer ${students[0].token}`);
    expect(s0Status.status).toBe(200);
    expect(s0Status.body.data).toMatchObject({
      status: "ELIGIBLE",
      is_eligible: true,
      certificate_uid: origUid,
      rejection_reasons: [],
    });

    const s2Status = await request(app)
      .get(`/api/student/batches/${batchId}/certificate-status`)
      .set("Authorization", `Bearer ${students[2].token}`);
    expect(s2Status.status).toBe(200);
    expect(s2Status.body.data).toMatchObject({
      status: "NOT_ELIGIBLE",
      is_eligible: false,
      certificate_uid: null,
      rejection_reasons: ["Score 40%, needed 60%"],
    });

    const s2Pdf = await request(app)
      .get(`/api/student/batches/${batchId}/certificate`)
      .set("Authorization", `Bearer ${students[2].token}`);
    expect(s2Pdf.status).toBe(403);
    expect(s2Pdf.body.details.reasons).toEqual(["Score 40%, needed 60%"]);

    const s2Summary = await request(app)
      .get(`/api/student/dashboard/summary`)
      .set("Authorization", `Bearer ${students[2].token}`);
    expect(s2Summary.status).toBe(200);
    const certSummary = s2Summary.body.data.certificates.find(
      (c: { batch_id: number }) => c.batch_id === batchId,
    );
    expect(certSummary).toMatchObject({
      status: "NOT_ELIGIBLE",
      rejection_reasons: ["Score 40%, needed 60%"],
    });

    const verifyOk = await request(app).get(`/api/public/verify/${origUid}`);
    expect(verifyOk.status).toBe(200);
    expect(verifyOk.body.data).toMatchObject({
      status: "VALID",
      certificate: {
        studentName: expect.any(String),
        programName: "Full Gate Cert Program",
        issuedAt: expect.any(String),
      },
    });

    // Frontend-aligned Admin eligibility & Student enrollment certificate & Admin close routes
    const adminEligAfter = await request(app)
      .get(`/api/admin/batches/${batchId}/eligibility`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminEligAfter.status).toBe(200);
    expect(adminEligAfter.body.data).toMatchObject({
      status: "COMPLETED",
      summary: { evaluated: 5, eligible: 1, notEligible: 4 },
    });
    const eligS2 = adminEligAfter.body.data.students.find((x: { studentId: number }) => x.studentId === students[2].id);
    expect(eligS2).toMatchObject({
      status: "NOT_ELIGIBLE",
      reasons: [{ code: "ASSESSMENT_BELOW_MIN", message: "Score 40%, needed 60%", required: 60, actual: 40 }],
    });

    const s0Enrollments = await request(app)
      .get(`/api/student/enrollments`)
      .set("Authorization", `Bearer ${students[0].token}`);
    expect(s0Enrollments.status).toBe(200);
    const s0CertEnroll = s0Enrollments.body.data.find((e: { batch: { id: number } }) => e.batch.id === batchId);
    expect(s0CertEnroll.certificate).toMatchObject({
      status: "ISSUED",
      certificateUid: origUid,
      reasons: [],
    });

    const s2Enrollments = await request(app)
      .get(`/api/student/enrollments`)
      .set("Authorization", `Bearer ${students[2].token}`);
    const s2CertEnroll = s2Enrollments.body.data.find((e: { batch: { id: number } }) => e.batch.id === batchId);
    expect(s2CertEnroll.certificate).toMatchObject({
      status: "NOT_ELIGIBLE",
      certificateUid: null,
      reasons: [{ code: "ASSESSMENT_BELOW_MIN", message: "Score 40%, needed 60%" }],
    });

    // POST /api/admin/batches/:id/close rejects already-closed batch with BATCH_ALREADY_CLOSED & CORS exposes Content-Disposition
    const recloseAdmin = await request(app)
      .post(`/api/admin/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`)
      .set("Origin", "http://localhost:5173");
    expect(recloseAdmin.status).toBe(409);
    expect(recloseAdmin.body.error_code).toBe("BATCH_ALREADY_CLOSED");
    expect(recloseAdmin.headers["access-control-expose-headers"]).toContain("Content-Disposition");
  });

  it("handles missing attendance records cleanly and skips project gate when project_required is false", async () => {
    const pOptionalProj = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Optional Project Cert Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 60,
        pass_pct: 50,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(pOptionalProj.status).toBe(201);

    const b1Res = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: pOptionalProj.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(b1Res.status).toBe(201);
    const bNoAttId = b1Res.body.data.id as number;
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [bNoAttId, students[0].id]);

    // Closing batch with 0 attendance sessions when min_attendance_pct=60 flags missing attendance records
    const closeNoAtt = await request(app)
      .post(`/api/batches/${bNoAttId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closeNoAtt.status).toBe(200);
    expect(closeNoAtt.body.data.eligible_count).toBe(0);
    expect(closeNoAtt.body.data.students[0].rejection_reasons).toContain(
      "No attendance sessions recorded, needed 60%",
    );

    // Generating on ACTIVE batch is blocked with 409
    const b2Res = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: pOptionalProj.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    const bPassOptId = b2Res.body.data.id as number;
    expect(
      (
        await request(app)
          .post(`/api/batches/${bPassOptId}/certificates/generate`)
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(409);

    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2), ($1, $3)`, [
      bPassOptId,
      students[0].id,
      students[1].id,
    ]);
    await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
      bPassOptId,
      students[0].id,
      modId,
    ]);
    const sRow = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-03-01', 'Day 1', $2) RETURNING id`,
      [bPassOptId, trainerId],
    );
    await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
      sRow.rows[0].id,
      students[0].id,
    ]);

    // No project submitted, project_required=false -> s0 eligible & certified; s1 has missing attendance record + incomplete modules
    const closeOpt = await request(app)
      .post(`/api/batches/${bPassOptId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closeOpt.status).toBe(200);
    expect(closeOpt.body.data.eligible_count).toBe(1);
    expect(closeOpt.body.data.ineligible_count).toBe(1);
    const s0Opt = closeOpt.body.data.students.find((x: { student_id: number }) => x.student_id === students[0].id);
    const s1Opt = closeOpt.body.data.students.find((x: { student_id: number }) => x.student_id === students[1].id);
    expect(s0Opt.is_eligible).toBe(true);
    expect(s0Opt.rejection_reasons).toEqual([]);
    expect(s0Opt.certificate_uid).toMatch(/^EDU-/);
    expect(s1Opt.is_eligible).toBe(false);
    expect(s1Opt.rejection_reasons).toEqual([
      "Attendance not recorded for student, needed 60%",
      "Modules 0 of 1",
    ]);
  });

  it("keeps batch CLOSED and records FAILED eligibility state on initiation error, allowing retry without re-closing", async () => {
    const pRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Failure Recovery Cert Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 50,
        pass_pct: 50,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(pRes.status).toBe(201);

    const bRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: pRes.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(bRes.status).toBe(201);
    const batchId = bRes.body.data.id as number;

    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, students[0].id]);
    await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
      batchId,
      students[0].id,
      modId,
    ]);
    const sRow = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-04-01', 'Day 1', $2) RETURNING id`,
      [batchId, trainerId],
    );
    await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
      sRow.rows[0].id,
      students[0].id,
    ]);

    const spy = vi
      .spyOn(certificationService, "processBatchEligibilityAndCertificates")
      .mockRejectedValueOnce(new Error("Simulated transient DB failure"));

    const failedClose = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(failedClose.status).toBe(500);
    expect(failedClose.body.details).toMatchObject({
      batch_id: batchId,
      batch_status: "CLOSED",
      cert_generation_status: "FAILED",
    });
    spy.mockRestore();

    // Batch remains CLOSED with recorded error; repeated /close is blocked with 409
    const detailRes = await request(app)
      .get(`/api/batches/${batchId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.status).toBe("CLOSED");
    expect(detailRes.body.data.cert_generation_status).toBe("FAILED");
    expect(detailRes.body.data.cert_evaluation_error).toContain("Simulated transient DB failure");

    expect(
      (await request(app).post(`/api/batches/${batchId}/close`).set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(409);

    // Failed processing leaves zero certificates issued
    const certsBeforeRetry = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM certificates WHERE batch_id = $1`,
      [batchId],
    );
    expect(Number(certsBeforeRetry.rows[0].count)).toBe(0);

    // Enroll a 2nd student with no test attempt (and published test) to verify "Test not attempted" on retry
    const tFailBatch = await db.query<{ id: number }>(
      `INSERT INTO tests (course_id, batch_id, title, question_count, duration_min, is_published, opens_at, closes_at, opened_at)
       VALUES ($1, $2, 'Recovery Exam', 5, 15, TRUE, NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 hour', NOW() - INTERVAL '1 hour')
       RETURNING id`,
      [courseId, batchId],
    );
    await db.query(
      `INSERT INTO test_attempts (batch_id, test_id, student_id, attempt_number, score_pct, passed, status)
       VALUES ($1, $2, $3, 1, 85, TRUE, 'SUBMITTED')`,
      [batchId, tFailBatch.rows[0].id, students[0].id],
    );
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, students[2].id]);
    await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
      batchId,
      students[2].id,
      modId,
    ]);
    await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
      sRow.rows[0].id,
      students[2].id,
    ]);

    // Retry succeeds without a second batch closure
    const retryRes = await request(app)
      .post(`/api/batches/${batchId}/retry-certification`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data).toMatchObject({
      status: "CLOSED",
      cert_generation_status: "COMPLETED",
      eligible_count: 1,
      ineligible_count: 1,
    });
    const retryS0 = retryRes.body.data.students.find((x: { student_id: number }) => x.student_id === students[0].id);
    const retryS2 = retryRes.body.data.students.find((x: { student_id: number }) => x.student_id === students[2].id);
    expect(retryS0.certificate_uid).toMatch(/^EDU-/);
    expect(retryS2.is_eligible).toBe(false);
    expect(retryS2.certificate_uid).toBeNull();
    expect(retryS2.rejection_reasons).toEqual(["Test not attempted, needed 50%"]);
  });
});
