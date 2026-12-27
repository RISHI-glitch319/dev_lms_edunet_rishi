import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { setDb, type Database, type DatabaseClient } from "../src/db/pool.js";
import { seedDatabase } from "../src/db/seed.js";
import { emailWorker } from "../src/workers/emailWorker.js";

const createPgliteAdapter = (pg: PGlite): Database => {
  const execOrQuery = async <T = Record<string, unknown>>(text: string, params?: unknown[]) => {
    const trimmed = text.trim().toUpperCase();
    if (!params?.length && (trimmed.includes(";\n") || (trimmed.startsWith("CREATE TABLE") && text.split(";").length > 2))) {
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

describe("Super Admin Architecture Modules D2, G, H, I", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let adminToken: string;
  let trainerToken: string;
  let studentToken: string;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    pg = new PGlite();
    db = createPgliteAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();

    const adminRes = await request(app)
      .post("/api/auth/login")
      .send({ role: "SUPER_ADMIN", email: "admin@edunet.org", password: "Admin@123" });
    adminToken = adminRes.body.data.token;

    const trainerRes = await request(app)
      .post("/api/auth/login")
      .send({ role: "TRAINER", email: "meena.iyer@edunet.org", password: "Trainer@123" });
    trainerToken = trainerRes.body.data.token;

    const studentRes = await request(app)
      .post("/api/auth/login")
      .send({ role: "STUDENT", email: "student@edunet.org", password: "Student@123" });
    studentToken = studentRes.body.data.token;
  });

  afterAll(async () => {
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("Module D2: builds question bank, enforces INSUFFICIENT_BANK_QUESTIONS & QUESTION_IN_USE, imports CSV, and resolves flags", async () => {
    const courseRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "D2 Assessment Course", description: "Bank test" });
    const courseId = courseRes.body.data.id as number;

    const modRes = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Mod 1")
      .field("material_type", "VIDEO_LINK")
      .field("material_url", "https://example.com/v1");
    const modId = modRes.body.data.id as number;

    await request(app)
      .patch(`/api/courses/${courseId}/publish`)
      .set("Authorization", `Bearer ${adminToken}`);

    // Create 1 MCQ
    const q1Res = await request(app)
      .post(`/api/courses/${courseId}/questions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        module_id: modId,
        question_text: "What is 2+2?",
        option_a: "3",
        option_b: "4",
        option_c: "5",
        option_d: "6",
        correct_option: "B",
      });
    expect(q1Res.status).toBe(201);
    const q1Id = q1Res.body.data.id as number;

    // Create test requiring 2 questions -> marking READY fails with INSUFFICIENT_BANK_QUESTIONS
    const testRes = await request(app)
      .post(`/api/courses/${courseId}/tests`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Quiz 1", module_ids: [modId], question_count: 2, duration_min: 15, shuffle: true });
    expect(testRes.status).toBe(201);
    const testId = testRes.body.data.id as number;

    const notEnoughRes = await request(app)
      .patch(`/api/tests/${testId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "READY" });
    expect(notEnoughRes.status).toBe(400);
    expect(notEnoughRes.body.error_code).toBe("INSUFFICIENT_BANK_QUESTIONS");

    // Import 2 more MCQs via CSV -> mark READY succeeds
    const mcqCsv = [
      "module_id,question_text,option_a,option_b,option_c,option_d,correct_option",
      `${modId},Capital of India?,Mumbai,Delhi,Chennai,Kolkata,B`,
      `${modId},Python keyword?,def,func,fn,proc,A`,
    ].join("\n");
    const importRes = await request(app)
      .post(`/api/courses/${courseId}/questions/import`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from(mcqCsv, "utf8"), { filename: "mcqs.csv", contentType: "text/csv" });
    expect(importRes.status).toBe(201);
    expect(importRes.body.data.created_count).toBe(2);

    const readyRes = await request(app)
      .patch(`/api/tests/${testId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "READY" });
    expect(readyRes.status).toBe(200);
    expect(readyRes.body.data.status).toBe("READY");

    // Schedule an open test on a batch -> editing q1 returns 409 QUESTION_IN_USE, retiring succeeds
    const programs = await request(app).get("/api/programs").set("Authorization", `Bearer ${adminToken}`);
    const insts = await request(app).get("/api/institutions").set("Authorization", `Bearer ${adminToken}`);
    const meena = (await request(app).get("/api/users?role=TRAINER").set("Authorization", `Bearer ${adminToken}`))
      .body.data.users.find((u: { email: string }) => u.email === "meena.iyer@edunet.org");

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programs.body.data[0].id,
        institution_id: insts.body.data[0].id,
        course_id: courseId,
        trainer_id: meena.id,
        start_date: "2026-12-20",
        end_date: "2027-02-20",
      });
    const batchId = batchRes.body.data.id as number;

    const schedRes = await request(app)
      .post(`/api/batches/${batchId}/test-schedules`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        test_id: testId,
        open_at: new Date(Date.now() - 60_000).toISOString(),
        close_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(schedRes.status).toBe(201);

    const editInOpen = await request(app)
      .patch(`/api/courses/${courseId}/questions/${q1Id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ question_text: "Changed text" });
    expect(editInOpen.status).toBe(409);
    expect(editInOpen.body.error_code).toBe("QUESTION_IN_USE");

    const retireOk = await request(app)
      .patch(`/api/courses/${courseId}/questions/${q1Id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ is_retired: true });
    expect(retireOk.status).toBe(200);
    expect(retireOk.body.data.is_retired).toBe(true);

    // Flag queue + resolve
    await db.query(
      `INSERT INTO question_flags (question_id, flagged_by, batch_id, reason)
       VALUES ($1, $2, $3, 'Two options look right')`,
      [q1Id, meena.id, batchId],
    );
    const flagsRes = await request(app)
      .get("/api/admin/question-flags?status=OPEN")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(flagsRes.status).toBe(200);
    expect(flagsRes.body.data.length).toBe(1);

    const resolvedRes = await request(app)
      .patch(`/api/admin/question-flags/${flagsRes.body.data[0].id}/resolve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ resolution_note: "Retired question" });
    expect(resolvedRes.status).toBe(200);
    expect(resolvedRes.body.data.status).toBe("RESOLVED");
  });

  it("Module G & H: closes batch with 4-gate check, issues QR PDF, verifies publicly, and exports reports", async () => {
    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Cert Gate Program",
        sponsor: "Shell India",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 70,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: true,
      });
    const programId = progRes.body.data.id as number;
    const insts = await request(app).get("/api/institutions").set("Authorization", `Bearer ${adminToken}`);
    const trainer = (await request(app).get("/api/users?role=TRAINER").set("Authorization", `Bearer ${adminToken}`))
      .body.data.users.find((u: { email: string }) => u.email === "meena.iyer@edunet.org");

    const courseRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Cert Course", description: "4 gates" });
    const courseId = courseRes.body.data.id as number;
    const mod1 = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Only Mod")
      .field("material_type", "VIDEO_LINK")
      .field("material_url", "https://example.com/only");
    const mod1Id = mod1.body.data.id as number;
    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: insts.body.data[0].id,
        course_id: courseId,
        trainer_id: trainer.id,
        start_date: "2026-12-20",
        end_date: "2027-02-20",
      });
    const batchId = batchRes.body.data.id as number;

    const studentUser = (await request(app).get("/api/users?q=student@edunet.org").set("Authorization", `Bearer ${adminToken}`))
      .body.data.users[0];
    const failUser = (await request(app).get("/api/users?q=kiran.fail@psg.ac.in").set("Authorization", `Bearer ${adminToken}`))
      .body.data.users[0];

    await db.query(
      `INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2), ($1, $3)`,
      [batchId, studentUser.id, failUser.id],
    );

    // Module progress for passing student (also triggers MODULE_HAS_PROGRESS if deleting mod1)
    await db.query(
      `INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`,
      [batchId, studentUser.id, mod1Id],
    );

    // Attendance 100% for studentUser, 0% for failUser
    const sess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2026-12-21', 'Day 1', $2) RETURNING id`,
      [batchId, trainer.id],
    );
    await db.query(
      `INSERT INTO attendance_records (session_id, student_id, present)
       VALUES ($1, $2, TRUE), ($1, $3, FALSE)`,
      [sess.rows[0].id, studentUser.id, failUser.id],
    );

    // Test + attempts
    const tRes = await request(app)
      .post(`/api/courses/${courseId}/tests`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Final", module_ids: [], question_count: 1, duration_min: 10 });
    const testId = tRes.body.data.id as number;
    await db.query(
      `INSERT INTO test_schedules (batch_id, test_id, open_at, close_at)
       VALUES ($1, $2, NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 hour')`,
      [batchId, testId],
    );
    await db.query(
      `INSERT INTO test_attempts (batch_id, test_id, student_id, attempt_number, score_pct, passed, status)
       VALUES ($1, $2, $3, 1, 82, TRUE, 'SUBMITTED'), ($1, $2, $4, 1, 52, FALSE, 'SUBMITTED')`,
      [batchId, testId, studentUser.id, failUser.id],
    );

    // Project approved for studentUser
    const team = await db.query<{ id: number }>(
      `INSERT INTO project_teams (batch_id, team_code, name, leader_id, is_solo)
       VALUES ($1, 'SOLO-CERT-1', 'Solo', $2, TRUE) RETURNING id`,
      [batchId, studentUser.id],
    );
    await db.query(
      `INSERT INTO project_team_members (team_id, batch_id, student_id) VALUES ($1, $2, $3)`,
      [team.rows[0].id, batchId, studentUser.id],
    );
    await db.query(
      `INSERT INTO project_submissions (team_id, status, score) VALUES ($1, 'APPROVED', 90)`,
      [team.rows[0].id],
    );

    // Close preview
    const previewRes = await request(app)
      .get(`/api/batches/${batchId}/close-preview`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body.data.eligible_count).toBe(1);
    expect(previewRes.body.data.ineligible_count).toBe(1);

    // Close batch -> issues 1 certificate
    const closeRes = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closeRes.status).toBe(200);
    expect(closeRes.body.data.status).toBe("CLOSED");

    // Eligible student downloads PDF
    const pdfRes = await request(app)
      .get(`/api/student/batches/${batchId}/certificate`)
      .set("Authorization", `Bearer ${studentToken}`);
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");

    // Public verify works without auth & rejects guessed UID
    const certRow = await db.query<{ certificate_uid: string }>(
      `SELECT certificate_uid FROM certificates WHERE batch_id = $1 AND student_id = $2`,
      [batchId, studentUser.id],
    );
    const uid = certRow.rows[0].certificate_uid;

    const verifyOk = await request(app).get(`/api/public/verify/${uid}`);
    expect(verifyOk.status).toBe(200);
    expect(verifyOk.body.data.status).toBe("VALID");
    expect(verifyOk.body.data.program_name).toBe("Cert Gate Program");

    const verifyBad = await request(app).get("/api/public/verify/NOT-A-REAL-ID");
    expect(verifyBad.status).toBe(404);

    // Module H: Reports & CSV Export (ELAM-179 shape + legacy totals)
    const repRes = await request(app)
      .get(`/api/admin/reports?program_id=${programId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(repRes.status).toBe(200);
    expect(repRes.body.data).toMatchObject({
      total_programs: 1,
      total_batches: 1,
      total_students: 2,
      avg_attendance_pct: 50,
      completion_pct: 50,
      certification_rate_pct: 50,
      generated_at: expect.any(String),
    });
    expect(repRes.body.data.rows).toHaveLength(1);
    expect(repRes.body.data.rows[0]).toMatchObject({
      batch_id: batchId,
      program_name: "Cert Gate Program",
      students: 2,
      attendance_pct: 50,
      completion_pct: 50,
      certification_pct: 50,
    });
    expect(repRes.body.data.totals.total_batches).toBe(1);

    // Non-admin blocked from admin reports and CSV export
    const trainerRepRes = await request(app)
      .get("/api/admin/reports")
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(trainerRepRes.status).toBe(403);
    expect(trainerRepRes.body.error_code).toBe("FORBIDDEN");

    const studentExportRes = await request(app)
      .get("/api/admin/reports/export.csv")
      .set("Authorization", `Bearer ${studentToken}`);
    expect(studentExportRes.status).toBe(403);
    expect(studentExportRes.body.error_code).toBe("FORBIDDEN");

    // Non-existent institution filter returns 404 NOT_FOUND; existing empty institution returns null percentages cleanly
    const missingFilterRep = await request(app)
      .get("/api/admin/reports?institution_id=999999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingFilterRep.status).toBe(404);
    expect(missingFilterRep.body.error_code).toBe("NOT_FOUND");

    const emptyInstRes = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Empty Filter College",
        code: "EMPTY-FILTER-01",
        state: "Kerala",
        district: "Kochi",
        contact_person: "Dr. Menon",
        contact_phone: "9898111222",
        contact_email: "empty@college.edu",
      });
    expect(emptyInstRes.status).toBe(201);

    const emptyFilterRep = await request(app)
      .get(`/api/admin/reports?institution_id=${emptyInstRes.body.data.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyFilterRep.status).toBe(200);
    expect(emptyFilterRep.body.data).toMatchObject({
      total_programs: 0,
      total_batches: 0,
      total_students: 0,
      avg_attendance_pct: null,
      completion_pct: null,
      certification_rate_pct: null,
      rows: [],
    });

    const csvRes = await request(app)
      .get(`/api/admin/reports/export.csv?program_id=${programId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(csvRes.status).toBe(200);
    expect(csvRes.headers["content-type"]).toContain("text/csv");
    expect(csvRes.headers["content-disposition"]).toContain("edunet-sponsor-report.csv");
    expect(csvRes.text.startsWith("\uFEFFbatch_code,program,institution,students,attendance_pct,completion_pct,certification_pct")).toBe(true);
    expect(csvRes.text).toContain("Cert Gate Program");

    // Empty filter parameters and invalid filter IDs handled consistently
    const emptyCsvRes = await request(app)
      .get("/api/admin/reports/export.csv?program_id=&institution_id=")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyCsvRes.status).toBe(200);
    expect(emptyCsvRes.headers["content-type"]).toContain("text/csv");

    const badCsvFilter = await request(app)
      .get("/api/admin/reports/export.csv?program_id=not-an-id")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(badCsvFilter.status).toBe(400);

    // Admin Dashboard Overview API across Programs, Institutions, Courses, Batches, and Users
    expect((await request(app).get("/api/admin/dashboard")).status).toBe(401);
    expect(
      (await request(app).get("/api/admin/dashboard").set("Authorization", `Bearer ${trainerToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get("/api/admin/dashboard/overview").set("Authorization", `Bearer ${studentToken}`)).status,
    ).toBe(403);

    const dashRes = await request(app)
      .get("/api/admin/dashboard")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(dashRes.status).toBe(200);
    expect(dashRes.body.data).toMatchObject({
      programs: { total: expect.any(Number), active: expect.any(Number), archived: expect.any(Number) },
      institutions: { total: expect.any(Number), active: expect.any(Number), archived: expect.any(Number) },
      courses: { total: expect.any(Number), published: expect.any(Number), draft: expect.any(Number) },
      batches: { total: expect.any(Number), active: expect.any(Number), closed: expect.any(Number) },
      users: {
        total: expect.any(Number),
        active: expect.any(Number),
        inactive: expect.any(Number),
        locked: expect.any(Number),
        super_admins: expect.any(Number),
        trainers: expect.any(Number),
        students: expect.any(Number),
        failed_invites: expect.any(Number),
        pending_invites: expect.any(Number),
      },
      generated_at: expect.any(String),
    });
    expect(dashRes.body.data.programs.total).toBeGreaterThanOrEqual(1);
    expect(dashRes.body.data.institutions.total).toBeGreaterThanOrEqual(1);
    expect(dashRes.body.data.courses.total).toBeGreaterThanOrEqual(1);
    expect(dashRes.body.data.batches.total).toBeGreaterThanOrEqual(1);
    expect(dashRes.body.data.users.total).toBeGreaterThanOrEqual(3);
    expect(Array.isArray(dashRes.body.data.recent_batches)).toBe(true);

    const dashAliasRes = await request(app)
      .get("/api/admin/dashboard/overview")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(dashAliasRes.status).toBe(200);
    expect(dashAliasRes.body.data.total_programs).toBe(dashRes.body.data.total_programs);
  });

  it("Module I: handles inbox requests, announcements (with ENTITY_HAS_LINKED_RECORDS guard), messages, and live sessions", async () => {
    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Linked Program",
        sponsor: "IBM",
        eligibility_years: [2, 3],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 70,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: 1,
      });
    const programId = progRes.body.data.id as number;

    const annRes = await request(app)
      .post("/api/announcements")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        audience: "PROGRAM",
        program_id: programId,
        title: "Welcome",
        body: "Classes start Monday",
        send_email: false,
        copy_trainers: true,
      });
    expect(annRes.status).toBe(201);

    // Program with linked announcement cannot be deleted -> ENTITY_HAS_LINKED_RECORDS
    const delLinked = await request(app)
      .delete(`/api/programs/${programId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delLinked.status).toBe(409);
    expect(delLinked.body.error_code).toBe("ENTITY_HAS_LINKED_RECORDS");

    // Admin requests (FIX_DETAILS approve + notification)
    const student = (await request(app).get("/api/users?q=student@edunet.org").set("Authorization", `Bearer ${adminToken}`))
      .body.data.users[0];
    const reqInsert = await db.query<{ id: number }>(
      `INSERT INTO admin_requests (type, requested_by, student_id, payload_json, reason)
       VALUES ('PROFILE_CORRECTION', $1, $1, '{"branch":"Information Technology"}'::jsonb, 'Fix branch')
       RETURNING id`,
      [student.id],
    );
    const reqId = reqInsert.rows[0].id;

    const approveRes = await request(app)
      .post(`/api/admin/requests/${reqId}/approve`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ decision_note: "Updated branch" });
    expect(approveRes.status).toBe(200);
    expect(approveRes.body.data.status).toBe("APPROVED");

    // Live classes by Admin on a batch
    const batch = (await request(app).get("/api/batches").set("Authorization", `Bearer ${adminToken}`)).body.data[0];
    const liveRes = await request(app)
      .post(`/api/batches/${batch.id}/live-sessions`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Orientation",
        meeting_url: "https://teams.microsoft.com/l/meetup-join/demo",
        starts_at: "2027-01-10T10:00:00Z",
        ends_at: "2027-01-10T11:00:00Z",
      });
    expect(liveRes.status).toBe(201);

    const msgRes = await request(app)
      .get("/api/admin/messages")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(msgRes.status).toBe(200);
  });
});
