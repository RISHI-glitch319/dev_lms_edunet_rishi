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
import {
  MAX_PROJECT_FILE_BYTES,
  validateSubmissionInput,
} from "../src/services/projectSubmissionService.js";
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

describe("Capstone Project Submission APIs (Team & Solo)", () => {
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

  let s1Id = 0;
  let s1Token = "";
  let s2Id = 0;
  let s2Token = "";
  let s3Id = 0;
  let s3Token = "";
  let outsiderToken = "";

  let teamBatchId = 0;
  let soloBatchId = 0;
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
    tempProjectsDir = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-proj-sub-"));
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

    // Create another trainer to test cross-batch trainer access denial
    const t2Res = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Other Trainer",
        email: "other.trainer.sub@edunet.org",
        phone: "9892000099",
        role: "TRAINER",
      });
    expect(t2Res.status).toBe(201);
    await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
      await hashPassword("Trainer@1234"),
      t2Res.body.data.id,
    ]);
    otherTrainerToken = (await login("TRAINER", "other.trainer.sub@edunet.org", "Trainer@1234")).token;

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

    const st1 = await createStudent("Sub Stu 1", "sub.stu1@edunet.org", "9892000001");
    const st2 = await createStudent("Sub Stu 2", "sub.stu2@edunet.org", "9892000002");
    const st3 = await createStudent("Sub Stu 3", "sub.stu3@edunet.org", "9892000003");
    const out = await createStudent("Sub Outsider", "sub.out@edunet.org", "9892000004");

    s1Id = st1.id;
    s1Token = st1.token;
    s2Id = st2.id;
    s2Token = st2.token;
    s3Id = st3.id;
    s3Token = st3.token;
    outsiderToken = out.token;

    const setupBatch = async (name: string, projectMode: "TEAM" | "SOLO") => {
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
          ...(projectMode === "TEAM" ? { max_team_size: 3 } : {}),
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
      const bId = bRes.body.data.id as number;

      const cfgRes = await request(app)
        .patch(`/api/batches/${bId}/project-config`)
        .set("Authorization", `Bearer ${trainerToken}`)
        .send({
          project_title: `${name} Capstone`,
          project_brief: "Build and submit a working capstone solution.",
          project_deadline: "2027-06-25T23:59:00.000Z",
        });
      expect(cfgRes.status).toBe(200);
      return bId;
    };

    teamBatchId = await setupBatch("Submission Team Batch", "TEAM");
    soloBatchId = await setupBatch("Submission Solo Batch", "SOLO");

    for (const sid of [s1Id, s2Id, s3Id]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [teamBatchId, sid]);
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [soloBatchId, sid]);
    }

    // s1 (leader) + s2 (member) form a team in teamBatchId; s3 has NO team yet in teamBatchId
    const tRes = await request(app)
      .post(`/api/batches/${teamBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Capstone Builders", member_ids: [s2Id] });
    expect(tRes.status).toBe(201);
    teamId = tRes.body.data.id;

    // s1 registers Solo in soloBatchId; s2 has NO solo registration yet in soloBatchId
    const soloRes = await request(app)
      .post(`/api/batches/${soloBatchId}/solo`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(soloRes.status).toBe(201);
    soloRegId = soloRes.body.data.id;
  });

  afterAll(async () => {
    env.PROJECTS_DIR = originalProjectsDir;
    fs.rmSync(tempProjectsDir, { recursive: true, force: true });
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("enforces file format/size, GitHub URL validation, RBAC/leader/solo authorization, retrieval, download, and cleanup", async () => {
    // 1. Auth, role, enrollment, and unparticipated guards
    expect((await request(app).post(`/api/batches/${teamBatchId}/project-submissions`)).status).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/project-submissions`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ github_url: "https://github.com/edunet/capstone" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/batches/${teamBatchId}/project-submissions`)
          .set("Authorization", `Bearer ${outsiderToken}`)
          .send({ github_url: "https://github.com/edunet/capstone" })
      ).status,
    ).toBe(403);

    // Enrolled student without team or solo registration cannot submit
    const noPartSubmit = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s3Token}`)
      .send({ github_url: "https://github.com/edunet/capstone" });
    expect(noPartSubmit.status).toBe(400);
    expect(noPartSubmit.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Non-leader team member (s2) cannot submit on behalf of the team
    const memberSubmit = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s2Token}`)
      .send({ github_url: "https://github.com/edunet/capstone" });
    expect(memberSubmit.status).toBe(403);
    expect(memberSubmit.body.error_code).toBe("FORBIDDEN");

    // Empty / whitespace-only submission rejected
    const emptySubmit = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "   " });
    expect(emptySubmit.status).toBe(400);

    // Invalid GitHub URLs rejected (including deep issue paths & embedded credentials)
    for (const badUrl of [
      "not-a-url",
      "http://github.com/edunet/repo",
      "https://gitlab.com/edunet/repo",
      "https://github.com/only-owner",
      "https://github.com/edunet/repo/issues/1",
      "https://user:pass@github.com/edunet/repo",
    ]) {
      const badUrlRes = await request(app)
        .post(`/api/batches/${teamBatchId}/project-submissions`)
        .set("Authorization", `Bearer ${s1Token}`)
        .send({ github_url: badUrl });
      expect(badUrlRes.status).toBe(400);
      expect(badUrlRes.body.error_code).toBe("VALIDATION_ERROR");
    }

    // Unsupported extensions (.exe, .txt, .docx, .html) rejected without leaking files on disk
    for (const badName of ["malware.exe", "readme.txt", "doc.docx", "index.html"]) {
      const badExtRes = await request(app)
        .post(`/api/batches/${teamBatchId}/project-submissions`)
        .set("Authorization", `Bearer ${s1Token}`)
        .attach("file", Buffer.from("hello"), badName);
      expect(badExtRes.status).toBe(400);
      expect(badExtRes.body.error_code).toBe("INVALID_FILE_TYPE");
    }

    // Direct validator enforces 20 MB limit and valid .git suffix URLs
    expect(
      validateSubmissionInput({ files: [], githubUrl: "https://github.com/edunet-org/capstone.git" }).normalizedUrl,
    ).toBe("https://github.com/edunet-org/capstone.git");
    expect(() =>
      validateSubmissionInput({
        files: [
          {
            originalname: "oversize.zip",
            filename: "oversize.zip",
            mimetype: "application/zip",
            size: MAX_PROJECT_FILE_BYTES + 1,
            path: path.join(tempProjectsDir, "nonexistent.zip"),
          } as Express.Multer.File,
        ],
      }),
    ).toThrow(/maximum allowed size/i);

    // Fake PDF without %PDF- magic bytes rejected & cleaned from disk
    const fakePdfRes = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .attach("file", Buffer.from("not really a pdf"), "fake.pdf");
    expect(fakePdfRes.status).toBe(400);
    expect(fakePdfRes.body.error_code).toBe("INVALID_FILE_TYPE");
    expect(fs.readdirSync(tempProjectsDir)).toHaveLength(0);

    // Empty (0-byte) allowed file rejected & cleaned from disk
    const zeroFileRes = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .attach("file", Buffer.alloc(0), "empty.py");
    expect(zeroFileRes.status).toBe(400);
    expect(fs.readdirSync(tempProjectsDir)).toHaveLength(0);

    // Oversize file (> 20 MB) rejected with 413 FILE_TOO_LARGE
    const over20Mb = Buffer.alloc(20 * 1024 * 1024 + 128, 0x61);
    const bigRes = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .attach("file", over20Mb, "huge.py");
    expect(bigRes.status).toBe(413);
    expect(bigRes.body.error_code).toBe("FILE_TOO_LARGE");

    // Valid Team Leader submission with all 5 supported formats + GitHub URL
    const validSubRes = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .field("github_url", "https://github.com/edunet-org/capstone-app")
      .field("notes", "Initial release")
      .attach("files", Buffer.from("%PDF-1.4\n%test\n"), "report.pdf")
      .attach("files", Buffer.from("ppt-binary"), "slides.ppt")
      .attach("files", Buffer.from('{"cells":[]}'), "notebook.ipynb")
      .attach("files", Buffer.from("print('ok')\n"), "main.py")
      .attach("files", Buffer.from("PK\x03\x04zip"), "bundle.zip");
    expect(validSubRes.status).toBe(201);
    const sub = validSubRes.body.data;
    expect(sub).toMatchObject({
      batch_id: teamBatchId,
      participation_mode: "TEAM",
      team_id: teamId,
      solo_registration_id: null,
      submitted_by: s1Id,
      github_url: "https://github.com/edunet-org/capstone-app",
      notes: "Initial release",
      status: "SUBMITTED",
    });
    expect(sub.files).toHaveLength(5);
    expect(sub.files.map((f: { ext: string }) => f.ext)).toEqual([".pdf", ".ppt", ".ipynb", ".py", ".zip"]);

    // Both Team Leader and Team Member can retrieve submission via GET /my-project & GET /project-submissions/:id
    const s2MyRes = await request(app)
      .get(`/api/batches/${teamBatchId}/my-project`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(s2MyRes.status).toBe(200);
    expect(s2MyRes.body.data.participation_mode).toBe("TEAM");
    expect(s2MyRes.body.data.submission.id).toBe(sub.id);

    // Other student (s3) and unassigned trainer cannot view/download; assigned trainer and super admin can
    expect(
      (
        await request(app)
          .get(`/api/project-submissions/${sub.id}`)
          .set("Authorization", `Bearer ${s3Token}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/project-submissions/${sub.id}`)
          .set("Authorization", `Bearer ${otherTrainerToken}`)
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .get(`/api/project-submissions/${sub.id}`)
          .set("Authorization", `Bearer ${trainerToken}`)
      ).status,
    ).toBe(200);

    const downloadRes = await request(app)
      .get(sub.files[3].download_url)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(downloadRes.status).toBe(200);
    const downloadedText = Buffer.isBuffer(downloadRes.body)
      ? downloadRes.body.toString("utf8")
      : downloadRes.text;
    expect(downloadedText).toBe("print('ok')\n");

    // Solo participant (s1 in soloBatchId) submits using GitHub URL only -> stored with solo_registration_id, team_id null
    const soloSubRes = await request(app)
      .post(`/api/batches/${soloBatchId}/projects/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "https://github.com/edunet-org/solo-capstone" });
    expect(soloSubRes.status).toBe(201);
    expect(soloSubRes.body.data).toMatchObject({
      batch_id: soloBatchId,
      participation_mode: "SOLO",
      team_id: null,
      solo_registration_id: soloRegId,
      github_url: "https://github.com/edunet-org/solo-capstone",
      files: [],
      status: "SUBMITTED",
    });

    // Solo student with no submission gets null cleanly
    const s2SoloMy = await request(app)
      .get(`/api/batches/${soloBatchId}/project-submissions/me`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(s2SoloMy.status).toBe(200);
    expect(s2SoloMy.body.data).toMatchObject({
      batch_id: soloBatchId,
      participation_mode: null,
      mode: null,
      submission: null,
    });
  });

  it("enforces NEEDS_CHANGES resubmission, blocks APPROVED & past-deadline/closed-batch submissions, and handles concurrent races", async () => {
    // Retrieve current team submission
    const currentRes = await request(app)
      .get(`/api/batches/${teamBatchId}/my-project`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(currentRes.status).toBe(200);
    const teamSubId = currentRes.body.data.submission.id as number;
    const oldStoredNames = (currentRes.body.data.submission.files as Array<{ stored_name: string }>).map(
      (f) => f.stored_name,
    );

    // Resubmitting while SUBMITTED (before trainer requests changes) is rejected with 409 RESUBMIT_NOT_ALLOWED
    const prematurelyResub = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "https://github.com/edunet-org/premature" });
    expect(prematurelyResub.status).toBe(409);
    expect(prematurelyResub.body.error_code).toBe("RESUBMIT_NOT_ALLOWED");

    // Mark submission NEEDS_CHANGES -> leader can resubmit before deadline; creates a distinct v2 row preserving v1 & files
    await db.query(
      `UPDATE project_submissions SET status = 'NEEDS_CHANGES', feedback = 'Add tests' WHERE id = $1`,
      [teamSubId],
    );

    const resubRes = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .field("github_url", "https://github.com/edunet-org/capstone-v2")
      .attach("file", Buffer.from("print('v2')\n"), "v2.py");
    expect(resubRes.status).toBe(201);
    const v2SubId = resubRes.body.data.id as number;
    expect(v2SubId).not.toBe(teamSubId);
    expect(resubRes.body.data).toMatchObject({
      id: v2SubId,
      version: 2,
      status: "SUBMITTED",
      feedback: null,
      github_url: "https://github.com/edunet-org/capstone-v2",
    });
    expect(resubRes.body.data.files).toHaveLength(1);
    expect(resubRes.body.data.history).toHaveLength(1);
    expect(resubRes.body.data.history[0]).toMatchObject({
      id: teamSubId,
      version: 1,
      status: "NEEDS_CHANGES",
      feedback: "Add tests",
    });
    // Previous version row and uploaded files remain intact and accessible
    for (const oldName of oldStoredNames) {
      expect(fs.existsSync(path.join(tempProjectsDir, oldName))).toBe(true);
    }

    // Concurrent resubmissions when v2 is NEEDS_CHANGES serialize: strictly 1 succeeds (v3, 201) and 1 fails (409 RESUBMIT_NOT_ALLOWED)
    await db.query(`UPDATE project_submissions SET status = 'NEEDS_CHANGES', feedback = 'One more tweak' WHERE id = $1`, [
      v2SubId,
    ]);
    const [raceA, raceB] = await Promise.all([
      request(app)
        .post(`/api/batches/${teamBatchId}/project-submissions`)
        .set("Authorization", `Bearer ${s1Token}`)
        .send({ github_url: "https://github.com/edunet-org/race-a" }),
      request(app)
        .post(`/api/batches/${teamBatchId}/project-submissions`)
        .set("Authorization", `Bearer ${s1Token}`)
        .send({ github_url: "https://github.com/edunet-org/race-b" }),
    ]);
    expect([raceA.status, raceB.status].sort((a, b) => a - b)).toEqual([201, 409]);
    const v3Sub = (raceA.status === 201 ? raceA : raceB).body.data;
    expect(v3Sub.version).toBe(3);

    const countRows = await db.query<{ count: number; latest_count: number }>(
      `SELECT COUNT(*)::int AS count,
              COUNT(*) FILTER (WHERE is_latest = TRUE)::int AS latest_count
       FROM project_submissions WHERE team_id = $1`,
      [teamId],
    );
    expect(countRows.rows[0]).toEqual({ count: 3, latest_count: 1 });

    // Mark latest version APPROVED -> resubmission is blocked with 409 PROJECT_ALREADY_APPROVED
    await db.query(`UPDATE project_submissions SET status = 'APPROVED', score = 95 WHERE id = $1`, [v3Sub.id]);
    const approvedBlocked = await request(app)
      .post(`/api/batches/${teamBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "https://github.com/edunet-org/blocked-after-approve" });
    expect(approvedBlocked.status).toBe(409);
    expect(approvedBlocked.body.error_code).toBe("PROJECT_ALREADY_APPROVED");

    // Past deadline blocks both initial submissions (s2 registers Solo in soloBatchId first) and NEEDS_CHANGES resubmissions
    const s2Solo = await request(app)
      .post(`/api/batches/${soloBatchId}/solo`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(s2Solo.status).toBe(201);

    await db.query(
      `UPDATE batches SET project_deadline = NOW() - INTERVAL '1 hour' WHERE id = $1`,
      [soloBatchId],
    );
    await db.query(
      `UPDATE project_submissions SET status = 'NEEDS_CHANGES' WHERE solo_registration_id = $1`,
      [soloRegId],
    );

    const lateInitial = await request(app)
      .post(`/api/batches/${soloBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s2Token}`)
      .send({ github_url: "https://github.com/edunet-org/late-initial" });
    expect(lateInitial.status).toBe(409);
    expect(lateInitial.body.error_code).toBe("PROJECT_DEADLINE_PASSED");

    const lateResubmit = await request(app)
      .post(`/api/batches/${soloBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "https://github.com/edunet-org/late-resub" });
    expect(lateResubmit.status).toBe(409);
    expect(lateResubmit.body.error_code).toBe("PROJECT_DEADLINE_PASSED");

    // Closed batch blocks submission (409 BATCH_CLOSED)
    await db.query(`UPDATE batches SET status = 'CLOSED', project_deadline = NOW() + INTERVAL '5 days' WHERE id = $1`, [
      soloBatchId,
    ]);
    const closedSubmit = await request(app)
      .post(`/api/batches/${soloBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${s2Token}`)
      .send({ github_url: "https://github.com/edunet-org/closed-batch" });
    expect(closedSubmit.status).toBe(409);
    expect(closedSubmit.body.error_code).toBe("BATCH_CLOSED");
  });

  it("supports POST /api/teams/:id/submit for Team Leaders and POST /api/batches/:id/project/submit for Solo participants", async () => {
    const pRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Dedicated Submission Endpoints Program",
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
    const epBatchId = bRes.body.data.id as number;
    expect(
      (
        await request(app)
          .patch(`/api/batches/${epBatchId}/project-config`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({
            project_title: "Endpoints Capstone",
            project_brief: "Submit via dedicated team & solo endpoints.",
            project_deadline: "2027-06-25T23:59:00.000Z",
          })
      ).status,
    ).toBe(200);

    for (const sid of [s1Id, s2Id, s3Id]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [epBatchId, sid]);
    }

    const epTeamRes = await request(app)
      .post(`/api/batches/${epBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Endpoint Team", member_ids: [s2Id] });
    expect(epTeamRes.status).toBe(201);
    const epTeamId = epTeamRes.body.data.id as number;

    const epSoloRes = await request(app)
      .post(`/api/batches/${epBatchId}/solo`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(epSoloRes.status).toBe(201);
    const epSoloId = epSoloRes.body.data.id as number;

    // POST /api/teams/:id/submit auth, param, role, and Team Leader guards
    expect((await request(app).post(`/api/teams/${epTeamId}/submit`)).status).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/teams/${epTeamId}/submit`)
          .set("Authorization", `Bearer ${trainerToken}`)
          .send({ github_url: "https://github.com/edunet/ep-team" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/teams/bad/submit`)
          .set("Authorization", `Bearer ${s1Token}`)
          .send({ github_url: "https://github.com/edunet/ep-team" })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/teams/999999/submit`)
          .set("Authorization", `Bearer ${s1Token}`)
          .send({ github_url: "https://github.com/edunet/ep-team" })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/teams/${epTeamId}/submit`)
          .set("Authorization", `Bearer ${s2Token}`)
          .send({ github_url: "https://github.com/edunet/ep-team" })
      ).status,
    ).toBe(403);
    expect(
      (
        await request(app)
          .post(`/api/teams/${epTeamId}/submit`)
          .set("Authorization", `Bearer ${s3Token}`)
          .send({ github_url: "https://github.com/edunet/ep-team" })
      ).status,
    ).toBe(403);

    // Valid Team Leader submission via POST /api/teams/:id/submit with uploaded file
    const teamSubmitRes = await request(app)
      .post(`/api/teams/${epTeamId}/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .field("github_url", "https://github.com/edunet-org/ep-team")
      .attach("file", Buffer.from("%PDF-1.4\n%ep\n"), "design.pdf");
    expect(teamSubmitRes.status).toBe(201);
    expect(teamSubmitRes.body.data).toMatchObject({
      batch_id: epBatchId,
      participation_mode: "TEAM",
      team_id: epTeamId,
      solo_registration_id: null,
      github_url: "https://github.com/edunet-org/ep-team",
      status: "SUBMITTED",
    });
    expect(teamSubmitRes.body.data.files).toHaveLength(1);

    // POST /api/batches/:id/project/submit guards & Solo submission without team_id
    expect((await request(app).post(`/api/batches/${epBatchId}/project/submit`)).status).toBe(401);
    expect(
      (
        await request(app)
          .post(`/api/batches/bad/project/submit`)
          .set("Authorization", `Bearer ${s3Token}`)
          .send({ github_url: "https://github.com/edunet-org/ep-solo" })
      ).status,
    ).toBe(400);
    expect(
      (
        await request(app)
          .post(`/api/batches/999999/project/submit`)
          .set("Authorization", `Bearer ${s3Token}`)
          .send({ github_url: "https://github.com/edunet-org/ep-solo" })
      ).status,
    ).toBe(404);
    expect(
      (
        await request(app)
          .post(`/api/batches/${epBatchId}/project/submit`)
          .set("Authorization", `Bearer ${outsiderToken}`)
          .send({ github_url: "https://github.com/edunet-org/ep-solo" })
      ).status,
    ).toBe(403);
    // Team leader cannot submit team project through the Solo endpoint
    const teamViaSoloEp = await request(app)
      .post(`/api/batches/${epBatchId}/project/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "https://github.com/edunet-org/ep-wrong" });
    expect(teamViaSoloEp.status).toBe(400);
    expect(teamViaSoloEp.body.error_code).toBe("TEAM_CONSTRAINT_VIOLATION");

    // Valid Solo submission via POST /api/batches/:id/project/submit
    const soloSubmitRes = await request(app)
      .post(`/api/batches/${epBatchId}/project/submit`)
      .set("Authorization", `Bearer ${s3Token}`)
      .attach("file", Buffer.from("print('solo')\n"), "solo.py");
    expect(soloSubmitRes.status).toBe(201);
    expect(soloSubmitRes.body.data).toMatchObject({
      batch_id: epBatchId,
      participation_mode: "SOLO",
      team_id: null,
      solo_registration_id: epSoloId,
      submitted_by: s3Id,
      status: "SUBMITTED",
    });
    expect(soloSubmitRes.body.data.files).toHaveLength(1);
    expect(soloSubmitRes.body.data.files[0]).toMatchObject({
      original_name: "solo.py",
      ext: ".py",
    });
    expect(soloSubmitRes.body.data.files[0].storage_path).toMatch(/^projects\/proj-.*\.py$/);
    expect(fs.existsSync(path.join(tempProjectsDir, soloSubmitRes.body.data.files[0].stored_name))).toBe(true);

    // Solo owner can download stored file cleanly; another student cannot
    const soloFileDl = await request(app)
      .get(soloSubmitRes.body.data.files[0].download_url)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(soloFileDl.status).toBe(200);
    const soloDlContent = Buffer.isBuffer(soloFileDl.body)
      ? soloFileDl.body.toString("utf8")
      : soloFileDl.text;
    expect(soloDlContent).toBe("print('solo')\n");

    expect(
      (
        await request(app)
          .get(soloSubmitRes.body.data.files[0].download_url)
          .set("Authorization", `Bearer ${s2Token}`)
      ).status,
    ).toBe(403);

    // Mark Solo v1 NEEDS_CHANGES so upload reaches storage layer, then verify storage failure returns 500 without partial rows
    await db.query(
      `UPDATE project_submissions SET status = 'NEEDS_CHANGES', feedback = 'Retry upload' WHERE solo_registration_id = $1`,
      [epSoloId],
    );
    const blockerFile = path.join(tempProjectsDir, "not-a-dir-blocker");
    fs.writeFileSync(blockerFile, "blocker");
    env.PROJECTS_DIR = blockerFile;
    try {
      const storageErrRes = await request(app)
        .post(`/api/batches/${epBatchId}/project/submit`)
        .set("Authorization", `Bearer ${s3Token}`)
        .attach("file", Buffer.from("print('fail')\n"), "fail.py");
      expect(storageErrRes.status).toBe(500);
      expect(storageErrRes.body.error_code).toBe("INTERNAL_ERROR");

      // Original Solo submission remains intact and unmodified
      const afterStorageErr = await request(app)
        .get(`/api/batches/${epBatchId}/my-project`)
        .set("Authorization", `Bearer ${s3Token}`);
      expect(afterStorageErr.status).toBe(200);
      expect(afterStorageErr.body.data.submission.files[0].original_name).toBe("solo.py");
    } finally {
      env.PROJECTS_DIR = tempProjectsDir;
      fs.unlinkSync(blockerFile);
    }

    // Authorization runs BEFORE storing files: unauthorized non-leader (s2), outsider, and former removed member cannot write files
    const fileCountBeforeUnauthorized = fs.readdirSync(tempProjectsDir).length;
    expect(
      (
        await request(app)
          .post(`/api/teams/${epTeamId}/submit`)
          .set("Authorization", `Bearer ${s2Token}`)
          .attach("file", Buffer.from("%PDF-1.4\nunauth\n"), "unauth-member.pdf")
      ).status,
    ).toBe(403);
    expect(fs.readdirSync(tempProjectsDir)).toHaveLength(fileCountBeforeUnauthorized);

    // Body spoofing cannot target another team/solo registration
    const spoofSoloRes = await request(app)
      .post(`/api/batches/${epBatchId}/project/submit`)
      .set("Authorization", `Bearer ${s2Token}`)
      .send({
        team_id: epTeamId,
        solo_registration_id: epSoloId,
        student_id: s3Id,
        github_url: "https://github.com/edunet-org/spoof-attempt",
      });
    expect(spoofSoloRes.status).toBe(400);

    // Former removed team member cannot submit and no file is written to disk
    const authProgRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Former Member Auth Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "TEAM",
        max_team_size: 3,
        project_required: true,
      });
    expect(authProgRes.status).toBe(201);
    const authBatchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: authProgRes.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(authBatchRes.status).toBe(201);
    const authBatchId = authBatchRes.body.data.id as number;
    for (const sid of [s1Id, s2Id, s3Id]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [authBatchId, sid]);
    }
    const authTeamRes = await request(app)
      .post(`/api/batches/${authBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ name: "Former Member Check Team", member_ids: [s2Id] });
    expect(authTeamRes.status).toBe(201);
    const authTeamId = authTeamRes.body.data.id as number;

    expect(
      (
        await request(app)
          .delete(`/api/teams/${authTeamId}/members/${s2Id}`)
          .set("Authorization", `Bearer ${s1Token}`)
      ).status,
    ).toBe(200);

    const filesBeforeFormer = fs.readdirSync(tempProjectsDir).length;
    const formerSubmit = await request(app)
      .post(`/api/teams/${authTeamId}/submit`)
      .set("Authorization", `Bearer ${s2Token}`)
      .attach("file", Buffer.from("%PDF-1.4\nformer\n"), "former.pdf");
    expect(formerSubmit.status).toBe(403);
    expect(formerSubmit.body.error_code).toBe("FORBIDDEN");
    expect(fs.readdirSync(tempProjectsDir)).toHaveLength(filesBeforeFormer);

    // Other enrolled student in same batch (s3) cannot submit for authTeamId
    const sameBatchNonMember = await request(app)
      .post(`/api/teams/${authTeamId}/submit`)
      .set("Authorization", `Bearer ${s3Token}`)
      .send({ github_url: "https://github.com/edunet-org/non-member" });
    expect(sameBatchNonMember.status).toBe(403);
    expect(sameBatchNonMember.body.error_code).toBe("FORBIDDEN");

    // Active Team Leader (s1) can still submit cleanly
    const leaderSubmitOk = await request(app)
      .post(`/api/teams/${authTeamId}/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ github_url: "https://github.com/edunet-org/active-leader" });
    expect(leaderSubmitOk.status).toBe(201);

    // Pre-storage deadline & APPROVED eligibility guards write zero files and leave prior review records intact
    const authSubId = leaderSubmitOk.body.data.id as number;
    await db.query(
      `UPDATE project_submissions SET status = 'APPROVED', score = 98, feedback = 'Great job!' WHERE id = $1`,
      [authSubId],
    );
    const filesBeforeApprovedBlock = fs.readdirSync(tempProjectsDir).length;
    const blockedApprovedWithFile = await request(app)
      .post(`/api/teams/${authTeamId}/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .attach("file", Buffer.from("%PDF-1.4\nshould-not-save\n"), "blocked.pdf");
    expect(blockedApprovedWithFile.status).toBe(409);
    expect(blockedApprovedWithFile.body.error_code).toBe("PROJECT_ALREADY_APPROVED");
    expect(fs.readdirSync(tempProjectsDir)).toHaveLength(filesBeforeApprovedBlock);

    const preservedSub = (
      await db.query<{ status: string; score: number; feedback: string }>(
        `SELECT status, score::float AS score, feedback FROM project_submissions WHERE id = $1`,
        [authSubId],
      )
    ).rows[0];
    expect(preservedSub).toEqual({ status: "APPROVED", score: 98, feedback: "Great job!" });

    // Dedicated Solo route (/batches/:id/project/submit) also blocks past-deadline and APPROVED without writing files
    await db.query(
      `UPDATE project_submissions SET status = 'APPROVED', score = 91, feedback = 'Solo approved' WHERE solo_registration_id = $1`,
      [epSoloId],
    );
    const filesBeforeSoloApproveBlock = fs.readdirSync(tempProjectsDir).length;
    const soloApprovedBlock = await request(app)
      .post(`/api/batches/${epBatchId}/project/submit`)
      .set("Authorization", `Bearer ${s3Token}`)
      .attach("file", Buffer.from("print('blocked')\n"), "blocked-solo.py");
    expect(soloApprovedBlock.status).toBe(409);
    expect(soloApprovedBlock.body.error_code).toBe("PROJECT_ALREADY_APPROVED");
    expect(fs.readdirSync(tempProjectsDir)).toHaveLength(filesBeforeSoloApproveBlock);

    // Frontend Epic 4 integration: trainer/student batches project fields, nameless createTeam, { repo_url }, /my-submission, trainer list & /review + version history
    const trBatchesRes = await request(app)
      .get("/api/trainer/batches")
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(trBatchesRes.status).toBe(200);
    const epTrainerBatch = trBatchesRes.body.data.find((b: { id: number }) => b.id === epBatchId);
    expect(epTrainerBatch).toMatchObject({
      project_title: "Endpoints Capstone",
      project_rules: { project_mode: "BOTH", max_team_size: 3, project_required: true },
    });

    const stEnrollRes = await request(app)
      .get("/api/student/enrollments")
      .set("Authorization", `Bearer ${s1Token}`);
    expect(stEnrollRes.status).toBe(200);
    const epEnrollment = stEnrollRes.body.data.find((e: { batch: { id: number } }) => e.batch.id === epBatchId);
    expect(epEnrollment.batch).toMatchObject({
      project_title: "Endpoints Capstone",
      project_rules: { project_mode: "BOTH", max_team_size: 3, project_required: true },
    });

    // Review flow: list batch submissions -> NEEDS_CHANGES -> resubmit via frontend { repo_url } -> version 2 + history -> APPROVED
    const revProg = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Frontend Review Flow",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "TEAM",
        max_team_size: 3,
        project_required: true,
      });
    const revBatch = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: revProg.body.data.id,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    const revBatchId = revBatch.body.data.id as number;
    await request(app)
      .patch(`/api/batches/${revBatchId}/project-config`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({
        project_title: "Frontend Project",
        project_brief: "Complete workflow",
        project_deadline: "2027-06-25T23:59:00.000Z",
      });
    for (const sid of [s1Id, s2Id, s3Id]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [revBatchId, sid]);
    }

    // Frontend sends only { member_ids } without name
    const namelessTeam = await request(app)
      .post(`/api/batches/${revBatchId}/teams`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ member_ids: [s2Id] });
    expect(namelessTeam.status).toBe(201);
    const revTeamId = namelessTeam.body.data.id as number;

    const myTeamFrontend = await request(app)
      .get(`/api/batches/${revBatchId}/my-team`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(myTeamFrontend.status).toBe(200);
    expect(myTeamFrontend.body.data).toMatchObject({
      mode: "TEAM",
      team: { id: revTeamId, team_code: namelessTeam.body.data.team_code, leader_id: s1Id },
    });
    expect(myTeamFrontend.body.data.team.members[0]).toMatchObject({ student_id: s1Id, role: "LEADER" });

    // Available students exposes student_id
    const availStudents = await request(app)
      .get(`/api/batches/${revBatchId}/available-students`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(availStudents.status).toBe(200);
    expect(availStudents.body.data).toEqual([]);

    // Team with no submission yet receives mode: TEAM, can_submit: true, submission: null
    const preSubmitMySub = await request(app)
      .get(`/api/batches/${revBatchId}/my-submission`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(preSubmitMySub.status).toBe(200);
    expect(preSubmitMySub.body.data).toMatchObject({
      mode: "TEAM",
      team_code: namelessTeam.body.data.team_code,
      can_submit: true,
      can_resubmit: false,
      submission: null,
      history: [],
    });

    // Submit with frontend { repo_url }
    const frontendSubmit = await request(app)
      .post(`/api/teams/${revTeamId}/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ repo_url: "https://github.com/edunet-org/frontend-sync" });
    expect(frontendSubmit.status).toBe(201);
    const revSubId = frontendSubmit.body.data.id as number;

    // GET /api/batches/:id/my-submission reflects version 1
    const mySub1 = await request(app)
      .get(`/api/batches/${revBatchId}/my-submission`)
      .set("Authorization", `Bearer ${s1Token}`);
    expect(mySub1.status).toBe(200);
    expect(mySub1.body.data).toMatchObject({
      mode: "TEAM",
      can_submit: false,
      can_resubmit: false,
      submission: { id: revSubId, version: 1, repo_url: "https://github.com/edunet-org/frontend-sync", status: "SUBMITTED" },
    });

    // Trainer lists submissions -> NEEDS_CHANGES review
    const listSubs = await request(app)
      .get(`/api/batches/${revBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(listSubs.status).toBe(200);
    expect(listSubs.body.data).toHaveLength(1);
    expect(listSubs.body.data[0]).toMatchObject({ id: revSubId, kind: "TEAM", version: 1, status: "SUBMITTED" });

    const reqChanges = await request(app)
      .post(`/api/project-submissions/${revSubId}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 52.5, feedback: "Add architecture diagram", status: "NEEDS_CHANGES", version: 1 });
    expect(reqChanges.status).toBe(200);
    expect(reqChanges.body.data).toMatchObject({ id: revSubId, status: "NEEDS_CHANGES", score: 52.5 });

    // Resubmit -> new distinct submission version 2 + v1 preserved in history
    const resubV2 = await request(app)
      .post(`/api/teams/${revTeamId}/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ repo_url: "https://github.com/edunet-org/frontend-sync-v2" });
    expect(resubV2.status).toBe(201);
    const revSubV2Id = resubV2.body.data.id as number;
    expect(revSubV2Id).not.toBe(revSubId);
    expect(resubV2.body.data.version).toBe(2);
    expect(resubV2.body.data.history).toHaveLength(1);
    expect(resubV2.body.data.history[0]).toMatchObject({ id: revSubId, version: 1, status: "NEEDS_CHANGES", score: 52.5 });

    // Trainer submission list reflects strictly the latest v2 version
    const listSubsV2 = await request(app)
      .get(`/api/batches/${revBatchId}/project-submissions`)
      .set("Authorization", `Bearer ${trainerToken}`);
    expect(listSubsV2.status).toBe(200);
    expect(listSubsV2.body.data).toHaveLength(1);
    expect(listSubsV2.body.data[0]).toMatchObject({ id: revSubV2Id, version: 2, status: "SUBMITTED" });

    // Stale review against superseded submission v1 -> 409 NOT_LATEST_VERSION; fresh review against v2 -> 200 APPROVED
    const staleRev = await request(app)
      .post(`/api/project-submissions/${revSubId}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 90, feedback: "Nice", status: "APPROVED", version: 1 });
    expect(staleRev.status).toBe(409);
    expect(staleRev.body.error_code).toBe("NOT_LATEST_VERSION");

    const okApprove = await request(app)
      .post(`/api/project-submissions/${revSubV2Id}/review`)
      .set("Authorization", `Bearer ${trainerToken}`)
      .send({ score: 92, feedback: "Great work!", status: "APPROVED", version: 2 });
    expect(okApprove.status).toBe(200);
    expect(okApprove.body.data).toMatchObject({ id: revSubV2Id, status: "APPROVED", score: 92, version: 2 });

    // GET /api/batches/:id/my-submission retrieval: Team Leader, Team Member, other student, Solo, and guards
    expect((await request(app).get(`/api/batches/${revBatchId}/my-submission`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/batches/${revBatchId}/my-submission`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/batches/bad/my-submission`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get(`/api/batches/999999/my-submission`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(404);
    expect(
      (await request(app).get(`/api/batches/${revBatchId}/my-submission`).set("Authorization", `Bearer ${outsiderToken}`))
        .status,
    ).toBe(403);

    // Team Member (s2) sees latest approved v2 + v1 history; non-leader cannot submit
    const memberMySub = await request(app)
      .get(`/api/batches/${revBatchId}/my-submission`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(memberMySub.status).toBe(200);
    expect(memberMySub.body.data).toMatchObject({
      mode: "TEAM",
      team_code: namelessTeam.body.data.team_code,
      can_submit: false,
      can_resubmit: false,
      submission: { id: revSubV2Id, version: 2, status: "APPROVED", score: 92 },
    });
    expect(memberMySub.body.data.history).toHaveLength(1);
    expect(memberMySub.body.data.history[0]).toMatchObject({ id: revSubId, version: 1, status: "NEEDS_CHANGES" });

    // Unrelated student s3 in revBatchId has no submission (cannot see revTeam's submission)
    const otherStuMySub = await request(app)
      .get(`/api/batches/${revBatchId}/my-submission`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(otherStuMySub.status).toBe(200);
    expect(otherStuMySub.body.data).toMatchObject({ mode: null, team_code: null, submission: null, history: [] });

    // Solo participant (s3 in epBatchId) sees only their own SOLO submission with file_name, file_url, status, no team_code
    const soloMySub = await request(app)
      .get(`/api/batches/${epBatchId}/my-submission`)
      .set("Authorization", `Bearer ${s3Token}`);
    expect(soloMySub.status).toBe(200);
    expect(soloMySub.body.data).toMatchObject({
      mode: "SOLO",
      team_code: null,
      submission: {
        solo_registration_id: epSoloId,
        file_name: "solo.py",
        status: "APPROVED",
      },
    });
    expect(soloMySub.body.data.submission.file_url).toBeTruthy();

    // Past-deadline rejections on dedicated POST /api/teams/:id/submit and POST /api/batches/:id/project/submit routes
    await db.query(`UPDATE batches SET project_deadline = NOW() - INTERVAL '1 hour' WHERE id = $1`, [epBatchId]);
    const lateDedicatedTeam = await request(app)
      .post(`/api/teams/${epTeamId}/submit`)
      .set("Authorization", `Bearer ${s1Token}`)
      .send({ repo_url: "https://github.com/edunet-org/late-team" });
    expect(lateDedicatedTeam.status).toBe(409);
    expect(lateDedicatedTeam.body.error_code).toBe("PROJECT_DEADLINE_PASSED");

    const lateDedicatedSolo = await request(app)
      .post(`/api/batches/${epBatchId}/project/submit`)
      .set("Authorization", `Bearer ${s3Token}`)
      .send({ repo_url: "https://github.com/edunet-org/late-solo" });
    expect(lateDedicatedSolo.status).toBe(409);
    expect(lateDedicatedSolo.body.error_code).toBe("PROJECT_DEADLINE_PASSED");
  });
});
