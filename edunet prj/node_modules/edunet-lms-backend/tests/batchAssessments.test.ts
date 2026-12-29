import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { setDb, type Database, type DatabaseClient } from "../src/db/pool.js";
import { seedDatabase } from "../src/db/seed.js";
import { batchAssessmentService, validateQuestionBankCapacity } from "../src/services/batchAssessmentService.js";
import { hashPassword } from "../src/utils/password.js";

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
      return {
        query: execOrQuery,
        release: () => undefined,
      };
    },
  };
};

describe("Epic 3 Batch Assessments (ELAM-191..196)", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  let adminToken = "";
  let trainerAToken = "";
  let trainerBToken = "";
  let studentAToken = "";
  let studentBToken = "";
  let studentCToken = "";

  let trainerAId = 0;
  let trainerBId = 0;
  let studentAId = 0;
  let studentBId = 0;
  let studentCId = 0;

  let programId = 0;
  let batchId = 0;
  let closedBatchId = 0;

  let q1Id = 0;
  let q2Id = 0;
  let q3Id = 0;
  let q4Id = 0;

  const login = async (role: string, email: string, password: string) => {
    const res = await request(app).post("/api/auth/login").send({ role, email, password });
    expect(res.status).toBe(200);
    return res.body.data as { token: string; user: { id: number } };
  };

  const addQuestion = async (n: number, correct: "A" | "B" | "C" | "D" = "B") => {
    const res = await request(app)
      .post(`/api/batches/${batchId}/questions`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        question_text: `Assessment Question #${n}`,
        option_a: "Wrong A",
        option_b: correct === "B" ? "Right B" : "Opt B",
        option_c: correct === "C" ? "Right C" : "Opt C",
        option_d: "Opt D",
        correct_option: correct,
      });
    expect(res.status).toBe(201);
    return res.body.data.id as number;
  };

  beforeAll(async () => {
    pg = new PGlite();
    db = createPgliteAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();

    const adminAuth = await login("SUPER_ADMIN", "admin@edunet.org", "Admin@123");
    adminToken = adminAuth.token;

    const createUser = async (payload: Record<string, unknown>, password: string) => {
      const res = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send(payload);
      expect(res.status).toBe(201);
      const id = res.body.data.id as number;
      const hash = await hashPassword(password);
      await db.query(
        `UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`,
        [hash, id],
      );
      const logged = await login(String(payload.role), String(payload.email), password);
      return { id, token: logged.token };
    };

    const trA = await createUser(
      { full_name: "Assess Trainer A", email: "assess.tr.a@edunet.org", phone: "9855000001", role: "TRAINER" },
      "Trainer@123",
    );
    trainerAId = trA.id;
    trainerAToken = trA.token;

    const trB = await createUser(
      { full_name: "Assess Trainer B", email: "assess.tr.b@edunet.org", phone: "9855000002", role: "TRAINER" },
      "Trainer@123",
    );
    trainerBId = trB.id;
    trainerBToken = trB.token;

    const stA = await createUser(
      {
        full_name: "Assess Student A",
        email: "assess.stu.a@edunet.org",
        phone: "9855000003",
        role: "STUDENT",
        year: 2,
        branch: "Computer Science",
        gender: "FEMALE",
      },
      "Student@123",
    );
    studentAId = stA.id;
    studentAToken = stA.token;

    const stB = await createUser(
      {
        full_name: "Assess Student B",
        email: "assess.stu.b@edunet.org",
        phone: "9855000004",
        role: "STUDENT",
        year: 2,
        branch: "Computer Science",
        gender: "MALE",
      },
      "Student@123",
    );
    studentBId = stB.id;
    studentBToken = stB.token;

    const stC = await createUser(
      {
        full_name: "Outsider Student C",
        email: "assess.stu.c@edunet.org",
        phone: "9855000005",
        role: "STUDENT",
        year: 2,
        branch: "Computer Science",
        gender: "MALE",
      },
      "Student@123",
    );
    studentCId = stC.id;
    studentCToken = stC.token;

    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Assessments Program",
        sponsor: "Shell",
        eligibility_years: [2, 3],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        max_retakes: 1,
        project_mode: "SOLO",
        max_team_size: 1,
      });
    programId = progRes.body.data.id;

    const instRes = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Assess Inst",
        code: "AS-001",
        state: "Karnataka",
        district: "Bengaluru",
        contact_person: "Coord",
        contact_phone: "9855000010",
        contact_email: "as@inst.edu",
      });
    const instId = instRes.body.data.id;

    const courseRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Assess Course", description: "Course for assessment tests" });
    const courseId = courseRes.body.data.id;

    await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Mod 1", material_type: "VIDEO_LINK", material_url: "https://youtu.be/abc123" });
    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerAId,
        start_date: "2026-01-10",
        end_date: "2026-06-30",
      });
    batchId = batchRes.body.data.id;

    const closedRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerAId,
        start_date: "2025-01-10",
        end_date: "2025-05-30",
      });
    closedBatchId = closedRes.body.data.id;
    await db.query(`UPDATE batches SET status = 'CLOSED' WHERE id = $1`, [closedBatchId]);

    // Enroll studentA & studentB (studentC stays outside)
    await db.query(
      `INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2), ($1, $3)`,
      [batchId, studentAId, studentBId],
    );

    // Seed 2 questions initially (fewer than MIN_QUESTIONS=3 so INSUFFICIENT_BANK_QUESTIONS triggers first)
    q1Id = await addQuestion(1, "B");
    q2Id = await addQuestion(2, "B");
  });

  afterAll(async () => {
    await pg.close();
  });

  it("supports trainer test creation with question_ids, total_marks, auto-publish, min/bank validation, and RBAC isolation", async () => {
    // Unauthenticated, non-trainer roles, invalid/missing IDs, and wrong trainer blocked
    const unauthTests = await request(app).get(`/api/batches/${batchId}/tests`);
    expect(unauthTests.status).toBe(401);

    const adminList = await request(app)
      .get(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminList.status).toBe(403);

    const badBatchTests = await request(app)
      .get("/api/batches/bad-id/tests")
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(badBatchTests.status).toBe(400);

    const missingBatchTests = await request(app)
      .get("/api/batches/999999/tests")
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(missingBatchTests.status).toBe(404);

    const missingPublish = await request(app)
      .patch("/api/tests/999999/publish")
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(missingPublish.status).toBe(404);

    const stuCreate = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({
        title: "Hack",
        question_count: 2,
        duration_minutes: 20,
        opens_at: new Date(Date.now() + 60_000).toISOString(),
        closes_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(stuCreate.status).toBe(403);

    const otherTrainerList = await request(app)
      .get(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerBToken}`);
    expect(otherTrainerList.status).toBe(403);
    expect(otherTrainerList.body.error_code).toBe("BATCH_ACCESS_DENIED");

    const otherTrainerCreate = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerBToken}`)
      .send({
        title: "Cross Trainer Quiz",
        question_count: 1,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 60_000).toISOString(),
        close_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(otherTrainerCreate.status).toBe(403);
    expect(otherTrainerCreate.body.error_code).toBe("BATCH_ACCESS_DENIED");

    // Closed batch rejects creating tests
    const closedCreate = await request(app)
      .post(`/api/batches/${closedBatchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Closed Batch Quiz",
        question_count: 2,
        duration_minutes: 20,
        opens_at: new Date(Date.now() + 60_000).toISOString(),
        closes_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(closedCreate.status).toBe(409);
    expect(closedCreate.body.error_code).toBe("BATCH_CLOSED");

    // Validation errors on zero/negative/decimal counts & durations, equal close=open, and bad dates (nothing persisted)
    const beforeInvalidCount = Number(
      (await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM tests WHERE batch_id = $1`, [batchId])).rows[0].c,
    );

    const badInput = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "",
        question_count: 0,
        duration_minutes: 2,
        opens_at: new Date(Date.now() - 10 * 60_000).toISOString(),
        closes_at: new Date(Date.now() - 20 * 60_000).toISOString(),
      });
    expect(badInput.status).toBe(400);
    expect(badInput.body.error_code).toBe("VALIDATION_ERROR");
    expect(badInput.body.details.fields).toHaveProperty("title");
    expect(badInput.body.details.fields).toHaveProperty("question_count");
    expect(badInput.body.details.fields).toHaveProperty("duration_minutes");
    expect(badInput.body.details.fields).toHaveProperty("opens_at");
    expect(badInput.body.details.fields).toHaveProperty("closes_at");

    const equalWindowTime = new Date(Date.now() + 600_000).toISOString();
    const decimalAndEqual = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Invalid Decimals",
        question_count: 2.5,
        duration_minutes: 15.5,
        open_at: equalWindowTime,
        close_at: equalWindowTime,
      });
    expect(decimalAndEqual.status).toBe(400);
    expect(decimalAndEqual.body.error_code).toBe("VALIDATION_ERROR");
    expect(decimalAndEqual.body.details.fields).toMatchObject({
      question_count: expect.any(Array),
      duration_minutes: expect.any(Array),
      closes_at: expect.any(Array),
    });

    const malformedDateRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Bad Dates",
        question_count: -1,
        duration_minutes: 0,
        open_at: "not-a-date",
        close_at: "also-invalid",
      });
    expect(malformedDateRes.status).toBe(400);
    expect(malformedDateRes.body.error_code).toBe("VALIDATION_ERROR");

    const afterInvalidCount = Number(
      (await db.query<{ c: number }>(`SELECT COUNT(*)::int AS c FROM tests WHERE batch_id = $1`, [batchId])).rows[0].c,
    );
    expect(afterInvalidCount).toBe(beforeInvalidCount);

    // Mismatched question_count vs question_ids and unknown question_ids fail VALIDATION_ERROR
    const badIds = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Bad IDs",
        question_ids: [q1Id, q2Id, 999999],
        question_count: 3,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 60_000).toISOString(),
        close_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(badIds.status).toBe(400);
    expect(badIds.body.error_code).toBe("VALIDATION_ERROR");
    expect(badIds.body.details.fields).toHaveProperty("question_ids");

    const mismatchCount = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Mismatch Count",
        question_ids: [q1Id, q2Id],
        question_count: 3,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 60_000).toISOString(),
        close_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(mismatchCount.status).toBe(400);
    expect(mismatchCount.body.error_code).toBe("VALIDATION_ERROR");
    expect(mismatchCount.body.details.fields).toHaveProperty("question_count");

    // Empty bank returns [] on GET /api/batches/:id/tests
    const emptyOtherBatchTests = await request(app)
      .get(`/api/batches/${closedBatchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(emptyOtherBatchTests.status).toBe(200);
    expect(emptyOtherBatchTests.body.data).toEqual([]);

    // Fewer than MIN_QUESTIONS (3) selected -> 400 INSUFFICIENT_BANK_QUESTIONS { required: 3, selected: 2, available: 2 }
    const tooFewSelected = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Too Few",
        question_ids: [q1Id, q2Id],
        question_count: 2,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 60_000).toISOString(),
        close_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(tooFewSelected.status).toBe(400);
    expect(tooFewSelected.body.error_code).toBe("INSUFFICIENT_BANK_QUESTIONS");
    expect(tooFewSelected.body.details).toEqual({ required: 3, selected: 2, available: 2 });

    // Requesting more than bank holds (4 > 2) -> 400 INSUFFICIENT_BANK_QUESTIONS { required: 4, available: 2 }
    const overBank = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Over Bank",
        question_count: 4,
        duration_minutes: 20,
        open_at: new Date(Date.now() + 60_000).toISOString(),
        close_at: new Date(Date.now() + 3600_000).toISOString(),
      });
    expect(overBank.status).toBe(400);
    expect(overBank.body.error_code).toBe("INSUFFICIENT_BANK_QUESTIONS");
    expect(overBank.body.details).toEqual({ required: 4, available: 2 });

    // Empty bank (closedBatchId has 0 questions even though batchId has 2) fails with available=0
    await expect(validateQuestionBankCapacity(closedBatchId, 1, db)).rejects.toMatchObject({
      status: 400,
      errorCode: "INSUFFICIENT_BANK_QUESTIONS",
      details: { required: 1, available: 0 },
    });

    // Equal and exceeding counts pass validation directly
    await expect(validateQuestionBankCapacity(batchId, 2, db)).resolves.toMatchObject({ required: 2, available: 2 });
    await expect(validateQuestionBankCapacity(batchId, 1, db)).resolves.toMatchObject({ required: 1, available: 2 });

    // Add 2 more questions (total 4) -> create test with question_ids + total_marks auto-publishes immediately
    q3Id = await addQuestion(3, "C");
    q4Id = await addQuestion(4, "C");

    const created = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Module 1 Quiz",
        question_ids: [q1Id, q2Id, q3Id, q4Id],
        question_count: 4,
        total_marks: 40,
        duration_minutes: 20,
        open_at: new Date().toISOString(),
        close_at: new Date(Date.now() + 7 * 86400_000).toISOString(),
      });
    expect(created.status).toBe(201);
    expect(created.body.data).toMatchObject({
      batch_id: batchId,
      title: "Module 1 Quiz",
      question_count: 4,
      total_marks: 40,
      duration_minutes: 20,
      is_published: true,
      status: "OPEN",
      open_at: expect.any(String),
      close_at: expect.any(String),
    });
    const testId = created.body.data.id as number;

    const pubDbRow = (await db.query<{ is_published: boolean; total_marks: number | null }>(
      `SELECT is_published, total_marks FROM tests WHERE id = $1`,
      [testId],
    )).rows[0];
    expect(pubDbRow.is_published).toBe(true);
    expect(pubDbRow.total_marks).toBe(40);

    // Scheduled future test auto-publishes with status SCHEDULED and total_marks null when omitted
    const schedCreated = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Upcoming Auto Test",
        question_count: 3,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 3600_000).toISOString(),
        close_at: new Date(Date.now() + 7200_000).toISOString(),
      });
    expect(schedCreated.status).toBe(201);
    expect(schedCreated.body.data).toMatchObject({
      status: "SCHEDULED",
      total_marks: null,
      question_count: 3,
    });
    await db.query(`DELETE FROM tests WHERE id = $1`, [schedCreated.body.data.id]);

    const listRes = await request(app)
      .get(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.data.some((t: { id: number; status: string }) => t.id === testId && t.status === "OPEN")).toBe(
      true,
    );

    // Explicit draft creation (is_published: false) + PATCH /api/tests/:id/publish validation & RBAC
    const draftRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Draft Pending Bank Quiz",
        question_count: 5,
        duration_minutes: 25,
        open_at: new Date(Date.now() + 3600_000).toISOString(),
        close_at: new Date(Date.now() + 7200_000).toISOString(),
        is_published: false,
      });
    expect(draftRes.status).toBe(201);
    expect(draftRes.body.data.is_published).toBe(false);
    expect(draftRes.body.data.status).toBe("DRAFT");
    const draftId = draftRes.body.data.id as number;

    // Cross-trainer, student, and admin cannot publish
    expect((await request(app).patch(`/api/tests/${draftId}/publish`)).status).toBe(401);
    expect(
      (await request(app).patch(`/api/tests/${draftId}/publish`).set("Authorization", `Bearer ${studentAToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).patch(`/api/tests/${draftId}/publish`).set("Authorization", `Bearer ${trainerBToken}`)).status,
    ).toBe(403);

    // Insufficient bank (4 available < 5 required) -> 400 INSUFFICIENT_BANK_QUESTIONS, stays unpublished
    const failPub = await request(app)
      .patch(`/api/tests/${draftId}/publish`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(failPub.status).toBe(400);
    expect(failPub.body.error_code).toBe("INSUFFICIENT_BANK_QUESTIONS");
    expect(failPub.body.details).toEqual({ required: 5, available: 4 });

    // Create a closed historical test + a scheduled test to verify GET /api/batches/:id/tests returns all 4 states cleanly
    const courseIdRes = await db.query<{ course_id: number }>(`SELECT course_id FROM batches WHERE id = $1`, [batchId]);
    const closedTestRow = (
      await db.query<{ id: number }>(
        `INSERT INTO tests (
           batch_id, course_id, title, module_ids, question_count, duration_min,
           shuffle, status, opens_at, closes_at, is_published, question_ids, created_by
         ) VALUES ($1,$2,'Past Closed Test','[]'::jsonb,3,20,FALSE,'READY',$3,$4,TRUE,$5::jsonb,$6)
         RETURNING id`,
        [
          batchId,
          courseIdRes.rows[0].course_id,
          new Date(Date.now() - 7200_000).toISOString(),
          new Date(Date.now() - 3600_000).toISOString(),
          JSON.stringify([q1Id, q2Id, q3Id]),
          trainerAId,
        ],
      )
    ).rows[0];
    const schedListTest = (
      await request(app)
        .post(`/api/batches/${batchId}/tests`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          title: "Future Scheduled Test",
          question_count: 3,
          duration_minutes: 20,
          open_at: new Date(Date.now() + 3600_000).toISOString(),
          close_at: new Date(Date.now() + 7200_000).toISOString(),
        })
    ).body.data;

    const listAllStates = await request(app)
      .get(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(listAllStates.status).toBe(200);
    const byId = new Map(
      (listAllStates.body.data as Array<Record<string, unknown>>).map((t) => [t.id, t]),
    );
    expect(byId.get(draftId)).toMatchObject({
      id: draftId,
      batch_id: batchId,
      title: "Draft Pending Bank Quiz",
      question_count: 5,
      duration_minutes: 25,
      is_published: false,
      status: "DRAFT",
    });
    expect(byId.get(schedListTest.id)).toMatchObject({
      id: schedListTest.id,
      batch_id: batchId,
      status: "SCHEDULED",
    });
    expect(byId.get(testId)).toMatchObject({
      id: testId,
      batch_id: batchId,
      status: "OPEN",
    });
    expect(byId.get(closedTestRow.id)).toMatchObject({
      id: closedTestRow.id,
      batch_id: batchId,
      status: "CLOSED",
    });

    await db.query(`DELETE FROM test_schedules WHERE test_id = $1`, [schedListTest.id]);
    await db.query(`DELETE FROM tests WHERE id = ANY($1::int[])`, [[schedListTest.id, closedTestRow.id]]);

    // Add 5th question -> publish succeeds (DRAFT -> SCHEDULED); double-publish returns 409 TEST_ALREADY_PUBLISHED
    const q5Id = await addQuestion(5, "B");
    const okPub = await request(app)
      .patch(`/api/tests/${draftId}/publish`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(okPub.status).toBe(200);
    expect(okPub.body.data.is_published).toBe(true);
    expect(okPub.body.data.status).toBe("SCHEDULED");

    const dupPub = await request(app)
      .patch(`/api/tests/${draftId}/publish`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(dupPub.status).toBe(409);
    expect(dupPub.body.error_code).toBe("TEST_ALREADY_PUBLISHED");

    await db.query(`DELETE FROM test_schedules WHERE test_id = $1`, [draftId]);
    await db.query(`DELETE FROM tests WHERE id = $1`, [draftId]);
    await db.query(`DELETE FROM question_bank WHERE id = $1`, [q5Id]);
  });

  it("enforces start gates, autosaves/resumes without exposing answers, grades, supports retakes, handles timeouts, and reports trainer results", async () => {
    // 1. Scheduled future test (auto-published on creation) -> 409 TEST_NOT_OPEN
    const futureTestRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Upcoming Test",
        question_count: 3,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 3600_000).toISOString(),
        close_at: new Date(Date.now() + 7200_000).toISOString(),
      });
    expect(futureTestRes.status).toBe(201);
    const futureId = futureTestRes.body.data.id as number;

    const startFuture = await request(app)
      .post(`/api/tests/${futureId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(startFuture.status).toBe(409);
    expect(startFuture.body.error_code).toBe("TEST_NOT_OPEN");
    expect(startFuture.body.details.opens_at).toBeDefined();

    // 2. Open test created in previous test (first auto-published 4-question test)
    const stuTestsRes = await request(app)
      .get("/api/student/tests")
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(stuTestsRes.status).toBe(200);
    const openTest = stuTestsRes.body.data.find((t: { title: string }) => t.title === "Module 1 Quiz");
    expect(openTest).toMatchObject({
      test_status: "OPEN",
      attempt_status: null,
      total_marks: 40,
      max_attempts: 2,
      attempts_used: 0,
      best_score_pct: null,
      passed: null,
      pass_pct: 60,
      can_retake: false,
      in_progress_attempt_id: null,
    });
    const openTestId = openTest.id as number;

    // Non-enrolled student blocked with 403 TEST_ACCESS_DENIED
    const outsiderStart = await request(app)
      .post(`/api/tests/${openTestId}/start`)
      .set("Authorization", `Bearer ${studentCToken}`);
    expect(outsiderStart.status).toBe(403);
    expect(outsiderStart.body.error_code).toBe("TEST_ACCESS_DENIED");

    // Record low attendance (50% < 75%) for studentB -> 403 ATTENDANCE_BELOW_REQUIREMENT
    const sess1 = await request(app)
      .post(`/api/batches/${batchId}/attendance`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({ date: "2026-01-12", topic: "Session 1" });
    const sess2 = await request(app)
      .post(`/api/batches/${batchId}/attendance`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({ date: "2026-01-13", topic: "Session 2" });
    await request(app)
      .put(`/api/attendance-sessions/${sess1.body.data.id}`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        records: [
          { student_id: studentAId, status: "PRESENT" },
          { student_id: studentBId, status: "PRESENT" },
        ],
      });
    await request(app)
      .put(`/api/attendance-sessions/${sess2.body.data.id}`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        records: [
          { student_id: studentAId, status: "PRESENT" },
          { student_id: studentBId, status: "ABSENT" },
        ],
      });

    const lowAttStart = await request(app)
      .post(`/api/tests/${openTestId}/start`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(lowAttStart.status).toBe(403);
    expect(lowAttStart.body.error_code).toBe("ATTENDANCE_BELOW_REQUIREMENT");
    expect(lowAttStart.body.details).toEqual({ attendance_pct: 50, min_attendance_pct: 75 });

    // StudentA starts attempt 1 (questions have NO correct_option!)
    const start1 = await request(app)
      .post(`/api/tests/${openTestId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(start1.status).toBe(201);
    const attempt1Id = start1.body.data.attempt_id as number;
    expect(start1.body.data.attempt_number).toBe(1);
    expect(start1.body.data.questions).toHaveLength(4);
    expect(start1.body.data.server_time).toBeDefined();
    expect(start1.body.data.deadline_at).toBeDefined();
    expect(JSON.stringify(start1.body)).not.toContain("correct_option");

    // Duplicate start while IN_PROGRESS -> 409 ATTEMPT_IN_PROGRESS
    const dupStart = await request(app)
      .post(`/api/tests/${openTestId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(dupStart.status).toBe(409);
    expect(dupStart.body.error_code).toBe("ATTEMPT_IN_PROGRESS");
    expect(dupStart.body.details.attempt_id).toBe(attempt1Id);

    // Other student cannot read, autosave, or submit attempt1; unauthenticated and non-student roles also rejected
    const otherGetAttempt = await request(app)
      .get(`/api/test-attempts/${attempt1Id}`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(otherGetAttempt.status).toBe(403);
    expect(otherGetAttempt.body.error_code).toBe("TEST_ACCESS_DENIED");

    expect((await request(app).post(`/api/tests/${openTestId}/start`)).status).toBe(401);
    expect((await request(app).get(`/api/test-attempts/${attempt1Id}`)).status).toBe(401);
    expect((await request(app).patch(`/api/test-attempts/${attempt1Id}/autosave`).send({ answers: [] })).status).toBe(401);
    expect((await request(app).post(`/api/test-attempts/${attempt1Id}/submit`).send({ answers: [] })).status).toBe(401);

    for (const nonStuToken of [trainerAToken, adminToken]) {
      expect(
        (await request(app).post(`/api/tests/${openTestId}/start`).set("Authorization", `Bearer ${nonStuToken}`)).status,
      ).toBe(403);
      expect(
        (await request(app).get(`/api/test-attempts/${attempt1Id}`).set("Authorization", `Bearer ${nonStuToken}`)).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .patch(`/api/test-attempts/${attempt1Id}/autosave`)
            .set("Authorization", `Bearer ${nonStuToken}`)
            .send({ answers: [] })
        ).status,
      ).toBe(403);
      expect(
        (
          await request(app)
            .post(`/api/test-attempts/${attempt1Id}/submit`)
            .set("Authorization", `Bearer ${nonStuToken}`)
            .send({ answers: [] })
        ).status,
      ).toBe(403);
    }

    expect(
      (await request(app).get("/api/test-attempts/bad-id").set("Authorization", `Bearer ${studentAToken}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/test-attempts/999999").set("Authorization", `Bearer ${studentAToken}`)).status,
    ).toBe(404);

    // Invalid question ID and invalid answer option rejected on autosave
    const badAutosave = await request(app)
      .patch(`/api/test-attempts/${attempt1Id}/autosave`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [{ question_id: 999999, selected_option: "A" }] });
    expect(badAutosave.status).toBe(400);

    const qIds = start1.body.data.questions.map((q: { id: number }) => q.id as number);
    const badOptAutosave = await request(app)
      .patch(`/api/test-attempts/${attempt1Id}/autosave`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [{ question_id: qIds[0], selected_option: "E" }] });
    expect(badOptAutosave.status).toBe(400);

    // Repeated autosaves update existing response without duplicating question keys
    const autoInitial = await request(app)
      .patch(`/api/test-attempts/${attempt1Id}/autosave`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [{ question_id: qIds[0], selected_option: "A" }] });
    expect(autoInitial.status).toBe(200);

    const autoOk = await request(app)
      .patch(`/api/test-attempts/${attempt1Id}/autosave`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({
        answers: [
          { question_id: qIds[0], selected_option: "A" },
          { question_id: qIds[0], selected_option: "B" },
        ],
      });
    expect(autoOk.status).toBe(200);
    expect(autoOk.body.data.saved_at).toBeDefined();
    expect(autoOk.body.data.answered).toBe(1);

    const resumeRes = await request(app)
      .get(`/api/test-attempts/${attempt1Id}`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(resumeRes.status).toBe(200);
    expect(resumeRes.body.data.saved_answers).toEqual([{ question_id: qIds[0], selected_option: "B" }]);
    expect(JSON.stringify(resumeRes.body)).not.toContain("correct_option");

    // Submit attempt 1 with 1/4 = 25% (< 60% pass_pct)
    const sub1 = await request(app)
      .post(`/api/test-attempts/${attempt1Id}/submit`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({
        answers: [
          { question_id: qIds[0], selected_option: "B" }, // correct
          { question_id: qIds[1], selected_option: "A" }, // wrong
        ],
      });
    expect(sub1.status).toBe(200);
    expect(sub1.body.data.status).toBe("SUBMITTED");

    // Autosave after submission rejected cleanly
    const autoAfterSub = await request(app)
      .patch(`/api/test-attempts/${attempt1Id}/autosave`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [{ question_id: qIds[0], selected_option: "B" }] });
    expect(autoAfterSub.status).toBe(409);
    expect(autoAfterSub.body.error_code).toBe("ATTEMPT_ALREADY_SUBMITTED");

    // Repeat submit -> 409 ATTEMPT_ALREADY_SUBMITTED
    const sub1Again = await request(app)
      .post(`/api/test-attempts/${attempt1Id}/submit`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [] });
    expect(sub1Again.status).toBe(409);
    expect(sub1Again.body.error_code).toBe("ATTEMPT_ALREADY_SUBMITTED");

    // Finished attempt returns empty questions on GET
    const afterSubGet = await request(app)
      .get(`/api/test-attempts/${attempt1Id}`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(afterSubGet.body.data.status).toBe("SUBMITTED");
    expect(afterSubGet.body.data.questions).toEqual([]);

    // Student results show 25%, failed, can_retake: true
    const stuRes1 = await request(app)
      .get(`/api/student/tests/${openTestId}/results`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(stuRes1.status).toBe(200);
    expect(stuRes1.body.data).toMatchObject({
      best_score_pct: 25,
      passed: false,
      pass_pct: 60,
      attempts_used: 1,
      max_attempts: 2,
      can_retake: true,
    });

    // Attempt 2 retake passes with 3/4 = 75% (questions 1 & 2 correct='B', 3 & 4 correct='C')
    const start2 = await request(app)
      .post(`/api/tests/${openTestId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(start2.status).toBe(201);
    const attempt2Id = start2.body.data.attempt_id as number;
    expect(start2.body.data.attempt_number).toBe(2);

    const sub2 = await request(app)
      .post(`/api/test-attempts/${attempt2Id}/submit`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({
        answers: [
          { question_id: qIds[0], selected_option: "B" },
          { question_id: qIds[1], selected_option: "B" },
          { question_id: qIds[2], selected_option: "C" },
          { question_id: qIds[3], selected_option: "A" },
        ],
      });
    expect(sub2.status).toBe(200);

    const stuRes2 = await request(app)
      .get(`/api/student/tests/${openTestId}/results`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(stuRes2.status).toBe(200);
    expect(stuRes2.body.data).toMatchObject({
      test: { total_marks: 40 },
      best_score_pct: 75,
      passed: true,
      best_attempt_number: 2,
      can_retake: false,
      test_status: "OPEN",
      attempt_status: "SUBMITTED",
    });
    expect(stuRes2.body.data.attempts).toHaveLength(2);

    // Passing blocks another start with TEST_ALREADY_PASSED
    const startAfterPass = await request(app)
      .post(`/api/tests/${openTestId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(startAfterPass.status).toBe(409);
    expect(startAfterPass.body.error_code).toBe("TEST_ALREADY_PASSED");

    // Trainer results reflect Student A passed (75%), Student B not attempted
    const trResults = await request(app)
      .get(`/api/trainer/tests/${openTestId}/results`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(trResults.status).toBe(200);
    expect(trResults.body.data.summary).toEqual({ passed: 1, failed: 0, not_attempted: 1 });
    expect(trResults.body.data.students).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          student_id: studentAId,
          attempts_used: 2,
          best_score_pct: 75,
          passed: true,
        }),
        expect.objectContaining({
          student_id: studentBId,
          attempts_used: 0,
          best_score_pct: null,
          passed: null,
        }),
      ]),
    );

    // Trainer B, Student, Super Admin, unauth, invalid ID, and missing test handled properly
    expect((await request(app).get(`/api/trainer/tests/${openTestId}/results`)).status).toBe(401);
    expect(
      (await request(app).get("/api/trainer/tests/bad-id/results").set("Authorization", `Bearer ${trainerAToken}`))
        .status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/trainer/tests/999999/results").set("Authorization", `Bearer ${trainerAToken}`))
        .status,
    ).toBe(404);

    const otherTrResults = await request(app)
      .get(`/api/trainer/tests/${openTestId}/results`)
      .set("Authorization", `Bearer ${trainerBToken}`);
    expect(otherTrResults.status).toBe(403);
    expect(otherTrResults.body.error_code).toBe("TEST_ACCESS_DENIED");

    expect(
      (await request(app).get(`/api/trainer/tests/${openTestId}/results`).set("Authorization", `Bearer ${studentAToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/trainer/tests/${openTestId}/results`).set("Authorization", `Bearer ${adminToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/student/tests/${openTestId}/results`).set("Authorization", `Bearer ${trainerAToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/student/tests/${openTestId}/results`).set("Authorization", `Bearer ${studentCToken}`))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .patch(`/api/test-attempts/${attempt2Id}/autosave`)
          .set("Authorization", `Bearer ${studentBToken}`)
          .send({ answers: [] })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/test-attempts/${attempt2Id}/submit`)
          .set("Authorization", `Bearer ${studentBToken}`)
          .send({ answers: [] })
      ).status,
    ).toBe(403);

    // Invalid/missing test IDs and 0-attempt enrolled student isolation (excludes studentA's attempts)
    expect(
      (await request(app).get("/api/student/tests/bad-id/results").set("Authorization", `Bearer ${studentAToken}`))
        .status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/student/tests/999999/results").set("Authorization", `Bearer ${studentAToken}`))
        .status,
    ).toBe(404);
    const stuBZeroResults = await request(app)
      .get(`/api/student/tests/${openTestId}/results?student_id=${studentAId}`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(stuBZeroResults.status).toBe(200);
    expect(stuBZeroResults.body.data).toMatchObject({
      best_score_pct: null,
      passed: null,
      best_attempt_number: null,
      attempts_used: 0,
      attempts: [],
    });
  });

  it("auto-grades expired attempts from last autosave and enforces NO_ATTEMPTS_LEFT and TEST_CLOSED", async () => {
    // Fix studentB attendance to 100% by updating sess2 so studentB can take a new quiz
    const sessList = await request(app)
      .get(`/api/batches/${batchId}/attendance`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    const sess2Id = sessList.body.data.find((s: { topic: string }) => s.topic === "Session 2").id as number;
    await request(app)
      .put(`/api/attendance-sessions/${sess2Id}`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({ records: [{ student_id: studentBId, status: "PRESENT" }] });

    const quizRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Timed Quiz",
        question_count: 3,
        duration_minutes: 10,
        open_at: new Date().toISOString(),
        close_at: new Date(Date.now() + 86400_000).toISOString(),
      });
    expect(quizRes.status).toBe(201);
    const quizId = quizRes.body.data.id as number;

    // Start attempt 1, autosave 1 right answer (33.3% < 60%), verify IN_PROGRESS attempt_status, then expire
    const start1 = await request(app)
      .post(`/api/tests/${quizId}/start`)
      .set("Authorization", `Bearer ${studentBToken}`);
    const att1Id = start1.body.data.attempt_id as number;
    const qIds = start1.body.data.questions.map((q: { id: number }) => q.id as number);
    await request(app)
      .patch(`/api/test-attempts/${att1Id}/autosave`)
      .set("Authorization", `Bearer ${studentBToken}`)
      .send({ answers: [{ question_id: qIds[0], selected_option: "B" }] });

    const inProgressCheck = await request(app)
      .get(`/api/student/tests/${quizId}`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(inProgressCheck.body.data).toMatchObject({
      test_status: "OPEN",
      attempt_status: "IN_PROGRESS",
      in_progress_attempt_id: att1Id,
    });

    await db.query(
      `UPDATE test_attempts SET deadline_at = NOW() - INTERVAL '30 seconds' WHERE id = $1`,
      [att1Id],
    );

    const lateSubmit = await request(app)
      .post(`/api/test-attempts/${att1Id}/submit`)
      .set("Authorization", `Bearer ${studentBToken}`)
      .send({ answers: [{ question_id: qIds[0], selected_option: "B" }, { question_id: qIds[1], selected_option: "B" }] });
    expect(lateSubmit.status).toBe(409);
    expect(lateSubmit.body.error_code).toBe("ATTEMPT_TIME_EXPIRED");

    // Verify auto-submit persisted cleanly immediately after late submit (was not rolled back)
    const dbAtt1 = await db.query<{ status: string; score_pct: number }>(
      `SELECT status, score_pct::float AS score_pct FROM test_attempts WHERE id = $1`,
      [att1Id],
    );
    expect(dbAtt1.rows[0]).toMatchObject({ status: "AUTO_SUBMITTED", score_pct: 33.3 });

    // Verify it graded from the last autosave (1/3 = 33.3% AUTO_SUBMITTED)
    const afterExpRes = await request(app)
      .get(`/api/student/tests/${quizId}/results`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(afterExpRes.body.data).toMatchObject({
      best_score_pct: 33.3,
      passed: false,
      attempts_used: 1,
      max_attempts: 2,
      can_retake: true,
      test_status: "OPEN",
      attempt_status: "SUBMITTED",
    });
    expect(afterExpRes.body.data.attempts[0].status).toBe("AUTO_SUBMITTED");

    // Fail attempt 2 too (0/2 = 0%) -> 3rd attempt blocked with NO_ATTEMPTS_LEFT
    const start2 = await request(app)
      .post(`/api/tests/${quizId}/start`)
      .set("Authorization", `Bearer ${studentBToken}`);
    await request(app)
      .post(`/api/test-attempts/${start2.body.data.attempt_id}/submit`)
      .set("Authorization", `Bearer ${studentBToken}`)
      .send({ answers: [] });

    const start3 = await request(app)
      .post(`/api/tests/${quizId}/start`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(start3.status).toBe(409);
    expect(start3.body.error_code).toBe("NO_ATTEMPTS_LEFT");
    expect(start3.body.details).toEqual({ attempts_used: 2, max_attempts: 2 });

    // Closing the test window triggers TEST_CLOSED
    await db.query(`UPDATE tests SET closes_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`, [quizId]);
    const startClosed = await request(app)
      .post(`/api/tests/${quizId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(startClosed.status).toBe(409);
    expect(startClosed.body.error_code).toBe("TEST_CLOSED");

    // Automatic scheduler handles SCHEDULED -> OPEN, insufficient-bank failure notification, idempotent closure, and never re-opens closed tests
    const schedOkRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Scheduler Auto Open Test",
        question_count: 3,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 3600_000).toISOString(),
        close_at: new Date(Date.now() + 7200_000).toISOString(),
      });
    expect(schedOkRes.status).toBe(201);
    const schedOkId = schedOkRes.body.data.id as number;

    const schedFailRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Scheduler Blocked Bank Test",
        question_count: 4,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 3600_000).toISOString(),
        close_at: new Date(Date.now() + 7200_000).toISOString(),
      });
    expect(schedFailRes.status).toBe(201);
    const schedFailId = schedFailRes.body.data.id as number;

    // 1. Before opens_at: scheduler makes no premature transitions
    const earlyRun = await batchAssessmentService.processScheduledTestTransitions();
    expect(earlyRun.opened).not.toContain(schedOkId);
    expect(earlyRun.opened).not.toContain(schedFailId);
    expect(earlyRun.closed).toContain(quizId);

    // Repeating immediately does not duplicate close transitions
    const repeatRun = await batchAssessmentService.processScheduledTestTransitions();
    expect(repeatRun.closed).not.toContain(quizId);

    // 2. Simulate open_at arriving for schedOkId -> transitions automatically to OPEN
    await db.query(`UPDATE tests SET opens_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [schedOkId]);
    const openRun = await batchAssessmentService.processScheduledTestTransitions();
    expect(openRun.opened).toContain(schedOkId);
    const trainerTestsAfterOpen = await request(app)
      .get(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    expect(
      (trainerTestsAfterOpen.body.data as Array<Record<string, unknown>>).find((t) => t.id === schedOkId),
    ).toMatchObject({ status: "OPEN", auto_open_error: null });

    // 3. Retire a question so bank drops from 4 -> 3, then simulate open_at arriving for schedFailId (needs 4) -> blocked + Trainer informed via auto_open_error
    await db.query(`UPDATE question_bank SET is_retired = TRUE WHERE id = $1`, [q4Id]);
    await db.query(`UPDATE tests SET opens_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [schedFailId]);
    const blockedRun = await batchAssessmentService.processScheduledTestTransitions();
    expect(blockedRun.blocked).toContain(schedFailId);

    const trainerTestsBlocked = await request(app)
      .get(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`);
    const blockedItem = (trainerTestsBlocked.body.data as Array<Record<string, unknown>>).find(
      (t) => t.id === schedFailId,
    );
    expect(blockedItem?.is_published).toBe(false);
    expect(String(blockedItem?.auto_open_error ?? "")).toContain("needs 4 questions");

    // Student cannot start blocked test
    const startBlockedStu = await request(app)
      .post(`/api/tests/${schedFailId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(startBlockedStu.status).toBe(404);

    // 4. Advance close_at on schedOkId past now -> scheduler closes it and never re-opens on repeated ticks
    await db.query(`UPDATE tests SET closes_at = NOW() - INTERVAL '1 second' WHERE id = $1`, [schedOkId]);
    const closeRun = await batchAssessmentService.processScheduledTestTransitions();
    expect(closeRun.closed).toContain(schedOkId);
    const repeatAfterClose = await batchAssessmentService.processScheduledTestTransitions();
    expect(repeatAfterClose.opened).not.toContain(schedOkId);
    expect(repeatAfterClose.closed).not.toContain(schedOkId);

    // 5. Delayed scheduler & window-capping enforcement: deadline capped at closes_at, and attempts/starts blocked once closes_at arrives even before scheduler runs
    const shortClose = new Date(Date.now() + 300_000).toISOString();
    const cappedTestRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Window Capped Quiz",
        question_count: 3,
        duration_minutes: 60, // 60m > 5m remaining window
        open_at: new Date().toISOString(),
        close_at: shortClose,
      });
    expect(cappedTestRes.status).toBe(201);
    const cappedTestId = cappedTestRes.body.data.id as number;

    const cappedStart = await request(app)
      .post(`/api/tests/${cappedTestId}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(cappedStart.status).toBe(201);
    const cappedAttId = cappedStart.body.data.attempt_id as number;
    expect(Date.parse(cappedStart.body.data.deadline_at)).toBeLessThanOrEqual(Date.parse(shortClose) + 1000);

    // Simulate closes_at passing (beyond 15s grace) BEFORE running scheduler -> autosave, submit, and new start all blocked immediately
    await db.query(`UPDATE tests SET closes_at = NOW() - INTERVAL '20 seconds' WHERE id = $1`, [cappedTestId]);
    const lateAuto = await request(app)
      .patch(`/api/test-attempts/${cappedAttId}/autosave`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [{ question_id: cappedStart.body.data.questions[0].id, selected_option: "B" }] });
    expect(lateAuto.status).toBe(409);
    expect(lateAuto.body.error_code).toBe("ATTEMPT_TIME_EXPIRED");

    const lateStart = await request(app)
      .post(`/api/tests/${cappedTestId}/start`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(lateStart.status).toBe(409);
    expect(lateStart.body.error_code).toBe("TEST_CLOSED");

    // 6. Restart recovery: test whose opens_at AND closes_at elapsed while service was down closes directly without opening
    const missedRes = await request(app)
      .post(`/api/batches/${batchId}/tests`)
      .set("Authorization", `Bearer ${trainerAToken}`)
      .send({
        title: "Missed Downtime Window",
        question_count: 3,
        duration_minutes: 15,
        open_at: new Date(Date.now() + 3600_000).toISOString(),
        close_at: new Date(Date.now() + 7200_000).toISOString(),
      });
    const missedId = missedRes.body.data.id as number;
    await db.query(
      `UPDATE tests SET opens_at = NOW() - INTERVAL '2 hours', closes_at = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [missedId],
    );
    const recoveryRun = await batchAssessmentService.processScheduledTestTransitions();
    expect(recoveryRun.closed).toContain(missedId);
    expect(recoveryRun.opened).not.toContain(missedId);

    // 7. Other batch isolation on validateQuestionBankCapacity (closedBatchId has 0 questions even though batchId has 4)
    await expect(validateQuestionBankCapacity(closedBatchId, 1, db)).rejects.toMatchObject({
      errorCode: "INSUFFICIENT_BANK_QUESTIONS",
      details: { required: 1, available: 0 },
    });

    // 8. Grace-buffer submission succeeds within 15s, while disconnected timeout past duration + 15s auto-grades idempotently via scheduler
    const timerQuiz = (
      await request(app)
        .post(`/api/batches/${batchId}/tests`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          title: "Timer Grace & Disconnect Quiz",
          question_count: 3,
          duration_minutes: 10,
          open_at: new Date().toISOString(),
          close_at: new Date(Date.now() + 86400_000).toISOString(),
        })
    ).body.data;

    // Student A starts, saves 1 answer, and submits 5s past deadline (inside 15s grace buffer) -> succeeds!
    const stGrace = await request(app)
      .post(`/api/tests/${timerQuiz.id}/start`)
      .set("Authorization", `Bearer ${studentAToken}`);
    expect(stGrace.status).toBe(201);
    const graceAttId = stGrace.body.data.attempt_id as number;
    const graceQIds = stGrace.body.data.questions.map((q: { id: number }) => q.id as number);
    await db.query(
      `UPDATE test_attempts SET started_at = NOW() - INTERVAL '10 minutes 5 seconds', deadline_at = NOW() - INTERVAL '5 seconds' WHERE id = $1`,
      [graceAttId],
    );
    const graceSub = await request(app)
      .post(`/api/test-attempts/${graceAttId}/submit`)
      .set("Authorization", `Bearer ${studentAToken}`)
      .send({ answers: [{ question_id: graceQIds[0], selected_option: "B" }] });
    expect(graceSub.status).toBe(200);
    expect(graceSub.body.data.status).toBe("SUBMITTED");

    // Student B starts, autosaves 1 right answer, then disconnects and elapsed duration > 10m + 15s -> scheduler finalizes once cleanly
    const stDisc = await request(app)
      .post(`/api/tests/${timerQuiz.id}/start`)
      .set("Authorization", `Bearer ${studentBToken}`);
    expect(stDisc.status).toBe(201);
    const discAttId = stDisc.body.data.attempt_id as number;
    const discQIds = stDisc.body.data.questions.map((q: { id: number }) => q.id as number);
    await request(app)
      .patch(`/api/test-attempts/${discAttId}/autosave`)
      .set("Authorization", `Bearer ${studentBToken}`)
      .send({ answers: [{ question_id: discQIds[0], selected_option: "B" }] });

    await db.query(
      `UPDATE test_attempts SET started_at = NOW() - INTERVAL '11 minutes', deadline_at = NOW() - INTERVAL '1 minute' WHERE id = $1`,
      [discAttId],
    );
    const sweep1 = await batchAssessmentService.processScheduledTestTransitions();
    expect(sweep1.expired).toContain(discAttId);

    const discRow = await db.query<{ status: string; score_pct: number }>(
      `SELECT status, score_pct::float AS score_pct FROM test_attempts WHERE id = $1`,
      [discAttId],
    );
    expect(discRow.rows[0]).toMatchObject({ status: "AUTO_SUBMITTED", score_pct: 33.3 });

    const sweep2 = await batchAssessmentService.processScheduledTestTransitions();
    expect(sweep2.expired).not.toContain(discAttId);

    await db.query(`UPDATE question_bank SET is_retired = FALSE WHERE id = $1`, [q4Id]);
  });
});
