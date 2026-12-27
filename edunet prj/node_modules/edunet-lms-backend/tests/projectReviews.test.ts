import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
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

describe("T44 — Trainer Project Review & Resubmission APIs", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let originalProjectsDir: string;
  let tempProjectsDir: string;

  let adminToken = "";
  let trainerToken = "";
  let trainerId = 0;
  let otherTrainerToken = "";
  let instId = 0;
  let courseId = 0;

  let leaderId = 0;
  let leaderToken = "";
  let memberId = 0;
  let memberToken = "";
  let soloStuId = 0;
  let soloStuToken = "";

  let batchId = 0;
  let teamId = 0;
  let soloRegId = 0;

  const login = async (role: "SUPER_ADMIN" | "TRAINER" | "STUDENT", email: string, password: string) => {
    const res = await request(app).post("/api/auth/login").send({ role, email, password });
    expect(res.status).toBe(200);
    return res.body.data as { token: string; user: { id: number } };
  };

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    originalProjectsDir = env.PROJECTS_DIR;
    tempProjectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-proj-rev-"));
    env.PROJECTS_DIR = tempProjectsDir;

    pg = new PGlite();
    db = createPgliteAdapter(pg);
    setDb(db);
    await runMigrations(db);
    await seedDatabase(db);
    app = createApp();

    adminToken = (await login("SUPER_ADMIN", "admin@edunet.org", "Admin@123")).token;
    const trainerAuth = await login("TRAINER", "meena.iyer@edunet.org", "Trainer@123");
    trainerToken = trainerAuth.token;
    trainerId = trainerAuth.user.id;

    const otherTrRes = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Unassigned Reviewer",
        email: "other.rev@edunet.org",
        phone: "9893000099",
        role: "TRAINER",
      });
    expect(otherTrRes.status).toBe(201);
    await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
      await hashPassword("Trainer@1234"),
      otherTrRes.body.data.id,
    ]);
    otherTrainerToken = (await login("TRAINER", "other.rev@edunet.org", "Trainer@1234")).token;

    instId = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0].id;
    courseId = (
      await db.query<{ id: number }>(`SELECT id FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1`)
    ).rows[0].id;

    const createStudent = async (name: string, email: string, phone: string) => {
      const res = await request(app)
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
      expect(res.status).toBe(201);
      const id = res.body.data.id as number;
      await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
        await hashPassword("Student@123"),
        id,
      ]);
      const logged = await login("STUDENT", email, "Student@123");
      return { id, token: logged.token };
    };

    const stLeader = await createStudent("Rev Leader", "rev.leader@edunet.org", "9893000001");
    const stMember = await createStudent("Rev Member", "rev.member@edunet.org", "9893000002");
    const stSolo = await createStudent("Rev Solo", "rev.solo@edunet.org", "9893000003");
    leaderId = stLeader.id;
    leaderToken = stLeader.token;
    memberId = stMember.id;
    memberToken = stMember.token;
    soloStuId = stSolo.id;
    soloStuToken = stSolo.token;

    const pRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Review Cycles Program",
        sponsor: "Edunet",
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
    batchId = bRes.body.data.id as number;

    await request(app)
      .patch(`/api/batches/${batchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Review Workflow Capstone",
        project_brief: "Full Team & Solo review cycles.",
        project_deadline: "2027-06-25T23:59:00.000Z",
      });

    for (const sid of [leaderId, memberId, soloStuId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, sid]);
    }

    const tRes = await request(app)
      .post(`/api/batches/${batchId}/teams`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ name: "Review Team", member_ids: [memberId] });
    expect(tRes.status).toBe(201);
    teamId = tRes.body.data.id;

    const sRes = await request(app)
      .post(`/api/batches/${batchId}/solo`)
      .set("Authorization", `Bearer ${soloStuToken}`);
    expect(sRes.status).toBe(201);
    soloRegId = sRes.body.data.id;
  });

  afterAll(async () => {
    env.PROJECTS_DIR = originalProjectsDir;
    fs.rmSync(tempProjectsDir, { recursive: true, force: true });
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("supports Trainer & Super Admin review cycles for Team and Solo submissions while preserving history and enforcing rules", async () => {
    // 1. Both Team Leader and Solo participant submit v1
    const teamV1Res = await request(app)
      .post(`/api/teams/${teamId}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .attach("file", Buffer.from("print('team-v1')\n"), "team-v1.py");
    expect(teamV1Res.status).toBe(201);
    const teamV1Id = teamV1Res.body.data.id as number;

    const soloV1Res = await request(app)
      .post(`/api/batches/${batchId}/project/submit`)
      .set("Authorization", `Bearer ${soloStuToken}`)
      .send({ repo_url: "https://github.com/edunet-org/rev-solo-v1" });
    expect(soloV1Res.status).toBe(201);
    const soloV1Id = soloV1Res.body.data.id as number;

    // 2. Authorization & filter validation on GET /batches/:id/project-submissions and GET /project-submissions/:id
    expect((await request(app).get(`/api/batches/${batchId}/project-submissions`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/batches/${batchId}/project-submissions`).set("Authorization", `Bearer ${leaderToken}`))
        .status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/batches/${batchId}/project-submissions`)
          .set("Authorization", `Bearer ${otherTrainerToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/batches/${batchId}/project-submissions?status=BOGUS`)
          .set("Authorization", `Bearer ${trainerToken}`)
      ).status,
    ).toBe(400);

    // Assigned Trainer and Super Admin can inspect both Team and Solo submissions
    const adminListRes = await request(app)
      .get(`/api/batches/${batchId}/project-submissions`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminListRes.status).toBe(200);
    expect(adminListRes.body.data).toHaveLength(2);

    const trainerListRes = await request(app)
      .get(`/api/batches/${batchId}/project-submissions?status=SUBMITTED`)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(trainerListRes.status).toBe(200);
    expect(trainerListRes.body.data).toHaveLength(2);
    expect(trainerListRes.body.data.map((r: { kind: string }) => r.kind).sort()).toEqual(["SOLO", "TEAM"]);

    // 3. Review validation & RBAC checks on POST /project-submissions/:id/review
    expect((await request(app).post(`/api/project-submissions/${teamV1Id}/review`).send({})).status).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${teamV1Id}/review`)
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({ score: 80, feedback: "No", status: "APPROVED" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${teamV1Id}/review`)
          .set("Authorization", `Bearer ${otherTrainerToken}`)
          .send({ score: 80, feedback: "Unassigned", status: "APPROVED" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${teamV1Id}/review`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ score: 105, feedback: "Out of range", status: "APPROVED" })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${teamV1Id}/review`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ score: 50, feedback: "   ", status: "NEEDS_CHANGES" })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${teamV1Id}/review`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ score: 70, feedback: "Bad status", status: "UNDER_REVIEW" })
      ).status,
    ).toBe(400);

    // 4. Trainer marks both Team v1 and Solo v1 as NEEDS_CHANGES
    const teamRev1 = await request(app)
      .post(`/api/project-submissions/${teamV1Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 58.5, feedback: "Improve error handling", status: "NEEDS_CHANGES", version: 1 });
    expect(teamRev1.status).toBe(200);
    expect(teamRev1.body.data).toMatchObject({
      id: teamV1Id,
      status: "NEEDS_CHANGES",
      score: 58.5,
      feedback: "Improve error handling",
      reviewed_by: trainerId,
    });
    expect(teamRev1.body.data.reviewed_at).toBeTruthy();

    const soloRev1 = await request(app)
      .post(`/api/project-submissions/${soloV1Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 62, feedback: "Add unit tests", status: "NEEDS_CHANGES", version: 1 });
    expect(soloRev1.status).toBe(200);

    // Regular team member CANNOT resubmit; only Team Leader & Solo owner can resubmit
    expect(
      (
        await request(app)
          .post(`/api/teams/${teamId}/submit`)
          .set("Authorization", `Bearer ${memberToken}`)
          .send({ repo_url: "https://github.com/edunet-org/member-blocked" })
      ).status,
    ).toBe(403);

    // Team Leader & Solo participant submit v2
    const teamV2Res = await request(app)
      .post(`/api/teams/${teamId}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .attach("file", Buffer.from("print('team-v2')\n"), "team-v2.py");
    expect(teamV2Res.status).toBe(201);
    const teamV2Id = teamV2Res.body.data.id as number;
    expect(teamV2Id).not.toBe(teamV1Id);
    expect(teamV2Res.body.data.version).toBe(2);

    const soloV2Res = await request(app)
      .post(`/api/batches/${batchId}/project/submit`)
      .set("Authorization", `Bearer ${soloStuToken}`)
      .send({ repo_url: "https://github.com/edunet-org/rev-solo-v2" });
    expect(soloV2Res.status).toBe(201);
    const soloV2Id = soloV2Res.body.data.id as number;
    expect(soloV2Res.body.data.version).toBe(2);

    // Reviewing superseded v1 fails with 409 NOT_LATEST_VERSION and reports true latest_version: 2
    const staleTeamRev = await request(app)
      .post(`/api/project-submissions/${teamV1Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 85, feedback: "Oops old", status: "APPROVED" });
    expect(staleTeamRev.status).toBe(409);
    expect(staleTeamRev.body.error_code).toBe("NOT_LATEST_VERSION");
    expect(staleTeamRev.body.details).toEqual({ latest_version: 2 });

    // Cycle 2: Team v2 -> NEEDS_CHANGES -> Team v3 -> APPROVED (testing repeated review cycle)
    const teamRev2 = await request(app)
      .post(`/api/project-submissions/${teamV2Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 74, feedback: "Almost there, add README", status: "NEEDS_CHANGES", version: 2 });
    expect(teamRev2.status).toBe(200);

    const teamV3Res = await request(app)
      .post(`/api/teams/${teamId}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .attach("file", Buffer.from("print('team-v3')\n"), "team-v3.py");
    expect(teamV3Res.status).toBe(201);
    const teamV3Id = teamV3Res.body.data.id as number;
    expect(teamV3Res.body.data.version).toBe(3);

    // Super Admin approves Team v3, Trainer approves Solo v2
    const teamApprove = await request(app)
      .post(`/api/project-submissions/${teamV3Id}/review`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ score: 94.5, feedback: "Excellent final submission", status: "APPROVED", version: 3 });
    expect(teamApprove.status).toBe(200);
    expect(teamApprove.body.data.history.map((h: { version: number }) => h.version)).toEqual([2, 1]);

    const soloApprove = await request(app)
      .post(`/api/project-submissions/${soloV2Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 89, feedback: "Clean tests", status: "APPROVED", version: 2 });
    expect(soloApprove.status).toBe(200);
    expect(soloApprove.body.data).toMatchObject({
      id: soloV2Id,
      solo_registration_id: soloRegId,
      status: "APPROVED",
      score: 89,
    });

    // Once APPROVED: neither re-review nor student resubmission is allowed
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${teamV3Id}/review`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ score: 50, feedback: "Try revert", status: "NEEDS_CHANGES", version: 3 })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post(`/api/teams/${teamId}/submit`)
          .set("Authorization", `Bearer ${leaderToken}`)
          .send({ repo_url: "https://github.com/edunet-org/after-approve" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post(`/api/batches/${batchId}/project/submit`)
          .set("Authorization", `Bearer ${soloStuToken}`)
          .send({ repo_url: "https://github.com/edunet-org/solo-after-approve" })
      ).status,
    ).toBe(409);

    // Status filter on batch list returns both APPROVED latest submissions; historical team-v1 file remains downloadable
    const approvedList = await request(app)
      .get(`/api/batches/${batchId}/project-submissions?status=APPROVED`)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(approvedList.status).toBe(200);
    expect(approvedList.body.data).toHaveLength(2);
    expect(approvedList.body.data.find((r: { kind: string }) => r.kind === "TEAM").version).toBe(3);

    const v1HistoryDl = await request(app)
      .get(teamV1Res.body.data.files[0].download_url)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(v1HistoryDl.status).toBe(200);
  });

  it("enforces detail RBAC, blocks resubmission when SUBMITTED or past deadline, and handles missing resources", async () => {
    // Nonexistent batch / submission return 404
    expect(
      (await request(app).get(`/api/batches/999999/project-submissions`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/project-submissions/999999`).set("Authorization", `Bearer ${trainerToken}`)).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/999999/review`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ score: 80, feedback: "Good", status: "APPROVED" })
      ).status,
    ).toBe(404);

    // Create a fresh batch with an active future deadline for resubmission & deadline tests
    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Deadline Review Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "BOTH",
        max_team_size: 3,
        project_required: true,
      });
    expect(progRes.status).toBe(201);

    const b2Res = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: progRes.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(b2Res.status).toBe(201);
    const b2Id = b2Res.body.data.id as number;

    await db.query(
      `UPDATE batches SET project_title = $1, project_brief = $2, project_deadline = $3 WHERE id = $4`,
      ["Deadline Cap", "Brief", "2027-06-20T12:00:00.000Z", b2Id],
    );
    for (const sid of [leaderId, memberId, soloStuId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [b2Id, sid]);
    }

    const t2Res = await request(app)
      .post(`/api/batches/${b2Id}/teams`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ name: "Deadline Team", member_ids: [memberId] });
    expect(t2Res.status).toBe(201);
    const t2Id = t2Res.body.data.id as number;

    const s2Res = await request(app)
      .post(`/api/batches/${b2Id}/solo`)
      .set("Authorization", `Bearer ${soloStuToken}`);
    expect(s2Res.status).toBe(201);

    const subTeam = await request(app)
      .post(`/api/teams/${t2Id}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ repo_url: "https://github.com/edunet-org/dl-team-1" });
    expect(subTeam.status).toBe(201);
    const subTeamId = subTeam.body.data.id as number;

    const subSolo = await request(app)
      .post(`/api/batches/${b2Id}/project/submit`)
      .set("Authorization", `Bearer ${soloStuToken}`)
      .send({ repo_url: "https://github.com/edunet-org/dl-solo-1" });
    expect(subSolo.status).toBe(201);
    const subSoloId = subSolo.body.data.id as number;

    // Detail endpoint RBAC: assigned trainer, admin, team member see 200; unassigned trainer & unrelated student get 403
    expect(
      (await request(app).get(`/api/project-submissions/${subTeamId}`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/project-submissions/${subTeamId}`).set("Authorization", `Bearer ${adminToken}`))
        .status,
    ).toBe(200);
    expect(
      (await request(app).get(`/api/project-submissions/${subTeamId}`).set("Authorization", `Bearer ${memberToken}`))
        .status,
    ).toBe(200);
    expect(
      (
        await request(app)
          .get(`/api/project-submissions/${subTeamId}`)
          .set("Authorization", `Bearer ${otherTrainerToken}`)
      ).status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/project-submissions/${subTeamId}`).set("Authorization", `Bearer ${soloStuToken}`))
        .status,
    ).toBe(403);

    // Resubmitting while status is still SUBMITTED is blocked (RESUBMIT_NOT_ALLOWED)
    const prematureResubmit = await request(app)
      .post(`/api/teams/${t2Id}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ repo_url: "https://github.com/edunet-org/dl-team-2" });
    expect(prematureResubmit.status).toBe(409);
    expect(prematureResubmit.body.error_code).toBe("RESUBMIT_NOT_ALLOWED");

    // Trainer marks both NEEDS_CHANGES (negative/missing score rejected first)
    expect(
      (
        await request(app)
          .post(`/api/project-submissions/${subTeamId}/review`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ score: -5, feedback: "Invalid score", status: "NEEDS_CHANGES" })
      ).status,
    ).toBe(400);

    await request(app)
      .post(`/api/project-submissions/${subTeamId}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 50, feedback: "Fix bugs before deadline", status: "NEEDS_CHANGES" });
    await request(app)
      .post(`/api/project-submissions/${subSoloId}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 55, feedback: "Fix bugs before deadline", status: "NEEDS_CHANGES" });

    // Simulate passed deadline -> resubmission blocked for both Team and Solo
    await db.query(`UPDATE batches SET project_deadline = $1 WHERE id = $2`, [
      new Date(Date.now() - 60_000).toISOString(),
      b2Id,
    ]);

    const lateTeam = await request(app)
      .post(`/api/teams/${t2Id}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ repo_url: "https://github.com/edunet-org/dl-team-late" });
    expect(lateTeam.status).toBe(409);
    expect(lateTeam.body.error_code).toBe("PROJECT_DEADLINE_PASSED");

    const lateSolo = await request(app)
      .post(`/api/batches/${b2Id}/project/submit`)
      .set("Authorization", `Bearer ${soloStuToken}`)
      .send({ repo_url: "https://github.com/edunet-org/dl-solo-late" });
    expect(lateSolo.status).toBe(409);
    expect(lateSolo.body.error_code).toBe("PROJECT_DEADLINE_PASSED");
  });

  it("rejects malformed IDs, keeps student my-submission synced, and preserves consistency under concurrent resubmission & review", async () => {
    // Malformed / invalid IDs return 400 VALIDATION_ERROR
    for (const badId of ["abc", "0", "-5"]) {
      expect(
        (
          await request(app)
            .get(`/api/batches/${badId}/project-submissions`)
            .set("Authorization", `Bearer ${trainerToken}`)
        ).status,
      ).toBe(400);
      expect(
        (
          await request(app)
            .get(`/api/project-submissions/${badId}`)
            .set("Authorization", `Bearer ${trainerToken}`)
        ).status,
      ).toBe(400);
      expect(
        (
          await request(app)
            .post(`/api/project-submissions/${badId}/review`)
            .set("Authorization", `Bearer ${trainerToken}`)
            .send({ score: 80, feedback: "Good", status: "APPROVED" })
        ).status,
      ).toBe(400);
    }

    // Create fresh batch for concurrency + student my-submission sync checks
    const p3Res = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Concurrent Review Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "BOTH",
        max_team_size: 3,
        project_required: true,
      });
    expect(p3Res.status).toBe(201);

    const b3Res = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: p3Res.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(b3Res.status).toBe(201);
    const b3Id = b3Res.body.data.id as number;

    await db.query(
      `UPDATE batches SET project_title = $1, project_brief = $2, project_deadline = $3 WHERE id = $4`,
      ["Concurrent Cap", "Concurrency checks", "2027-06-25T23:59:00.000Z", b3Id],
    );
    for (const sid of [leaderId, memberId, soloStuId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [b3Id, sid]);
    }

    const t3Res = await request(app)
      .post(`/api/batches/${b3Id}/teams`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ name: "Race Team", member_ids: [memberId] });
    expect(t3Res.status).toBe(201);
    const t3Id = t3Res.body.data.id as number;

    const v1 = await request(app)
      .post(`/api/teams/${t3Id}/submit`)
      .set("Authorization", `Bearer ${leaderToken}`)
      .send({ repo_url: "https://github.com/edunet-org/race-v1" });
    expect(v1.status).toBe(201);
    const v1Id = v1.body.data.id as number;

    await request(app)
      .post(`/api/project-submissions/${v1Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 65, feedback: "Resubmit with docs", status: "NEEDS_CHANGES", version: 1 });

    // Student-facing GET /api/batches/:id/my-submission reflects NEEDS_CHANGES review and allows resubmit
    const mySubAfterReview = await request(app)
      .get(`/api/batches/${b3Id}/my-submission`)
      .set("Authorization", `Bearer ${leaderToken}`);
    expect(mySubAfterReview.status).toBe(200);
    expect(mySubAfterReview.body.data).toMatchObject({
      mode: "TEAM",
      can_submit: false,
      can_resubmit: true,
    });
    expect(mySubAfterReview.body.data.submission).toMatchObject({
      id: v1Id,
      version: 1,
      status: "NEEDS_CHANGES",
      score: 65,
      feedback: "Resubmit with docs",
    });

    // Concurrent Team Leader resubmissions when NEEDS_CHANGES: only 1 creates v2; the other rejects cleanly
    const [resubA, resubB] = await Promise.all([
      request(app)
        .post(`/api/teams/${t3Id}/submit`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ repo_url: "https://github.com/edunet-org/race-v2-a" }),
      request(app)
        .post(`/api/teams/${t3Id}/submit`)
        .set("Authorization", `Bearer ${leaderToken}`)
        .send({ repo_url: "https://github.com/edunet-org/race-v2-b" }),
    ]);
    const resubStatuses = [resubA.status, resubB.status].sort((a, b) => a - b);
    expect(resubStatuses).toEqual([201, 409]);

    const latestRowRes = await db.query<{ id: number; version: number }>(
      `SELECT id, version FROM project_submissions WHERE team_id = $1 AND is_latest = TRUE`,
      [t3Id],
    );
    expect(latestRowRes.rows).toHaveLength(1);
    expect(latestRowRes.rows[0].version).toBe(2);
    const v2Id = latestRowRes.rows[0].id;

    // Concurrent reviews on v2 (APPROVED vs APPROVED / NEEDS_CHANGES): serialized safely; once APPROVED, the other fails with 409
    const [revA, revB] = await Promise.all([
      request(app)
        .post(`/api/project-submissions/${v2Id}/review`)
        .set("Authorization", `Bearer ${trainerToken}`)
        .send({ score: 92, feedback: "Approved", status: "APPROVED", version: 2 }),
      request(app)
        .post(`/api/project-submissions/${v2Id}/review`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ score: 91, feedback: "Approved by admin", status: "APPROVED", version: 2 }),
    ]);
    expect([revA.status, revB.status].sort((a, b) => a - b)).toEqual([200, 409]);
    const conflictResp = revA.status === 409 ? revA : revB;
    expect(conflictResp.body.error_code).toBe("PROJECT_ALREADY_APPROVED");

    // Student my-submission reflects final APPROVED state + v1 review history preserved
    const finalMySub = await request(app)
      .get(`/api/batches/${b3Id}/my-submission`)
      .set("Authorization", `Bearer ${leaderToken}`);
    expect(finalMySub.status).toBe(200);
    expect(finalMySub.body.data.can_resubmit).toBe(false);
    expect(finalMySub.body.data.submission).toMatchObject({
      id: v2Id,
      version: 2,
      status: "APPROVED",
    });
    expect(finalMySub.body.data.history).toHaveLength(1);
    expect(finalMySub.body.data.history[0]).toMatchObject({
      id: v1Id,
      version: 1,
      status: "NEEDS_CHANGES",
      score: 65,
      feedback: "Resubmit with docs",
    });
  });
});
