import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { setDb, withTransaction, type Database, type DatabaseClient } from "../src/db/pool.js";
import { seedDatabase } from "../src/db/seed.js";
import {
  persistTeamWithMembers,
  projectTeamService,
  validateTeamAdditionRules,
} from "../src/services/projectTeamService.js";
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
  let connLock: Promise<void> = Promise.resolve();
  return {
    query: execOrQuery,
    async connect(): Promise<DatabaseClient> {
      let releaseConn!: () => void;
      const prev = connLock;
      connLock = new Promise<void>((resolve) => {
        releaseConn = resolve;
      });
      await prev;
      let released = false;
      return {
        query: execOrQuery,
        release() {
          if (!released) {
            released = true;
            releaseConn();
          }
        },
      };
    },
    async end() {
      await pg.close();
    },
  };
};

describe("Student Capstone Project Team APIs", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  let adminToken = "";
  let trainerToken = "";
  let s1Token = "";
  let s2Token = "";
  let s3Token = "";
  let s4Token = "";
  let outsiderToken = "";

  let s1Id = 0;
  let s2Id = 0;
  let s3Id = 0;
  let s4Id = 0;
  let outsiderId = 0;

  let instId = 0;
  let courseId = 0;
  let trainerId = 0;

  let teamBatchId = 0;
  let soloBatchId = 0;
  let bothBatchId = 0;
  let otherBatchId = 0;

  const login = async (role: string, email: string, password: string) => {
    const res = await request(app).post("/api/auth/login").send({ role, email, password });
    expect(res.status).toBe(200);
    return res.body.data as { token: string; user: { id: number } };
  };

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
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

    const st1 = await createStudent("Team Stu 1", "team.stu1@edunet.org", "9891000001");
    const st2 = await createStudent("Team Stu 2", "team.stu2@edunet.org", "9891000002");
    const st3 = await createStudent("Team Stu 3", "team.stu3@edunet.org", "9891000003");
    const st4 = await createStudent("Team Stu 4", "team.stu4@edunet.org", "9891000004");
    const out = await createStudent("Other Batch Stu", "team.other@edunet.org", "9891000005");

    s1Id = st1.id;
    s1Token = st1.token;
    s2Id = st2.id;
    s2Token = st2.token;
    s3Id = st3.id;
    s3Token = st3.token;
    s4Id = st4.id;
    s4Token = st4.token;
    outsiderId = out.id;
    outsiderToken = out.token;

    const createProgramAndBatch = async (
      name: string,
      projectMode: "SOLO" | "TEAM" | "BOTH",
      maxTeamSize: number | null,
    ) => {
      const pRes = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name,
          sponsor: "Edunet",
          eligibility_years: [2, 3, 4],
          eligibility_branches: ["Computer Science"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: projectMode,
          ...(maxTeamSize !== null ? { max_team_size: maxTeamSize } : {}),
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
      return bRes.body.data.id as number;
    };

    teamBatchId = await createProgramAndBatch("Team Mode Capstone", "TEAM", 3);
    soloBatchId = await createProgramAndBatch("Solo Mode Capstone", "SOLO", null);
    bothBatchId = await createProgramAndBatch("Both Mode Capstone", "BOTH", 3);
    otherBatchId = await createProgramAndBatch("Other Batch Capstone", "TEAM", 3);

    for (const sid of [s1Id, s2Id, s3Id, s4Id]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
        teamBatchId,
        sid,
      ]);
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
        soloBatchId,
        sid,
      ]);
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
        bothBatchId,
        sid,
      ]);
    }
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
      otherBatchId,
      outsiderId,
    ]);
  });

  afterAll(async () => {
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("lists eligible same-batch students, enforces auth/batch isolation, and hides sensitive fields", async () => {
    expect((await request(app).get(`/api/batches/${teamBatchId}/available-students`)).status).toBe(401);
    expect(
      (
        await request(app)
          .get(`/api/batches/${teamBatchId}/available-students`)
          .set("Authorization", `Bearer ${trainerToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/batches/${teamBatchId}/available-students`)
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/batches/${teamBatchId}/available-students`)
          .set("Authorization", `Bearer ${outsiderToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get("/api/batches/bad-id/available-students")
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .get("/api/batches/999999/available-students")
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(404);

    const availRes = await request(app)
      .get(`/api/batches/${teamBatchId}/available-students`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(availRes.status).toBe(200);
    const items = availRes.body.data as Array<Record<string, unknown>>;
    expect(items.map((u) => u.id).sort((a, b) => Number(a) - Number(b))).toEqual(
      [s2Id, s3Id, s4Id].sort((a, b) => a - b),
    );
    expect(items.some((u) => u.id === s1Id || u.id === outsiderId)).toBe(false);
    for (const u of items) {
      expect(u).not.toHaveProperty("password_hash");
      expect(u).not.toHaveProperty("token_version");
      expect(u).not.toHaveProperty("failed_attempts");
    }

    // Search by name filters eligible same-batch students cleanly (and returns [] when none match)
    const searchMatch = await request(app)
      .get(`/api/batches/${teamBatchId}/available-students?q=Stu%203`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(searchMatch.status).toBe(200);
    expect(searchMatch.body.data.map((u: { id: number }) => u.id)).toEqual([s3Id]);

    const searchEmpty = await request(app)
      .get(`/api/batches/${teamBatchId}/available-students?search=NO_SUCH_STUDENT`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(searchEmpty.status).toBe(200);
    expect(searchEmpty.body.data).toEqual([]);

    // SOLO program applies project participation rule and returns no teammates
    const soloAvail = await request(app)
      .get(`/api/batches/${soloBatchId}/available-students`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(soloAvail.status).toBe(200);
    expect(soloAvail.body.data).toEqual([]);
  });

  it("enforces TEAM/SOLO/BOTH project rules, unique team_code, cross-batch & multi-team prevention, and member removal", async () => {
    // Unauth / non-student / non-enrolled / invalid team creation checks
    expect(
      (await request(app).post(`/api/batches/${teamBatchId}/teams`).send({ name: "No Auth" })).status,
    ).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/teams`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ name: "Trainer Team", member_ids: [s1Id] })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/teams`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ name: "Admin Team", member_ids: [s1Id] })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/teams`)
          .set("Authorization", `Bearer ${s1Token}`)
          .send({})
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/teams`)
          .set("Authorization", `Bearer ${outsiderToken}`)
          .send({ name: "Outsider Team", member_ids: [s1Id] })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/teams`)
          .set("Authorization", `Bearer ${s1Token}`)
          .send({ name: "   ", member_ids: [s2Id] })
      ).status,
    ).toBe(400);

    // Rejects duplicate student IDs in member_ids or creator included in member_ids
    const dupIdsInSelection = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Dup Selection", member_ids: [s2Id, s2Id] });
    expect(dupIdsInSelection.status).toBe(400);
    expect(dupIdsInSelection.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    const leaderInSelection = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Self Included", member_ids: [s1Id, s2Id] });
    expect(leaderInSelection.status).toBe(400);
    expect(leaderInSelection.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // TEAM mode: rejects solo (< 2 members) and oversized (> max_team_size = 3) teams
    const soloInTeamMode = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Solo Attempt", member_ids: [] });
    expect(soloInTeamMode.status).toBe(400);
    expect(soloInTeamMode.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    const overMaxRes = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Too Big", member_ids: [s2Id, s3Id, s4Id] }); // 4 > 3
    expect(overMaxRes.status).toBe(400);
    expect(overMaxRes.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Rejects student from another batch
    const crossBatchMember = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Cross Batch", member_ids: [outsiderId] });
    expect(crossBatchMember.status).toBe(400);
    expect(crossBatchMember.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Valid team creation (leader s1 + s2 + s3 = 3 <= 3): sets leader_id, generates unique team_code
    const team1Res = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Green Innovators", member_ids: [s2Id, s3Id] });
    expect(team1Res.status).toBe(201);
    const team1 = team1Res.body.data;
    expect(team1).toMatchObject({
      batch_id: teamBatchId,
      name: "Green Innovators",
      leader_id: s1Id,
      is_solo: false,
    });
    expect(team1.team_code).toMatch(/-T01$/);
    expect(team1.members.map((m: { id: number; is_leader: boolean }) => ({ id: m.id, is_leader: m.is_leader }))).toEqual(
      [
        { id: s1Id, is_leader: true },
        { id: s2Id, is_leader: false },
        { id: s3Id, is_leader: false },
      ],
    );

    // Available students for s4 now excludes s1, s2, s3 (team1 members) and s4 themselves -> []
    const availForS4 = await request(app)
      .get(`/api/batches/${teamBatchId}/available-students`)
      .set("Authorization", `Bearer ${s4Token}`);
    expect(availForS4.status).toBe(200);
    expect(availForS4.body.data).toEqual([]);

    // Student already on a team cannot create or be added to another team in the same batch
    const dupLeader = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s2Token}`)
      .send({ name: "Second Team", member_ids: [s4Id] });
    expect(dupLeader.status).toBe(409);
    expect(dupLeader.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    const dupTeammate = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s4Token}`)
      .send({ name: "Poach Attempt", member_ids: [s3Id] });
    expect(dupTeammate.status).toBe(409);
    expect(dupTeammate.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // SOLO-only program rejects team creation via POST /api/batches/:id/teams
    const badSolo = await request(app)
      .post(`/api/batches/${soloBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Not Solo", member_ids: [s2Id] });
    expect(badSolo.status).toBe(400);
    expect(badSolo.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    const rejectSoloModeTeam = await request(app)
      .post(`/api/batches/${soloBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Solo Star" });
    expect(rejectSoloModeTeam.status).toBe(400);
    expect(rejectSoloModeTeam.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // BOTH mode supports both solo and multi-member teams with distinct team_codes
    const bothSolo = await request(app)
      .post(`/api/batches/${bothBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Both Solo", is_solo: true });
    expect(bothSolo.status).toBe(201);
    expect(bothSolo.body.data.is_solo).toBe(true);

    // Student already registered for solo participation in BOTH mode cannot join another team
    const poachSoloRes = await request(app)
      .post(`/api/batches/${bothBatchId}/teams`)
      .set("Authorization", `Bearer ${s4Token}`)
      .send({ name: "Poach Solo", member_ids: [s1Id] });
    expect(poachSoloRes.status).toBe(409);
    expect(poachSoloRes.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");
    expect(poachSoloRes.body.message).toMatch(/solo participation/i);

    const bothTeam = await request(app)
      .post(`/api/batches/${bothBatchId}/teams`)
      .set("Authorization", `Bearer ${s2Token}`)
      .send({ name: "Both Duo", member_ids: [s3Id] });
    expect(bothTeam.status).toBe(201);
    expect(bothTeam.body.data.is_solo).toBe(false);
    expect(bothTeam.body.data.team_code).not.toBe(bothSolo.body.data.team_code);

    // Reusable validateTeamAdditionRules enforces solo guard, cross-batch, duplicate, multi-team, and max_team_size
    await expect(
      withTransaction((client) =>
        validateTeamAdditionRules(client, { teamId: bothSolo.body.data.id, studentIds: [s4Id] }),
      ),
    ).rejects.toMatchObject({ status: 400, errorCode: "TEAM_CONSTRAINT_VIOLATION" });

    await expect(
      withTransaction((client) =>
        validateTeamAdditionRules(client, { teamId: bothTeam.body.data.id, studentIds: [outsiderId] }),
      ),
    ).rejects.toMatchObject({ status: 400, errorCode: "TEAM_CONSTRAINT_VIOLATION" });

    await expect(
      withTransaction((client) =>
        validateTeamAdditionRules(client, { teamId: bothTeam.body.data.id, studentIds: [s3Id] }),
      ),
    ).rejects.toMatchObject({ status: 409, errorCode: "TEAM_CONSTRAINT_VIOLATION" });

    await expect(
      withTransaction((client) =>
        validateTeamAdditionRules(client, { teamId: bothTeam.body.data.id, studentIds: [s1Id] }),
      ),
    ).rejects.toMatchObject({ status: 409, errorCode: "TEAM_CONSTRAINT_VIOLATION" });

    await expect(
      withTransaction((client) =>
        validateTeamAdditionRules(client, { teamId: team1.id, studentIds: [s4Id] }),
      ),
    ).rejects.toMatchObject({ status: 400, errorCode: "TEAM_CONSTRAINT_VIOLATION" });

    // Create an extra student in bothBatchId to test concurrent add-member race against max_team_size = 3
    const extraPassHash = await hashPassword("Student@123");
    const extraUserRes = await db.query<{ id: number }>(
      `INSERT INTO users (full_name, email, phone, password_hash, role, year, branch, gender, is_first_login, email_status)
       VALUES ('Extra Both Stu', 'team.extra@edunet.org', '9891000099', $1, 'STUDENT', 3, 'Computer Science', 'FEMALE', FALSE, 'SENT')
       RETURNING id`,
      [extraPassHash],
    );
    const extraStuId = extraUserRes.rows[0].id;
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
      bothBatchId,
      extraStuId,
    ]);

    const addOneStudentTx = async (candidateId: number) => {
      try {
        await withTransaction(async (client) => {
          const plan = await validateTeamAdditionRules(client, {
            teamId: bothTeam.body.data.id,
            studentIds: [candidateId],
          });
          await client.query(
            `INSERT INTO project_team_members (team_id, batch_id, student_id) VALUES ($1, $2, $3)`,
            [plan.teamId, plan.batchId, candidateId],
          );
        });
        return "ok" as const;
      } catch (err) {
        return (err as { status?: number }).status ?? 500;
      }
    };

    const addRaceResults = await Promise.all([addOneStudentTx(s4Id), addOneStudentTx(extraStuId)]);
    expect(addRaceResults.map(String).sort()).toEqual(["400", "ok"]);

    // Whichever student was NOT added to bothTeam now races two concurrent POST /teams calls -> 1 succeeds (201), 1 fails (409)
    const remainingIsS4 = addRaceResults[0] === 400;
    const racerToken = remainingIsS4
      ? s4Token
      : (
          await request(app)
            .post("/api/auth/login")
            .send({ email: "team.extra@edunet.org", password: "Student@123" })
        ).body.data.token;
    const [concA, concB] = await Promise.all([
      request(app)
        .post(`/api/batches/${bothBatchId}/teams`)
        .set("Authorization", `Bearer ${racerToken}`)
        .send({ name: "Race A", member_ids: [] }),
      request(app)
        .post(`/api/batches/${bothBatchId}/teams`)
        .set("Authorization", `Bearer ${racerToken}`)
        .send({ name: "Race B", member_ids: [] }),
    ]);
    expect([concA.status, concB.status].sort((a, b) => a - b)).toEqual([201, 409]);

    // DELETE /api/teams/:id/members/:studentId authorization & leader guard
    expect((await request(app).delete(`/api/teams/${team1.id}/members/${s3Id}`)).status).toBe(401);
    expect(
      (
        await request(app)
          .delete(`/api/teams/${team1.id}/members/${s3Id}`)
          .set("Authorization", `Bearer ${trainerToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/teams/${team1.id}/members/${s3Id}`)
          .set("Authorization", `Bearer ${s2Token}`)
      ).status,
    ).toBe(403);
    // Non-leader member cannot remove even themselves through this endpoint
    expect(
      (
        await request(app)
          .delete(`/api/teams/${team1.id}/members/${s2Id}`)
          .set("Authorization", `Bearer ${s2Token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .delete(`/api/teams/${team1.id}/members/${s1Id}`)
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(400);

    // Leader removes s3 -> team stays intact with leader + remaining members, and s3 becomes available again
    const delMemberRes = await request(app)
      .delete(`/api/teams/${team1.id}/members/${s3Id}`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(delMemberRes.status).toBe(200);
    expect(delMemberRes.body.data.id).toBe(team1.id);
    expect(delMemberRes.body.data.leader_id).toBe(s1Id);
    expect(
      delMemberRes.body.data.members.map((m: { id: number; is_leader: boolean }) => ({
        id: m.id,
        is_leader: m.is_leader,
      })),
    ).toEqual([
      { id: s1Id, is_leader: true },
      { id: s2Id, is_leader: false },
    ]);

    const availAfterRemove = await request(app)
      .get(`/api/batches/${teamBatchId}/available-students`)
      .set("Authorization", `Bearer ${s4Token}`);
    expect(availAfterRemove.body.data.map((u: { id: number }) => u.id)).toEqual([s3Id]);

    const team2Res = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s4Token}`)
      .send({ name: "Solar Crew", member_ids: [s3Id] });
    expect(team2Res.status).toBe(201);
    expect(team2Res.body.data.team_code).toMatch(/-T02$/);
    expect(team2Res.body.data.team_code).not.toBe(team1.team_code);

    // Removing member after project submission is blocked
    await db.query(`INSERT INTO project_submissions (team_id, github_url) VALUES ($1, 'https://github.com/org/repo')`, [
      team1.id,
    ]);
    const blockedAfterSubmit = await request(app)
      .delete(`/api/teams/${team1.id}/members/${s2Id}`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(blockedAfterSubmit.status).toBe(409);
    expect(blockedAfterSubmit.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Removing non-existent member -> 404; invalid/missing team -> 400 / 404
    expect(
      (
        await request(app)
          .delete(`/api/teams/${team2Res.body.data.id}/members/999999`)
          .set("Authorization", `Bearer ${s4Token}`)
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .delete(`/api/teams/bad/members/${s2Id}`)
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .delete(`/api/teams/999999/members/${s2Id}`)
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(404);

    // Closed batch rejects creating teams and removing members
    await request(app).post(`/api/batches/${bothBatchId}/close`).set("Authorization", `Bearer ${adminToken}`);
    expect(
      (
        await request(app)
          .post(`/api/batches/${bothBatchId}/teams`)
          .set("Authorization", `Bearer ${s4Token}`)
          .send({ name: "Closed Team" })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .delete(`/api/teams/${bothTeam.body.data.id}/members/${s3Id}`)
          .set("Authorization", `Bearer ${s2Token}`)
      ).status,
    ).toBe(409);

    // Concurrent distinct teams in otherBatchId receive distinct sequential team_codes, collide recovery works, and failed creates leave no partial rows
    for (const sid of [s1Id, s2Id, s3Id, s4Id, extraStuId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [
        otherBatchId,
        sid,
      ]);
    }
    const otherBatchCode = (
      await db.query<{ batch_code: string }>(`SELECT batch_code FROM batches WHERE id = $1`, [otherBatchId])
    ).rows[0].batch_code;

    const [otherT1, otherT2] = await Promise.all([
      request(app)
        .post(`/api/batches/${otherBatchId}/teams`)
        .set("Authorization", `Bearer ${outsiderToken}`)
        .send({ name: "Other Alpha", member_ids: [s1Id] }),
      request(app)
        .post(`/api/batches/${otherBatchId}/teams`)
        .set("Authorization", `Bearer ${s2Token}`)
        .send({ name: "Other Beta", member_ids: [s3Id] }),
    ]);
    expect(otherT1.status).toBe(201);
    expect(otherT2.status).toBe(201);
    expect(otherT1.body.data.team_code).not.toBe(otherT2.body.data.team_code);
    expect([otherT1.body.data.team_code, otherT2.body.data.team_code].sort()).toEqual([
      `${otherBatchCode}-T01`,
      `${otherBatchCode}-T02`,
    ]);

    // Collision recovery: colliding initial team_code falls back to next available unique code via savepoint
    const recoveredTeam = await withTransaction((client) =>
      persistTeamWithMembers(client, {
        batchId: otherBatchId,
        batchCode: otherBatchCode,
        name: "Collision Recovered",
        leaderId: s4Id,
        allMemberIds: [s4Id, extraStuId],
        isSolo: false,
        initialCodeOverride: team1.team_code,
      }),
    );
    expect(recoveredTeam.team_code).toBe(`${otherBatchCode}-T03`);
    const retrievedTeam = await projectTeamService.getTeamById(recoveredTeam.id);
    expect(retrievedTeam.team_code).toBe(`${otherBatchCode}-T03`);
    expect(retrievedTeam.members.map((m) => m.id)).toEqual([s4Id, extraStuId]);

    // Failed transaction leaves zero partial project_teams or project_team_members rows
    await expect(
      withTransaction((client) =>
        persistTeamWithMembers(client, {
          batchId: otherBatchId,
          batchCode: otherBatchCode,
          name: "Should Rollback",
          leaderId: s4Id,
          allMemberIds: [s4Id, extraStuId],
          isSolo: false,
        }),
      ),
    ).rejects.toMatchObject({ status: 409, errorCode: "TEAM_CONSTRAINT_VIOLATION" });

    const partialTeamsCheck = await db.query<{ name: string }>(
      `SELECT name FROM project_teams WHERE batch_id = $1 AND name = 'Should Rollback'`,
      [otherBatchId],
    );
    expect(partialTeamsCheck.rows).toHaveLength(0);
  });

  it("supports POST /api/batches/:id/solo separately from teams, enforces program mode & mutual exclusion, and serializes races", async () => {
    // Auth, role, param, and enrollment gates
    expect((await request(app).post(`/api/batches/${soloBatchId}/solo`)).status).toBe(401);
    expect(
      (await request(app).post(`/api/batches/${soloBatchId}/solo`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).post(`/api/batches/${soloBatchId}/solo`).set("Authorization", `Bearer ${adminToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).post(`/api/batches/bad/solo`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(400);
    expect(
      (await request(app).post(`/api/batches/999999/solo`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(404);
    expect(
      (await request(app).post(`/api/batches/${soloBatchId}/solo`).set("Authorization", `Bearer ${outsiderToken}`))
        .status,
    ).toBe(403);

    // Rejects TEAM-only programs
    const teamOnlySoloRes = await request(app)
      .post(`/api/batches/${teamBatchId}/solo`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(teamOnlySoloRes.status).toBe(400);
    expect(teamOnlySoloRes.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Allows Solo registration in SOLO program without creating a project_teams record
    const soloRes = await request(app)
      .post(`/api/batches/${soloBatchId}/solo`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(soloRes.status).toBe(201);
    expect(soloRes.body.data).toMatchObject({
      batch_id: soloBatchId,
      student_id: s1Id,
      participation_mode: "SOLO",
      is_solo: true,
    });
    expect(typeof soloRes.body.data.id).toBe("number");
    expect(typeof soloRes.body.data.created_at).toBe("string");

    const teamsInSoloBatch = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM project_teams WHERE batch_id = $1`,
      [soloBatchId],
    );
    expect(teamsInSoloBatch.rows[0].count).toBe(0);

    // Prevents duplicate Solo registration for the same student & batch
    const dupSoloRes = await request(app)
      .post(`/api/batches/${soloBatchId}/solo`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(dupSoloRes.status).toBe(409);
    expect(dupSoloRes.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Concurrent duplicate Solo registrations serialize: one 201 and one 409
    const [soloRaceA, soloRaceB] = await Promise.all([
      request(app).post(`/api/batches/${soloBatchId}/solo`).set("Authorization", `Bearer ${s2Token}`),
      request(app).post(`/api/batches/${soloBatchId}/solo`).set("Authorization", `Bearer ${s2Token}`),
    ]);
    expect([soloRaceA.status, soloRaceB.status].sort((a, b) => a - b)).toEqual([201, 409]);

    // Isolated BOTH program batch: mutual exclusion between Solo registration and Team creation
    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Solo vs Team Isolation Program",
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
    const isoBatchRes = await request(app)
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
    expect(isoBatchRes.status).toBe(201);
    const isoBatchId = isoBatchRes.body.data.id as number;

    const extraStuId = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'team.extra@edunet.org' LIMIT 1`)
    ).rows[0].id;
    for (const sid of [s1Id, s2Id, s3Id, s4Id, extraStuId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [isoBatchId, sid]);
    }

    // Team member s2 cannot register as Solo in the same batch
    const isoTeamRes = await request(app)
      .post(`/api/batches/${isoBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Iso Team", member_ids: [s2Id] });
    expect(isoTeamRes.status).toBe(201);

    const memberTriesSolo = await request(app)
      .post(`/api/batches/${isoBatchId}/solo`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(memberTriesSolo.status).toBe(409);
    expect(memberTriesSolo.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Student s3 registers as Solo -> excluded from available-students, cannot create or join a team
    const s3SoloRes = await request(app)
      .post(`/api/batches/${isoBatchId}/solo`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(s3SoloRes.status).toBe(201);

    const availIso = await request(app)
      .get(`/api/batches/${isoBatchId}/available-students`)
      .set("Authorization", `Bearer ${s4Token}`);
    expect(availIso.status).toBe(200);
    expect(availIso.body.data.map((u: { id: number }) => u.id)).toEqual([extraStuId]);

    expect(
      (
        await request(app)
          .post(`/api/batches/${isoBatchId}/teams`)
          .set("Authorization", `Bearer ${s4Token}`)
          .send({ name: "Poach Solo Registration", member_ids: [s3Id] })
      ).status,
    ).toBe(409);
    expect(
      (
        await request(app)
          .post(`/api/batches/${isoBatchId}/teams`)
          .set("Authorization", `Bearer ${s3Token}`)
          .send({ name: "Solo Switches To Team", member_ids: [extraStuId] })
      ).status,
    ).toBe(409);

    // Concurrent Solo registration vs Team creation for the same student (s4) -> strictly mutually exclusive
    const [mixSolo, mixTeam] = await Promise.all([
      request(app).post(`/api/batches/${isoBatchId}/solo`).set("Authorization", `Bearer ${s4Token}`),
      request(app)
        .post(`/api/batches/${isoBatchId}/teams`)
        .set("Authorization", `Bearer ${s4Token}`)
        .send({ name: "Concurrent Team", member_ids: [extraStuId] }),
    ]);
    expect([mixSolo.status, mixTeam.status].sort((a, b) => a - b)).toEqual([201, 409]);

    // GET /api/batches/:id/my-team coverage (TEAM leader, TEAM member, SOLO, null, and access control)
    expect((await request(app).get(`/api/batches/${isoBatchId}/my-team`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/batches/${isoBatchId}/my-team`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/batches/${isoBatchId}/my-team`).set("Authorization", `Bearer ${adminToken}`))
        .status,
    ).toBe(403);

    // Verify concurrent Solo vs Team race left s4 in strictly ONE participation table in isoBatchId
    const s4IsoSoloCount = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM project_solo_registrations WHERE batch_id = $1 AND student_id = $2`,
      [isoBatchId, s4Id],
    );
    const s4IsoTeamCount = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM project_team_members WHERE batch_id = $1 AND student_id = $2`,
      [isoBatchId, s4Id],
    );
    expect(s4IsoSoloCount.rows[0].count + s4IsoTeamCount.rows[0].count).toBe(1);
    expect(
      (await request(app).get(`/api/batches/bad/my-team`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get(`/api/batches/999999/my-team`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/batches/${isoBatchId}/my-team`).set("Authorization", `Bearer ${outsiderToken}`))
        .status,
    ).toBe(403);

    // No participation yet -> 200 with participation: null (e.g. s3 in soloBatchId)
    const noPartRes = await request(app)
      .get(`/api/batches/${soloBatchId}/my-team`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(noPartRes.status).toBe(200);
    expect(noPartRes.body.data).toMatchObject({
      batch_id: soloBatchId,
      mode: null,
      team: null,
      participation_mode: null,
      participation: null,
    });

    // Team Leader in isoBatchId (s1) gets TEAM details + TEAM_LEADER role
    const leaderViewRes = await request(app)
      .get(`/api/batches/${isoBatchId}/my-team`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(leaderViewRes.status).toBe(200);
    expect(leaderViewRes.body.data.participation_mode).toBe("TEAM");
    expect(leaderViewRes.body.data.participation).toMatchObject({
      id: isoTeamRes.body.data.id,
      team_id: isoTeamRes.body.data.id,
      batch_id: isoBatchId,
      team_code: isoTeamRes.body.data.team_code,
      participation_mode: "TEAM",
      student_role: "TEAM_LEADER",
    });
    expect(leaderViewRes.body.data.participation.members.map((m: { id: number; name: string }) => ({ id: m.id, name: m.name }))).toHaveLength(2);

    // Team Member in isoBatchId (s2) gets TEAM details + MEMBER role
    const memberViewRes = await request(app)
      .get(`/api/batches/${isoBatchId}/my-team`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(memberViewRes.status).toBe(200);
    expect(memberViewRes.body.data.participation_mode).toBe("TEAM");
    expect(memberViewRes.body.data.participation.student_role).toBe("MEMBER");
    expect(memberViewRes.body.data.participation.team_code).toBe(isoTeamRes.body.data.team_code);

    // Solo participant (s3 in isoBatchId, and s1 in soloBatchId) gets SOLO details with NO team details
    const soloViewRes = await request(app)
      .get(`/api/batches/${isoBatchId}/my-team`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(soloViewRes.status).toBe(200);
    expect(soloViewRes.body.data.participation_mode).toBe("SOLO");
    expect(soloViewRes.body.data.participation).toMatchObject({
      batch_id: isoBatchId,
      student_id: s3Id,
      participation_mode: "SOLO",
      is_solo: true,
    });
    expect(soloViewRes.body.data.participation.team_code).toBeUndefined();
    expect(soloViewRes.body.data.participation.team_id).toBeUndefined();
    expect(soloViewRes.body.data.participation.members).toBeUndefined();

    // Batch isolation: s1 is TEAM_LEADER in isoBatchId, and SOLO in soloBatchId
    const s1InSoloBatch = await request(app)
      .get(`/api/batches/${soloBatchId}/my-team`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(s1InSoloBatch.status).toBe(200);
    expect(s1InSoloBatch.body.data.participation_mode).toBe("SOLO");
    expect(s1InSoloBatch.body.data.participation.batch_id).toBe(soloBatchId);

    // After s2 is removed from isoTeamRes by leader s1, s2's my-team becomes participation: null
    const rmRes = await request(app)
      .delete(`/api/teams/${isoTeamRes.body.data.id}/members/${s2Id}`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(rmRes.status).toBe(200);

    const removedMemberView = await request(app)
      .get(`/api/batches/${isoBatchId}/my-team`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(removedMemberView.status).toBe(200);
    expect(removedMemberView.body.data).toMatchObject({
      batch_id: isoBatchId,
      mode: null,
      team: null,
      participation_mode: null,
      participation: null,
    });

    // Team and leader remain consistent in GET /my-team after member removal; invalid studentId -> 400; non-student DELETE -> 403
    const leaderAfterRemove = await request(app)
      .get(`/api/batches/${isoBatchId}/my-team`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(leaderAfterRemove.status).toBe(200);
    expect(leaderAfterRemove.body.data.participation.members.map((m: { id: number }) => m.id)).toEqual([s1Id]);

    expect(
      (
        await request(app)
          .delete(`/api/teams/${isoTeamRes.body.data.id}/members/bad-student`)
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .delete(`/api/teams/${isoTeamRes.body.data.id}/members/${s1Id}`)
          .set("Authorization", `Bearer ${adminToken}`)
      ).status,
    ).toBe(403);

    // Frontend-aligned allow_solo config on BOTH batch: turning allow_solo false updates my-team flags & rejects new Solo registrations
    const cfgOff = await request(app)
      .patch(`/api/batches/${isoBatchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Both Mode Project",
        project_brief: "Submit via team or solo if enabled",
        project_deadline: "2027-05-01T12:00:00.000Z",
        allow_solo: false,
      });
    expect(cfgOff.status).toBe(200);
    expect(cfgOff.body.data.allow_solo).toBe(false);

    const myTeamOff = await request(app)
      .get(`/api/batches/${isoBatchId}/my-team`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(myTeamOff.status).toBe(200);
    expect(myTeamOff.body.data).toMatchObject({
      project_mode: "BOTH",
      allow_solo: false,
      solo_allowed: false,
      team_allowed: true,
    });

    const soloBlockedRes = await request(app)
      .post(`/api/batches/${isoBatchId}/solo`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(soloBlockedRes.status).toBe(403);
    expect(soloBlockedRes.body.error_code).toBe("SOLO_NOT_ALLOWED");

    // Non-BOTH batch rejects allow_solo with 422 SOLO_SETTING_LOCKED
    const lockedSoloCfg = await request(app)
      .patch(`/api/batches/${teamBatchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Team Mode Project",
        project_brief: "Team only",
        project_deadline: "2027-05-01T12:00:00.000Z",
        allow_solo: true,
      });
    expect(lockedSoloCfg.status).toBe(422);
    expect(lockedSoloCfg.body.error_code).toBe("SOLO_SETTING_LOCKED");
  });
});
