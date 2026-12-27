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

describe("Super Admin Batch Management APIs", () => {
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

    adminToken = (
      await request(app)
        .post("/api/auth/login")
        .send({ role: "SUPER_ADMIN", email: "admin@edunet.org", password: "Admin@123" })
    ).body.data.token;

    trainerToken = (
      await request(app)
        .post("/api/auth/login")
        .send({ role: "TRAINER", email: "meena.iyer@edunet.org", password: "Trainer@123" })
    ).body.data.token;

    studentToken = (
      await request(app)
        .post("/api/auth/login")
        .send({ role: "STUDENT", email: "student@edunet.org", password: "Student@123" })
    ).body.data.token;
  });

  afterAll(async () => {
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("enforces SUPER_ADMIN RBAC on batch mutations and blocks STUDENT access to all batch endpoints", async () => {
    const unauth = await request(app).get("/api/batches");
    expect(unauth.status).toBe(401);

    // Student blocked from every batch endpoint
    for (const reqPromise of [
      request(app).get("/api/batches").set("Authorization", `Bearer ${studentToken}`),
      request(app).get("/api/batches/1").set("Authorization", `Bearer ${studentToken}`),
      request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${studentToken}`)
        .send({}),
      request(app)
        .put("/api/batches/1")
        .set("Authorization", `Bearer ${studentToken}`)
        .send({}),
      request(app).delete("/api/batches/1").set("Authorization", `Bearer ${studentToken}`),
    ]) {
      expect((await reqPromise).status).toBe(403);
    }

    // Trainer blocked from batch creation, update, deletion
    for (const reqPromise of [
      request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${trainerToken}`)
        .send({}),
      request(app)
        .put("/api/batches/1")
        .set("Authorization", `Bearer ${trainerToken}`)
        .send({}),
      request(app).delete("/api/batches/1").set("Authorization", `Bearer ${trainerToken}`),
    ]) {
      expect((await reqPromise).status).toBe(403);
    }
  });

  it("validates associations, auto-generates unique batch codes, preserves batch_code on PUT, and returns linked metadata", async () => {
    const activeProg = (
      await db.query<{ id: number }>(`SELECT id FROM programs WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const activeInst = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const pubCourse = (
      await db.query<{ id: number }>(`SELECT id FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const draftCourse = (
      await db.query<{ id: number }>(`SELECT id FROM courses WHERE is_published = FALSE ORDER BY id LIMIT 1`)
    ).rows[0];
    const trainer = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'meena.iyer@edunet.org'`)
    ).rows[0];
    const student = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'student@edunet.org'`)
    ).rows[0];

    // Archived program & archived institution fixture
    const archProg = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Archived Batch Prog",
          sponsor: "Edunet",
          eligibility_years: [3, 4],
          eligibility_branches: ["CSE"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
          max_team_size: 1,
        })
    ).body.data;
    await request(app)
      .patch(`/api/programs/${archProg.id}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);

    const archInst = (
      await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Archived Batch Inst",
          code: "ABI-KA-099",
          state: "Karnataka",
          district: "Bengaluru",
          contact_person: "Dr. A",
          contact_phone: "9876543210",
          contact_email: "a@abi.edu",
        })
    ).body.data;
    await request(app)
      .patch(`/api/institutions/${archInst.id}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);

    // Inactive trainer fixture
    const inactiveTrainerRes = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Inactive Trainer",
        email: "inactive.trainer@edunet.org",
        phone: "9876500001",
        role: "TRAINER",
      });
    expect(inactiveTrainerRes.status).toBe(201);
    const inactiveTrainerId = inactiveTrainerRes.body.data.id as number;
    await db.query(`UPDATE users SET is_active = FALSE WHERE id = $1`, [inactiveTrainerId]);

    // Validation failures on POST /api/batches
    const sameDayRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-02-01",
      });
    expect(sameDayRes.status).toBe(400);

    const missingProg = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: 999999,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(missingProg.status).toBe(404);

    const archProgPost = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: archProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(archProgPost.status).toBe(409);
    expect(archProgPost.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");

    const archInstPost = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: archInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(archInstPost.status).toBe(409);
    expect(archInstPost.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");

    const draftCoursePost = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: draftCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(draftCoursePost.status).toBe(400);
    expect(draftCoursePost.body.error_code).toBe("COURSE_NOT_PUBLISHED");

    const studentAsTrainer = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: student.id,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(studentAsTrainer.status).toBe(400);

    const inactiveTrainerPost = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: inactiveTrainerId,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(inactiveTrainerPost.status).toBe(400);

    // Create two batches -> distinct sequential auto-generated batch_code values
    const b1Res = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-04-01",
      });
    expect(b1Res.status).toBe(201);
    const b1 = b1Res.body.data;
    expect(b1.batch_code).toMatch(/^[A-Z0-9]+-\d{4}-\d{3}$/);
    expect(b1.program_name).toBeTruthy();
    expect(b1.institution_name).toBeTruthy();
    expect(b1.course_title).toBeTruthy();
    expect(b1.trainer_name).toBe("Meena Iyer");

    const b2Res = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-05-01",
        end_date: "2027-07-01",
      });
    expect(b2Res.status).toBe(201);
    expect(b2Res.body.data.batch_code).not.toBe(b1.batch_code);

    // GET /api/batches and GET /api/batches/:id include linked metadata & never expose credentials
    const listRes = await request(app).get("/api/batches").set("Authorization", `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    const foundB1 = (listRes.body.data as Array<Record<string, unknown>>).find((row) => row.id === b1.id)!;
    expect(foundB1).toMatchObject({
      id: b1.id,
      batch_code: b1.batch_code,
      program_id: activeProg.id,
      institution_id: activeInst.id,
      course_id: pubCourse.id,
      trainer_id: trainer.id,
      start_date: "2027-02-01",
      end_date: "2027-04-01",
      trainer_name: "Meena Iyer",
    });
    expect(foundB1.program_name).toBeTruthy();
    expect(foundB1.institution_name).toBeTruthy();
    expect(foundB1.course_title).toBeTruthy();
    expect(foundB1).not.toHaveProperty("password_hash");
    expect(foundB1).not.toHaveProperty("password");

    const detailRes = await request(app)
      .get(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(detailRes.status).toBe(200);
    expect(detailRes.body.data.batch_code).toBe(b1.batch_code);
    expect(detailRes.body.data.trainer_email).toBe("meena.iyer@edunet.org");
    expect(detailRes.body.data).not.toHaveProperty("password_hash");

    // Non-existent or invalid batch ID returns 404 / 400
    const missingBatch = await request(app)
      .get("/api/batches/999999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingBatch.status).toBe(404);

    const invalidBatchId = await request(app)
      .get("/api/batches/not-an-id")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(invalidBatchId.status).toBe(400);

    // Validation parity on PUT /api/batches/:id + preserving id and batch_code
    const putMissingBatch = await request(app)
      .put("/api/batches/999999")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ end_date: "2027-04-15" });
    expect(putMissingBatch.status).toBe(404);

    const putBadDates = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ start_date: "2027-05-01", end_date: "2027-04-01" });
    expect(putBadDates.status).toBe(400);
    expect(putBadDates.body.error_code).toBe("INVALID_BATCH_DATES");
    expect(putBadDates.body.details.field).toBe("end_date");

    const putArchProg = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ program_id: archProg.id });
    expect(putArchProg.status).toBe(409);
    expect(putArchProg.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");
    expect(putArchProg.body.details.field).toBe("program_id");

    const putArchInst = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ institution_id: archInst.id });
    expect(putArchInst.status).toBe(409);
    expect(putArchInst.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");
    expect(putArchInst.body.details.field).toBe("institution_id");

    const putDraftCourse = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ course_id: draftCourse.id });
    expect(putDraftCourse.status).toBe(400);
    expect(putDraftCourse.body.error_code).toBe("COURSE_NOT_PUBLISHED");
    expect(putDraftCourse.body.details.field).toBe("course_id");

    const putNonTrainer = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ trainer_id: student.id });
    expect(putNonTrainer.status).toBe(400);
    expect(putNonTrainer.body.details.field).toBe("trainer_id");

    const putValid = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ batch_code: "TAMPERED-999", end_date: "2027-04-15" });
    expect(putValid.status).toBe(200);
    expect(putValid.body.data.id).toBe(b1.id);
    expect(putValid.body.data.batch_code).toBe(b1.batch_code);
    expect(putValid.body.data.end_date).toBe("2027-04-15");

    // Reassigning valid active Program, Institution, published Course, and active Trainer preserves batch id and batch_code
    await request(app).patch(`/api/programs/${archProg.id}/reactivate`).set("Authorization", `Bearer ${adminToken}`);
    await request(app).patch(`/api/institutions/${archInst.id}/reactivate`).set("Authorization", `Bearer ${adminToken}`);
    await db.query(`UPDATE users SET is_active = TRUE WHERE id = $1`, [inactiveTrainerId]);
    await request(app)
      .post(`/api/courses/${draftCourse.id}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Added For Batch", material_type: "VIDEO_LINK", material_url: "https://example.com/m" });
    await request(app).patch(`/api/courses/${draftCourse.id}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const putAssociations = await request(app)
      .put(`/api/batches/${b1.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: archProg.id,
        institution_id: archInst.id,
        course_id: draftCourse.id,
        trainer_id: inactiveTrainerId,
        start_date: "2027-02-10",
        end_date: "2027-04-20",
      });
    expect(putAssociations.status).toBe(200);
    expect(putAssociations.body.data).toMatchObject({
      id: b1.id,
      batch_code: b1.batch_code,
      program_id: archProg.id,
      program_name: "Archived Batch Prog",
      institution_id: archInst.id,
      institution_name: "Archived Batch Inst",
      course_id: draftCourse.id,
      trainer_id: inactiveTrainerId,
      trainer_name: "Inactive Trainer",
      start_date: "2027-02-10",
      end_date: "2027-04-20",
    });
  });

  it("filters batches by program_id and institution_id, validates IDs, and returns isolated batch roster via GET /api/batches/:id/users", async () => {
    const course = (
      await db.query<{ id: number; title: string }>(`SELECT id, title FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const trainerA = (
      await db.query<{ id: number; full_name: string; email: string }>(
        `SELECT id, full_name, email FROM users WHERE email = 'meena.iyer@edunet.org'`,
      )
    ).rows[0];
    const student1 = (
      await db.query<{ id: number; full_name: string; email: string }>(
        `SELECT id, full_name, email FROM users WHERE email = 'student@edunet.org'`,
      )
    ).rows[0];
    const unrelatedStudent = (
      await db.query<{ id: number }>(
        `SELECT id FROM users WHERE email = 'ananya@psg.ac.in'`,
      )
    ).rows[0];
    const unrelatedTrainer = (
      await db.query<{ id: number }>(
        `SELECT id FROM users WHERE email = 'trainer@edunet.org'`,
      )
    ).rows[0];

    const prog1 = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Browse Filter Prog 1",
          sponsor: "SAP",
          eligibility_years: [2, 3],
          eligibility_branches: ["CSE"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
        })
    ).body.data;
    const prog2 = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Browse Filter Prog 2",
          sponsor: "IBM",
          eligibility_years: [3, 4],
          eligibility_branches: ["IT"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
        })
    ).body.data;

    const inst1 = (
      await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Browse College One",
          code: "BCO-001",
          state: "Maharashtra",
          district: "Pune",
          contact_person: "Dr. One",
          contact_phone: "9812345670",
          contact_email: "one@bco.edu",
        })
    ).body.data;
    const inst2 = (
      await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Browse College Two",
          code: "BCT-002",
          state: "Karnataka",
          district: "Bengaluru",
          contact_person: "Dr. Two",
          contact_phone: "9812345671",
          contact_email: "two@bct.edu",
        })
    ).body.data;

    const batchP1I1 = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: prog1.id,
          institution_id: inst1.id,
          course_id: course.id,
          trainer_id: trainerA.id,
          start_date: "2027-03-01",
          end_date: "2027-05-01",
        })
    ).body.data;
    const batchP2I1 = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: prog2.id,
          institution_id: inst1.id,
          course_id: course.id,
          trainer_id: trainerA.id,
          start_date: "2027-03-01",
          end_date: "2027-05-01",
        })
    ).body.data;

    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
      batchP1I1.id,
      student1.id,
    ]);

    // Filter by program_id only
    const byProg1 = await request(app)
      .get(`/api/batches?program_id=${prog1.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(byProg1.status).toBe(200);
    expect(byProg1.body.data.map((b: { id: number }) => b.id)).toEqual([batchP1I1.id]);
    expect(byProg1.body.data[0]).toMatchObject({
      id: batchP1I1.id,
      batch_code: batchP1I1.batch_code,
      program_id: prog1.id,
      program_name: "Browse Filter Prog 1",
      institution_id: inst1.id,
      institution_name: "Browse College One",
      course_id: course.id,
      course_title: course.title,
      trainer_id: trainerA.id,
      trainer_name: trainerA.full_name,
      student_count: 1,
    });

    // Filter by institution_id only
    const byInst1 = await request(app)
      .get(`/api/batches?institution_id=${inst1.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(byInst1.status).toBe(200);
    expect(byInst1.body.data.map((b: { id: number }) => b.id).sort((a: number, b: number) => a - b)).toEqual(
      [batchP1I1.id, batchP2I1.id].sort((a, b) => a - b),
    );

    // Combined program_id + institution_id
    const byBoth = await request(app)
      .get(`/api/batches?program_id=${prog2.id}&institution_id=${inst1.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(byBoth.status).toBe(200);
    expect(byBoth.body.data.map((b: { id: number }) => b.id)).toEqual([batchP2I1.id]);
    expect(byBoth.body.data[0].student_count).toBe(0);

    // Valid filter with no matching batches returns []
    const noMatch = await request(app)
      .get(`/api/batches?program_id=${prog1.id}&institution_id=${inst2.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(noMatch.status).toBe(200);
    expect(noMatch.body.data).toEqual([]);

    // Empty query parameters fall back cleanly to all batches
    const emptyFilters = await request(app)
      .get("/api/batches?program_id=&institution_id=")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyFilters.status).toBe(200);
    expect((emptyFilters.body.data as Array<{ id: number }>).length).toBeGreaterThanOrEqual(2);

    // Invalid and non-existent program_id / institution_id / batch id
    expect(
      (await request(app).get("/api/batches?program_id=bad").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/batches?institution_id=0").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/batches?program_id=999999").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(404);
    expect(
      (await request(app).get("/api/batches?institution_id=999999").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(404);
    expect(
      (await request(app).get("/api/batches/not-an-id").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/batches/999999").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(404);

    // GET /api/batches/:id/users RBAC & error checks
    expect((await request(app).get(`/api/batches/${batchP1I1.id}/users`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/batches/${batchP1I1.id}/users`).set("Authorization", `Bearer ${studentToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/batches/${batchP1I1.id}/users`).set("Authorization", `Bearer ${trainerToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get("/api/batches/bad/users").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get("/api/batches/999999/users").set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(404);

    // GET /api/batches/:id/users returns batch context + isolated trainer & enrolled students with safe fields only
    const rosterRes = await request(app)
      .get(`/api/batches/${batchP1I1.id}/users`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(rosterRes.status).toBe(200);
    expect(rosterRes.body.data).toMatchObject({
      batch_id: batchP1I1.id,
      batch_code: batchP1I1.batch_code,
      trainer: {
        id: trainerA.id,
        name: trainerA.full_name,
        email: trainerA.email,
        role: "TRAINER",
      },
      students: [
        {
          id: student1.id,
          name: student1.full_name,
          email: student1.email,
          role: "STUDENT",
        },
      ],
    });
    const rosterUsers = rosterRes.body.data.users as Array<Record<string, unknown>>;
    expect(rosterUsers.map((u) => u.id)).toEqual([trainerA.id, student1.id]);
    expect(rosterUsers.some((u) => u.id === unrelatedStudent.id || u.id === unrelatedTrainer.id)).toBe(false);
    for (const u of rosterUsers) {
      expect(Object.keys(u).sort()).toEqual(["email", "id", "name", "role"]);
      expect(u).not.toHaveProperty("password");
      expect(u).not.toHaveProperty("password_hash");
      expect(u).not.toHaveProperty("token_version");
      expect(u).not.toHaveProperty("failed_attempts");
    }

    // Batch with no enrolled students returns empty students list cleanly
    const emptyRosterRes = await request(app)
      .get(`/api/batches/${batchP2I1.id}/users`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyRosterRes.status).toBe(200);
    expect(emptyRosterRes.body.data.batch_id).toBe(batchP2I1.id);
    expect(emptyRosterRes.body.data.batch_code).toBe(batchP2I1.batch_code);
    expect(emptyRosterRes.body.data.trainer.role).toBe("TRAINER");
    expect(emptyRosterRes.body.data.students).toEqual([]);
  });

  it("allows assigned TRAINER to configure project details via PATCH /api/batches/:id/project-config, enforces date range, RBAC, and preserves program rules", async () => {
    const inst = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const course = (
      await db.query<{ id: number }>(`SELECT id FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const assignedTrainer = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'meena.iyer@edunet.org'`)
    ).rows[0];
    const otherTrainerRes = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Other Proj Trainer",
        email: "other.proj.trainer@edunet.org",
        phone: "9876501122",
        role: "TRAINER",
      });
    const otherTrainerId = otherTrainerRes.body.data.id as number;
    const { hashPassword } = await import("../src/utils/password.js");
    await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
      await hashPassword("Trainer@123"),
      otherTrainerId,
    ]);
    const otherTrainerToken = (
      await request(app)
        .post("/api/auth/login")
        .send({ role: "TRAINER", email: "other.proj.trainer@edunet.org", password: "Trainer@123" })
    ).body.data.token as string;

    const teamProg = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Capstone Team Config Prog",
          sponsor: "Microsoft",
          eligibility_years: [2, 3, 4],
          eligibility_branches: ["CSE", "IT"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "TEAM",
          max_team_size: 4,
          project_required: true,
        })
    ).body.data;

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: teamProg.id,
        institution_id: inst.id,
        course_id: course.id,
        trainer_id: assignedTrainer.id,
        start_date: "2027-04-01",
        end_date: "2027-06-30",
      });
    expect(batchRes.status).toBe(201);
    const batchId = batchRes.body.data.id as number;

    // 1. Auth, role, cross-trainer isolation, invalid ID, and missing batch checks
    expect(
      (
        await request(app)
          .patch(`/api/batches/${batchId}/project-config`)
          .send({ project_title: "X", project_brief: "Y", project_deadline: "2027-05-01" })
      ).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .patch(`/api/batches/${batchId}/project-config`)
          .set("Authorization", `Bearer ${studentToken}`)
          .send({ project_title: "X", project_brief: "Y", project_deadline: "2027-05-01" })
      ).status,
    ).toBe(403);

    const wrongTrainerRes = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${otherTrainerToken}`)
      .send({ project_title: "Hijack", project_brief: "Brief", project_deadline: "2027-05-01" });
    expect(wrongTrainerRes.status).toBe(403);
    expect(wrongTrainerRes.body.error_code).toBe("BATCH_ACCESS_DENIED");

    expect(
      (
        await request(app)
          .patch("/api/batches/bad-id/project-config")
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ project_title: "X", project_brief: "Y", project_deadline: "2027-05-01" })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .patch("/api/batches/999999/project-config")
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ project_title: "X", project_brief: "Y", project_deadline: "2027-05-01" })
      ).status,
    ).toBe(404);

    // 2. Missing/empty fields and out-of-range deadlines rejected cleanly
    const missingFields = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ project_title: "   ", project_brief: "", project_deadline: "invalid-date" });
    expect(missingFields.status).toBe(400);
    expect(missingFields.body.error_code).toBe("VALIDATION_ERROR");

    const beforeStart = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Smart Grid Dashboard",
        project_brief: "Build an analytics portal",
        project_deadline: "2027-03-31",
      });
    expect(beforeStart.status).toBe(400);
    expect(beforeStart.body.error_code).toBe("VALIDATION_ERROR");
    expect(beforeStart.body.details.field).toBe("project_deadline");

    const afterEnd = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Smart Grid Dashboard",
        project_brief: "Build an analytics portal",
        project_deadline: "2027-07-01T00:00:00.000Z",
      });
    expect(afterEnd.status).toBe(400);
    expect(afterEnd.body.error_code).toBe("VALIDATION_ERROR");

    // 3. Reject incomplete initial partial updates, empty body, and unsupported / program-level override fields
    const incompleteInitial = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ project_title: "Only Title" });
    expect(incompleteInitial.status).toBe(400);
    expect(incompleteInitial.body.error_code).toBe("VALIDATION_ERROR");
    expect(incompleteInitial.body.details.fields).toHaveProperty("project_brief");
    expect(incompleteInitial.body.details.fields).toHaveProperty("project_deadline");

    const emptyBody = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({});
    expect(emptyBody.status).toBe(400);

    const rejectedProgramOverride = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Smart Grid Dashboard",
        project_brief: "Design and deploy a campus energy telemetry capstone.",
        project_deadline: "2027-06-15",
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(rejectedProgramOverride.status).toBe(400);
    expect(rejectedProgramOverride.body.error_code).toBe("VALIDATION_ERROR");

    // 4. Inclusive start_date / end_date bounds succeed and partial update preserves existing fields & program rules
    const okAtEndDate = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Smart Grid Dashboard",
        project_brief: "Design and deploy a campus energy telemetry capstone.",
        project_deadline: "2027-06-30",
      });
    expect(okAtEndDate.status).toBe(200);
    expect(okAtEndDate.body.data.project_deadline).toBe("2027-06-30T23:59:59.999Z");

    const okConfig = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_deadline: "2027-06-15",
      });
    expect(okConfig.status).toBe(200);
    expect(okConfig.body.data).toMatchObject({
      id: batchId,
      batch_code: batchRes.body.data.batch_code,
      program_id: teamProg.id,
      institution_id: inst.id,
      course_id: course.id,
      trainer_id: assignedTrainer.id,
      start_date: "2027-04-01",
      end_date: "2027-06-30",
      project_title: "Smart Grid Dashboard",
      project_brief: "Design and deploy a campus energy telemetry capstone.",
      project_deadline: "2027-06-15T23:59:59.999Z",
      project_mode: "TEAM",
      max_team_size: 4,
      project_required: true,
    });

    // Verify retrieval via GET /api/batches/:id and GET /api/batches
    const getDetail = await request(app)
      .get(`/api/batches/${batchId}`)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(getDetail.status).toBe(200);
    expect(getDetail.body.data).toMatchObject({
      project_title: "Smart Grid Dashboard",
      project_brief: "Design and deploy a campus energy telemetry capstone.",
      project_deadline: "2027-06-15T23:59:59.999Z",
      project_mode: "TEAM",
      max_team_size: 4,
      project_required: true,
    });

    const getList = await request(app)
      .get(`/api/batches?program_id=${teamProg.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(getList.status).toBe(200);
    expect(getList.body.data).toHaveLength(1);
    expect(getList.body.data[0]).toMatchObject({
      id: batchId,
      project_title: "Smart Grid Dashboard",
      project_deadline: "2027-06-15T23:59:59.999Z",
    });

    // Invalid update after initial save does not overwrite saved configuration
    const badAfterSave = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ project_deadline: "2027-07-05" });
    expect(badAfterSave.status).toBe(400);
    const unchangedCheck = await request(app)
      .get(`/api/batches/${batchId}`)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(unchangedCheck.body.data.project_deadline).toBe("2027-06-15T23:59:59.999Z");

    // Authorized Super Admin can also update project config cleanly under existing RBAC rules
    const adminUpd = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ project_title: "Smart Grid Portal v2" });
    expect(adminUpd.status).toBe(200);
    expect(adminUpd.body.data).toMatchObject({
      id: batchId,
      project_title: "Smart Grid Portal v2",
      project_brief: "Design and deploy a campus energy telemetry capstone.",
      project_deadline: "2027-06-15T23:59:59.999Z",
      project_mode: "TEAM",
      max_team_size: 4,
      project_required: true,
    });

    // Closed batch rejects project-config updates
    await request(app).post(`/api/batches/${batchId}/close`).set("Authorization", `Bearer ${adminToken}`);
    const closedUpd = await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Updated Late",
        project_brief: "Should fail",
        project_deadline: "2027-06-20",
      });
    expect(closedUpd.status).toBe(409);
    expect(closedUpd.body.error_code).toBe("BATCH_CLOSED");

    await db.query(`DELETE FROM batches WHERE id = $1`, [batchId]);
    await db.query(`DELETE FROM programs WHERE id = $1`, [teamProg.id]);
    await db.query(`DELETE FROM users WHERE id = $1`, [otherTrainerId]);
  });

  it("blocks deletion when academic/student records depend on the batch, and preserves parent entities after empty batch delete", async () => {
    const activeProg = (
      await db.query<{ id: number }>(`SELECT id FROM programs WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const activeInst = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const pubCourse = (
      await db.query<{ id: number }>(`SELECT id FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const trainer = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'meena.iyer@edunet.org'`)
    ).rows[0];

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: activeProg.id,
        institution_id: activeInst.id,
        course_id: pubCourse.id,
        trainer_id: trainer.id,
        start_date: "2027-08-01",
        end_date: "2027-10-01",
      });
    expect(batchRes.status).toBe(201);
    const batchId = batchRes.body.data.id as number;

    // Adding an attendance session (even with 0 enrolled students) blocks deletion
    const attRes = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-08-02', 'Kickoff', $2) RETURNING id`,
      [batchId, trainer.id],
    );

    const unauthDel = await request(app).delete(`/api/batches/${batchId}`);
    expect(unauthDel.status).toBe(401);

    const missingDel = await request(app)
      .delete("/api/batches/999999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingDel.status).toBe(404);

    const delBlocked = await request(app)
      .delete(`/api/batches/${batchId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delBlocked.status).toBe(409);
    expect(delBlocked.body.error_code).toBe("BATCH_HAS_RECORDS");

    // Clean up academic record -> deletion now succeeds and leaves Program, Institution, Course, Trainer intact
    await db.query(`DELETE FROM attendance_sessions WHERE id = $1`, [attRes.rows[0].id]);
    const delOk = await request(app)
      .delete(`/api/batches/${batchId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delOk.status).toBe(200);

    const afterDel = await request(app)
      .get(`/api/batches/${batchId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(afterDel.status).toBe(404);

    // Parent entities still exist
    expect(
      (await request(app).get(`/api/programs/${activeProg.id}`).set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/institutions/${activeInst.id}`).set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/courses/${pubCourse.id}`).set("Authorization", `Bearer ${adminToken}`)).status,
    ).toBe(200);
    expect((await db.query(`SELECT id FROM users WHERE id = $1`, [trainer.id])).rows.length).toBe(1);

    // Empty batches list returns [] cleanly
    await db.query(`DELETE FROM batches`);
    const emptyBatchesRes = await request(app).get("/api/batches").set("Authorization", `Bearer ${adminToken}`);
    expect(emptyBatchesRes.status).toBe(200);
    expect(emptyBatchesRes.body.data).toEqual([]);
  });
});
