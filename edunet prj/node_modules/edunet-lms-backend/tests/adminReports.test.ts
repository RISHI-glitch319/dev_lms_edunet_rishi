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

describe("T53 — Super Admin Analytics & Reporting API (GET /api/admin/reports)", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let originalCertsDir: string;
  let tempCertsDir: string;

  let adminToken = "";
  let trainerToken = "";
  let studentToken = "";
  let trainerId = 0;

  let prog1Id = 0;
  let prog2Id = 0;
  let inst1Id = 0;
  let inst2Id = 0;
  let courseId = 0;
  let mod1Id = 0;
  let mod2Id = 0;
  let b1Id = 0;
  let b2Id = 0;

  let s1Id = 0;
  let s2Id = 0;
  let s3Id = 0;

  const login = async (role: "SUPER_ADMIN" | "TRAINER" | "STUDENT", email: string, password: string) => {
    const res = await request(app).post("/api/auth/login").send({ role, email, password });
    expect(res.status).toBe(200);
    return res.body.data as { token: string; user: { id: number } };
  };

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    originalCertsDir = env.CERTIFICATES_DIR;
    tempCertsDir = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-reports-t53-"));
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
    studentToken = (await login("STUDENT", "student@edunet.org", "Student@123")).token;

    const p1 = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Analytics Program Alpha",
        sponsor: "Sponsor A",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(p1.status).toBe(201);
    prog1Id = p1.body.data.id;

    const p2 = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Analytics Program Beta",
        sponsor: "Sponsor B",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 50,
        pass_pct: 50,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(p2.status).toBe(201);
    prog2Id = p2.body.data.id;

    const i1 = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Analytics Inst One",
        code: "ANINST1",
        state: "Karnataka",
        district: "Bengaluru",
        contact_person: "Dr Rao",
        contact_phone: "9897100001",
        contact_email: "inst1@edunet.org",
      });
    expect(i1.status).toBe(201);
    inst1Id = i1.body.data.id;

    const i2 = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Analytics Inst Two",
        code: "ANINST2",
        state: "Tamil Nadu",
        district: "Chennai",
        contact_person: "Dr Nair",
        contact_phone: "9897100002",
        contact_email: "inst2@edunet.org",
      });
    expect(i2.status).toBe(201);
    inst2Id = i2.body.data.id;

    const cRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Analytics Course", description: "Two modules" });
    courseId = cRes.body.data.id;
    mod1Id = (
      await request(app)
        .post(`/api/courses/${courseId}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .field("title", "Mod 1")
        .field("material_type", "VIDEO_LINK")
        .field("material_url", "https://example.com/1")
    ).body.data.id;
    mod2Id = (
      await request(app)
        .post(`/api/courses/${courseId}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .field("title", "Mod 2")
        .field("material_type", "VIDEO_LINK")
        .field("material_url", "https://example.com/2")
    ).body.data.id;
    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const mkStudent = async (name: string, email: string, phone: string) => {
      const u = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: name,
          email,
          phone,
          role: "STUDENT",
          year: 3,
          branch: "Computer Science",
          gender: "FEMALE",
        });
      const id = u.body.data.id as number;
      await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
        await hashPassword("Student@123"),
        id,
      ]);
      return id;
    };

    s1Id = await mkStudent("Rep Stu 1", "rep1@edunet.org", "9897000001");
    s2Id = await mkStudent("Rep Stu 2", "rep2@edunet.org", "9897000002");
    s3Id = await mkStudent("Rep Stu 3", "rep3@edunet.org", "9897000003");

    // Batch 1 (prog1, inst1): s1 + s2 enrolled.
    // Attendance: 2 sessions; s1 present 2/2 (100%), s2 present 1/2 (50%) -> batch avg 75%
    // Modules: s1 completes 2/2, s2 completes 1/2 -> 3/4 slots = 75%
    // Certs: s1 ISSUED, s2 NOT_ELIGIBLE -> 1/2 = 50%
    b1Id = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: prog1Id,
          institution_id: inst1Id,
          course_id: courseId,
          trainer_id: trainerId,
          start_date: "2027-01-01",
          end_date: "2027-06-30",
        })
    ).body.data.id;

    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2), ($1, $3)`, [b1Id, s1Id, s2Id]);
    await db.query(
      `INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $4), ($1, $2, $5), ($1, $3, $4)`,
      [b1Id, s1Id, s2Id, mod1Id, mod2Id],
    );
    const b1S1 = (
      await db.query<{ id: number }>(
        `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by) VALUES ($1, '2027-02-01', 'D1', $2) RETURNING id`,
        [b1Id, trainerId],
      )
    ).rows[0].id;
    const b1S2 = (
      await db.query<{ id: number }>(
        `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by) VALUES ($1, '2027-02-02', 'D2', $2) RETURNING id`,
        [b1Id, trainerId],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $3, TRUE), ($1, $4, TRUE), ($2, $3, TRUE), ($2, $4, FALSE)`,
      [b1S1, b1S2, s1Id, s2Id],
    );
    await request(app).post(`/api/batches/${b1Id}/close`).set("Authorization", `Bearer ${adminToken}`);

    // Batch 2 (prog2, inst2): s2 + s3 enrolled (so s2 overlaps across batches -> distinct students across both = 3!).
    // Attendance: 1 session; s2 present 1/1 (100%), s3 present 0/1 (0%) -> batch avg 50%
    // Modules: s2 completes 2/2, s3 completes 0/2 -> 2/4 slots = 50%
    // Certs: s2 ISSUED initially, s3 ISSUED via close then REVOKED -> certified_count = 1 (50%, not 100%)
    b2Id = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: prog2Id,
          institution_id: inst2Id,
          course_id: courseId,
          trainer_id: trainerId,
          start_date: "2027-01-01",
          end_date: "2027-06-30",
        })
    ).body.data.id;
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2), ($1, $3)`, [b2Id, s2Id, s3Id]);
    await db.query(
      `INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3), ($1, $2, $4)`,
      [b2Id, s2Id, mod1Id, mod2Id],
    );
    const b2S1 = (
      await db.query<{ id: number }>(
        `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by) VALUES ($1, '2027-03-01', 'D1', $2) RETURNING id`,
        [b2Id, trainerId],
      )
    ).rows[0].id;
    await db.query(
      `INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE), ($1, $3, FALSE)`,
      [b2S1, s2Id, s3Id],
    );
    await request(app).post(`/api/batches/${b2Id}/close`).set("Authorization", `Bearer ${adminToken}`);
    // Mark s3 as REVOKED and add an unissued ELIGIBLE row to confirm certified_count only counts ISSUED
    await db.query(
      `UPDATE certificates SET status = 'REVOKED', revoked_at = NOW() WHERE batch_id = $1 AND student_id = $2`,
      [b2Id, s3Id],
    );
  });

  afterAll(async () => {
    env.CERTIFICATES_DIR = originalCertsDir;
    fs.rmSync(tempCertsDir, { recursive: true, force: true });
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("enforces Super Admin RBAC, validates filters, aggregates metrics across programs/institutions, and excludes revoked certs", async () => {
    // 1. Authorization
    expect((await request(app).get("/api/admin/reports")).status).toBe(401);
    expect((await request(app).get("/api/admin/reports").set("Authorization", `Bearer ${trainerToken}`)).status).toBe(
      403,
    );
    expect((await request(app).get("/api/admin/reports").set("Authorization", `Bearer ${studentToken}`)).status).toBe(
      403,
    );

    // 2. Invalid and non-existent filters rejected cleanly
    for (const qs of ["?program_id=abc", "?institution_id=-1", "?program_id=0"]) {
      const bad = await request(app).get(`/api/admin/reports${qs}`).set("Authorization", `Bearer ${adminToken}`);
      expect(bad.status).toBe(400);
      expect(bad.body.error_code).toBe("VALIDATION_ERROR");
    }
    for (const qs of ["?program_id=999999", "?institution_id=999999", `?program_id=${prog1Id}&institution_id=999999`]) {
      const missing = await request(app).get(`/api/admin/reports${qs}`).set("Authorization", `Bearer ${adminToken}`);
      expect(missing.status).toBe(404);
      expect(missing.body.error_code).toBe("NOT_FOUND");
    }

    // 2b. Unfiltered overall report matches underlying DB counts and aggregates consistently
    const [dbProgCount, dbBatchCount, dbStudentCount] = await Promise.all([
      db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM programs`),
      db.query<{ count: number }>(`SELECT COUNT(*)::int AS count FROM batches`),
      db.query<{ count: number }>(`SELECT COUNT(DISTINCT student_id)::int AS count FROM batch_enrollments WHERE removed_at IS NULL`),
    ]);
    const allRep = await request(app).get("/api/admin/reports").set("Authorization", `Bearer ${adminToken}`);
    expect(allRep.status).toBe(200);
    expect(allRep.body.data.filters).toEqual({ program_id: null, institution_id: null });
    expect(allRep.body.data.total_programs).toBe(dbProgCount.rows[0].count);
    expect(allRep.body.data.total_batches).toBe(dbBatchCount.rows[0].count);
    expect(allRep.body.data.total_students).toBe(dbStudentCount.rows[0].count);
    expect(allRep.body.data.totals).toMatchObject({
      total_programs: allRep.body.data.total_programs,
      total_batches: allRep.body.data.total_batches,
      total_students: allRep.body.data.total_students,
      avg_attendance_pct: allRep.body.data.avg_attendance_pct,
      avg_completion_pct: allRep.body.data.completion_pct,
      certification_rate_pct: allRep.body.data.certification_rate_pct,
      eligible_certification_rate_pct: allRep.body.data.eligible_certification_rate_pct,
    });
    expect(allRep.body.data.batches_by_program).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          program_id: prog1Id,
          program_name: "Analytics Program Alpha",
          batch_count: 1,
          active_batches: 0,
          closed_batches: 1,
          student_count: 2,
        }),
        expect.objectContaining({
          program_id: prog2Id,
          program_name: "Analytics Program Beta",
          batch_count: 1,
          active_batches: 0,
          closed_batches: 1,
          student_count: 2,
        }),
      ]),
    );
    // Distinct students across b1 (s1, s2) + b2 (s2, s3) + seeded sample batch
    expect(allRep.body.data.total_students).toBeGreaterThanOrEqual(3);

    // 2c. Program with zero batches and batch with zero students handled accurately
    const emptyProgRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Zero Batch Program",
        sponsor: "Sponsor Z",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(emptyProgRes.status).toBe(201);
    const emptyProgId = emptyProgRes.body.data.id as number;

    const emptyProgRep = await request(app)
      .get(`/api/admin/reports?program_id=${emptyProgId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyProgRep.status).toBe(200);
    expect(emptyProgRep.body.data).toMatchObject({
      total_programs: 1,
      total_batches: 0,
      total_students: 0,
      batches_by_program: [
        {
          program_id: emptyProgId,
          program_name: "Zero Batch Program",
          batch_count: 0,
          active_batches: 0,
          closed_batches: 0,
          student_count: 0,
        },
      ],
    });

    // Empty batch (no enrolled students) under emptyProgId counts toward program & total batches cleanly
    const emptyBatchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: emptyProgId,
        institution_id: inst1Id,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-07-01",
        end_date: "2027-09-30",
      });
    expect(emptyBatchRes.status).toBe(201);
    const emptyBatchRep = await request(app)
      .get(`/api/admin/reports?program_id=${emptyProgId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyBatchRep.status).toBe(200);
    expect(emptyBatchRep.body.data).toMatchObject({
      total_programs: 1,
      total_batches: 1,
      total_students: 0,
      avg_attendance_pct: null,
      completion_pct: null,
      certification_rate_pct: null,
      eligible_certification_rate_pct: null,
      batches_by_program: [
        {
          program_id: emptyProgId,
          program_name: "Zero Batch Program",
          batch_count: 1,
          active_batches: 1,
          closed_batches: 0,
          student_count: 0,
          eligible_count: 0,
          certified_count: 0,
          certification_pct: null,
          eligible_certification_pct: null,
        },
      ],
      rows: [
        expect.objectContaining({
          program_id: emptyProgId,
          students: 0,
          eligible_count: 0,
          certified_count: 0,
          certification_pct: null,
          eligible_certification_pct: null,
        }),
      ],
    });

    // 3. Program-filtered metrics (prog1 -> b1 only)
    const p1Rep = await request(app)
      .get(`/api/admin/reports?program_id=${prog1Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(p1Rep.status).toBe(200);
    expect(p1Rep.body.data).toMatchObject({
      total_programs: 1,
      total_batches: 1,
      total_students: 2,
      avg_attendance_pct: 75,
      completion_pct: 75,
      certification_rate_pct: 50,
      eligible_certification_rate_pct: 100,
      batches_by_program: [
        {
          program_id: prog1Id,
          eligible_count: 1,
          certified_count: 1,
          certification_pct: 50,
          eligible_certification_pct: 100,
        },
      ],
    });

    // 4. Institution-filtered metrics (inst2 -> b2 only; s2 ISSUED (1/2 = 50%), s3 NOT_ELIGIBLE/REVOKED excluded)
    const i2Rep = await request(app)
      .get(`/api/admin/reports?institution_id=${inst2Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(i2Rep.status).toBe(200);
    expect(i2Rep.body.data).toMatchObject({
      total_programs: 1,
      total_batches: 1,
      total_students: 2,
      avg_attendance_pct: 50,
      completion_pct: 50,
      certification_rate_pct: 50,
      eligible_certification_rate_pct: 100,
    });

    // If s2's certificate is marked ELIGIBLE (unissued) or REVOKED, certification_rate_pct and eligible_certification_rate_pct drop to 0
    await db.query(`UPDATE certificates SET status = 'ELIGIBLE' WHERE batch_id = $1 AND student_id = $2`, [b2Id, s2Id]);
    const i2Unissued = await request(app)
      .get(`/api/admin/reports?institution_id=${inst2Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(i2Unissued.status).toBe(200);
    expect(i2Unissued.body.data.certification_rate_pct).toBe(0);
    expect(i2Unissued.body.data.eligible_certification_rate_pct).toBe(0);
    expect(i2Unissued.body.data.totals.eligible_students).toBe(1);
    expect(i2Unissued.body.data.totals.certified_students).toBe(0);
    expect(i2Unissued.body.data.batches_by_program[0]).toMatchObject({
      eligible_count: 1,
      certified_count: 0,
      certification_pct: 0,
      eligible_certification_pct: 0,
    });

    // 5. Combined non-matching filter (prog1 + inst2 -> empty set with nulls)
    const comboEmpty = await request(app)
      .get(`/api/admin/reports?program_id=${prog1Id}&institution_id=${inst2Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(comboEmpty.status).toBe(200);
    expect(comboEmpty.body.data).toMatchObject({
      total_programs: 0,
      total_batches: 0,
      total_students: 0,
      avg_attendance_pct: null,
      completion_pct: null,
      certification_rate_pct: null,
      rows: [],
    });

    // 6. Combined matching filter (prog1 + inst1 -> 100% consistent)
    const comboMatch = await request(app)
      .get(`/api/admin/reports?program_id=${prog1Id}&institution_id=${inst1Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(comboMatch.status).toBe(200);
    expect(comboMatch.body.data.filters).toEqual({ program_id: prog1Id, institution_id: inst1Id });
    expect(comboMatch.body.data.totals).toMatchObject({
      total_programs: 1,
      total_batches: 1,
      closed_batches: 1,
      active_batches: 0,
      total_students: 2,
      certified_students: 1,
      certification_rate_pct: 50,
    });

    // 7. DB error returns controlled 500 without leaking internals
    const spy = vi.spyOn(db, "query").mockRejectedValueOnce(new Error("Simulated analytics failure"));
    const dbErr = await request(app).get("/api/admin/reports").set("Authorization", `Bearer ${adminToken}`);
    spy.mockRestore();
    expect(dbErr.status).toBe(500);
    expect(JSON.stringify(dbErr.body)).not.toContain("Simulated analytics failure");
  });

  it("T55 — exports filtered & unfiltered CSV reports with matching 6 dashboard metrics, proper download headers, RBAC, and error handling", async () => {
    const parseSummary = (csvText: string): Record<string, string> => {
      const normalized = csvText.replace(/^\uFEFF/, "");
      const lines = normalized.split(/\r?\n/);
      const summaryStart = lines.indexOf("metric,value");
      expect(summaryStart).toBeGreaterThan(-1);
      const out: Record<string, string> = {};
      for (const line of lines.slice(summaryStart + 1)) {
        if (!line.trim()) continue;
        const comma = line.indexOf(",");
        out[line.slice(0, comma)] = line.slice(comma + 1);
      }
      return out;
    };

    // 1. Authorization: 401 unauthenticated, 403 TRAINER/STUDENT
    expect((await request(app).get("/api/admin/reports/export.csv")).status).toBe(401);
    expect(
      (await request(app).get("/api/admin/reports/export.csv").set("Authorization", `Bearer ${trainerToken}`)).status,
    ).toBe(403);
    expect(
      (await request(app).get("/api/admin/reports/export.csv").set("Authorization", `Bearer ${studentToken}`)).status,
    ).toBe(403);

    // 2. Invalid and non-existent filters rejected
    for (const qs of ["?program_id=bad", "?institution_id=0", "?institution_id=-2"]) {
      const bad = await request(app)
        .get(`/api/admin/reports/export.csv${qs}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(bad.status).toBe(400);
      expect(bad.body.error_code).toBe("VALIDATION_ERROR");
    }
    for (const qs of ["?program_id=999999", "?institution_id=999999"]) {
      const missing = await request(app)
        .get(`/api/admin/reports/export.csv${qs}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(missing.status).toBe(404);
      expect(missing.body.error_code).toBe("NOT_FOUND");
    }

    // 3. Unfiltered export headers & metrics match GET /api/admin/reports
    const [jsonAll, csvAll] = await Promise.all([
      request(app).get("/api/admin/reports").set("Authorization", `Bearer ${adminToken}`),
      request(app).get("/api/admin/reports/export.csv").set("Authorization", `Bearer ${adminToken}`),
    ]);
    expect(csvAll.status).toBe(200);
    expect(csvAll.headers["content-type"]).toContain("text/csv");
    expect(csvAll.headers["content-disposition"]).toContain("attachment;");
    expect(csvAll.headers["content-disposition"]).toContain(".csv");
    expect(csvAll.headers["cache-control"]).toBe("no-store");
    expect(csvAll.text.startsWith("\uFEFFbatch_code,program,institution,students,attendance_pct,completion_pct,certification_pct,trainer,status")).toBe(true);
    expect(parseSummary(csvAll.text)).toEqual({
      total_programs: String(jsonAll.body.data.total_programs),
      total_batches: String(jsonAll.body.data.total_batches),
      total_students: String(jsonAll.body.data.total_students),
      avg_attendance_pct: String(jsonAll.body.data.avg_attendance_pct ?? ""),
      completion_pct: String(jsonAll.body.data.completion_pct ?? ""),
      certification_rate_pct: String(jsonAll.body.data.certification_rate_pct ?? ""),
    });

    // 4. Program-only, Institution-only, Combined matching filters match dashboard JSON & isolate rows
    for (const { qs, expectIncluded, expectExcluded } of [
      {
        qs: `?program_id=${prog1Id}`,
        expectIncluded: "Analytics Program Alpha",
        expectExcluded: "Analytics Program Beta",
      },
      {
        qs: `?institution_id=${inst2Id}`,
        expectIncluded: "Analytics Program Beta",
        expectExcluded: "Analytics Program Alpha",
      },
      {
        qs: `?program_id=${prog1Id}&institution_id=${inst1Id}`,
        expectIncluded: "Analytics Program Alpha",
        expectExcluded: "Analytics Program Beta",
      },
    ]) {
      const [jsonRes, csvRes] = await Promise.all([
        request(app).get(`/api/admin/reports${qs}`).set("Authorization", `Bearer ${adminToken}`),
        request(app).get(`/api/admin/reports/export.csv${qs}`).set("Authorization", `Bearer ${adminToken}`),
      ]);
      expect(csvRes.status).toBe(200);
      expect(csvRes.headers["content-type"]).toContain("text/csv");
      expect(csvRes.text).toContain(expectIncluded);
      expect(csvRes.text).not.toContain(expectExcluded);
      expect(parseSummary(csvRes.text)).toEqual({
        total_programs: String(jsonRes.body.data.total_programs),
        total_batches: String(jsonRes.body.data.total_batches),
        total_students: String(jsonRes.body.data.total_students),
        avg_attendance_pct: String(jsonRes.body.data.avg_attendance_pct ?? ""),
        completion_pct: String(jsonRes.body.data.completion_pct ?? ""),
        certification_rate_pct: String(jsonRes.body.data.certification_rate_pct ?? ""),
      });
    }

    // 4b. CSV escaping preserves commas and quotes safely in exported file
    const specialProg = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: 'Program "CSV, Escaped"',
        sponsor: "Sponsor E",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(specialProg.status).toBe(201);
    const specialBatch = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: specialProg.body.data.id,
        institution_id: inst1Id,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-10-01",
        end_date: "2027-12-31",
      });
    expect(specialBatch.status).toBe(201);
    const escapedCsv = await request(app)
      .get(`/api/admin/reports/export.csv?program_id=${specialProg.body.data.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(escapedCsv.status).toBe(200);
    expect(escapedCsv.text).toContain('"Program ""CSV, Escaped"""');

    // 5. Empty dataset combination exports valid CSV with 0 counts and blank null percentages
    const csvEmpty = await request(app)
      .get(`/api/admin/reports/export.csv?program_id=${prog1Id}&institution_id=${inst2Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(csvEmpty.status).toBe(200);
    expect(csvEmpty.headers["content-type"]).toContain("text/csv");
    expect(parseSummary(csvEmpty.text)).toEqual({
      total_programs: "0",
      total_batches: "0",
      total_students: "0",
      avg_attendance_pct: "",
      completion_pct: "",
      certification_rate_pct: "",
    });

    // 6. Export failure returns controlled 500 JSON (never half-written text/csv) without leaking internals
    const spy = vi.spyOn(db, "query").mockRejectedValueOnce(new Error("Simulated CSV DB crash"));
    const failRes = await request(app)
      .get("/api/admin/reports/export.csv")
      .set("Authorization", `Bearer ${adminToken}`);
    spy.mockRestore();
    expect(failRes.status).toBe(500);
    expect(failRes.headers["content-type"]).toContain("application/json");
    expect(JSON.stringify(failRes.body)).not.toContain("Simulated CSV DB crash");
  });
});
