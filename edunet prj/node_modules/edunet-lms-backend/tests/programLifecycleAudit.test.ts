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

describe("Super Admin Program Management & Audit Logging", () => {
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

  it("enforces SUPER_ADMIN-only authorization on all 6 Program Management APIs", async () => {
    for (const token of [trainerToken, studentToken]) {
      const getRes = await request(app).get("/api/programs").set("Authorization", `Bearer ${token}`);
      expect(getRes.status).toBe(403);

      const postRes = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${token}`)
        .send({ name: "Unauthorized" });
      expect(postRes.status).toBe(403);

      const putRes = await request(app)
        .put("/api/programs/1")
        .set("Authorization", `Bearer ${token}`)
        .send({ name: "Unauthorized" });
      expect(putRes.status).toBe(403);

      const archRes = await request(app)
        .patch("/api/programs/1/archive")
        .set("Authorization", `Bearer ${token}`);
      expect(archRes.status).toBe(403);

      const reactRes = await request(app)
        .patch("/api/programs/1/reactivate")
        .set("Authorization", `Bearer ${token}`);
      expect(reactRes.status).toBe(403);

      const delRes = await request(app)
        .delete("/api/programs/1")
        .set("Authorization", `Bearer ${token}`);
      expect(delRes.status).toBe(403);
    }
  });

  it("validates POST /api/programs fields, defaults max_retakes=1, and initializes ACTIVE status with NULL archival fields", async () => {
    const unauthRes = await request(app).post("/api/programs").send({ name: "No Auth" });
    expect(unauthRes.status).toBe(401);

    const invalidMode = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Bad Mode Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3],
        eligibility_branches: ["CSE"],
        min_attendance_pct: 75,
        pass_pct: 60,
        project_mode: "HYBRID",
      });
    expect(invalidMode.status).toBe(400);

    const nullAttendance = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Null Attendance Program",
        sponsor: "Edunet",
        eligibility_years: [2],
        eligibility_branches: ["CSE"],
        min_attendance_pct: null,
        pass_pct: 60,
        project_mode: "SOLO",
      });
    expect(nullAttendance.status).toBe(400);

    const createdRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Full Spec Defaults Program",
        sponsor: "Intel CSR",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["CSE", "ECE"],
        eligibility_gender: "FEMALE",
        min_attendance_pct: 80,
        pass_pct: 65,
        project_mode: "BOTH",
        max_team_size: 4,
        project_required: true,
        cert_template_id: "intel-2026-v1",
      });
    expect(createdRes.status).toBe(201);
    const data = createdRes.body.data;
    expect(data.name).toBe("Full Spec Defaults Program");
    expect(data.sponsor).toBe("Intel CSR");
    expect(data.eligibility_years).toEqual([2, 3, 4]);
    expect(data.eligibility_branches).toEqual(["CSE", "ECE"]);
    expect(data.eligibility_gender).toBe("FEMALE");
    expect(data.min_attendance_pct).toBe(80);
    expect(data.pass_pct).toBe(65);
    expect(data.max_retakes).toBe(1);
    expect(data.project_mode).toBe("BOTH");
    expect(data.max_team_size).toBe(4);
    expect(data.project_required).toBe(true);
    expect(data.cert_template_id).toBe("intel-2026-v1");
    expect(data.status).toBe("ACTIVE");
    expect(data.archived_at).toBeNull();
    expect(data.archived_by).toBeNull();
  });

  it("retrieves both ACTIVE and ARCHIVED programs with full configuration and lifecycle metadata via GET /api/programs", async () => {
    const unauth = await request(app).get("/api/programs");
    expect(unauth.status).toBe(401);

    const activeProg = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "List Active Program",
          sponsor: "SAP",
          eligibility_years: [3, 4],
          eligibility_branches: ["CSE"],
          eligibility_gender: "ANY",
          min_attendance_pct: 75,
          pass_pct: 60,
          max_retakes: 2,
          project_mode: "TEAM",
          max_team_size: 4,
          project_required: true,
          cert_template_id: "sap-cert-v1",
        })
    ).body.data;

    const archProg = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "List Archived Program",
          sponsor: "IBM",
          eligibility_years: [2, 3],
          eligibility_branches: ["IT"],
          eligibility_gender: "FEMALE",
          min_attendance_pct: 70,
          pass_pct: 55,
          project_mode: "SOLO",
          cert_template_id: "ibm-cert-v1",
        })
    ).body.data;

    await request(app)
      .patch(`/api/programs/${archProg.id}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);

    const listRes = await request(app)
      .get("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    expect(listRes.body.success).toBe(true);

    const items = listRes.body.data as Array<Record<string, unknown>>;
    const foundActive = items.find((p) => p.id === activeProg.id);
    const foundArchived = items.find((p) => p.id === archProg.id);

    expect(foundActive).toMatchObject({
      id: activeProg.id,
      name: "List Active Program",
      sponsor: "SAP",
      eligibility_years: [3, 4],
      eligibility_branches: ["CSE"],
      eligibility_gender: "ANY",
      min_attendance_pct: 75,
      pass_pct: 60,
      max_retakes: 2,
      project_mode: "TEAM",
      max_team_size: 4,
      project_required: true,
      cert_template_id: "sap-cert-v1",
      status: "ACTIVE",
      archived_at: null,
      archived_by: null,
    });

    expect(foundArchived).toMatchObject({
      id: archProg.id,
      name: "List Archived Program",
      sponsor: "IBM",
      eligibility_years: [2, 3],
      eligibility_branches: ["IT"],
      eligibility_gender: "FEMALE",
      min_attendance_pct: 70,
      pass_pct: 55,
      max_retakes: 1,
      project_mode: "SOLO",
      max_team_size: null,
      project_required: false,
      cert_template_id: "ibm-cert-v1",
      status: "ARCHIVED",
      archived_by: "Asha Admin",
    });
    expect(foundArchived?.archived_at).toBeTruthy();
  });

  it("updates ACTIVE programs via PUT /api/programs/:id, blocks ARCHIVED edits, validates config, and never mutates lifecycle fields", async () => {
    const unauth = await request(app).put("/api/programs/1").send({ name: "No Auth" });
    expect(unauth.status).toBe(401);

    const notFound = await request(app)
      .put("/api/programs/999999")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Missing" });
    expect(notFound.status).toBe(404);

    const prog = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Updatable Program",
          sponsor: "Edunet Partner",
          eligibility_years: [2, 3],
          eligibility_branches: ["CSE", "IT"],
          eligibility_gender: "ANY",
          min_attendance_pct: 75,
          pass_pct: 60,
          max_retakes: 3,
          project_mode: "TEAM",
          max_team_size: 4,
          project_required: true,
          cert_template_id: "tpl-v1",
        })
    ).body.data;

    // Invalid project_mode, invalid percentage, and invalid TEAM max_team_size rejected
    const badMode = await request(app)
      .put(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ project_mode: "HYBRID" });
    expect(badMode.status).toBe(400);

    const badPct = await request(app)
      .put(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ min_attendance_pct: 120 });
    expect(badPct.status).toBe(400);

    const badTeamSize = await request(app)
      .put(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ project_mode: "BOTH", max_team_size: 1 });
    expect(badTeamSize.status).toBe(400);

    // Valid PUT preserves untouched rules (max_retakes: 3) and ignores spoofed lifecycle fields
    const updOk = await request(app)
      .put(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Updatable Program v2",
        sponsor: "Intel India",
        eligibility_years: [3, 4],
        eligibility_branches: ["CSE", "ECE"],
        eligibility_gender: "FEMALE",
        min_attendance_pct: 80,
        pass_pct: 68,
        project_mode: "BOTH",
        max_team_size: 5,
        project_required: false,
        cert_template_id: "tpl-v2",
        status: "ARCHIVED",
        is_active: false,
        archived_at: "2020-01-01T00:00:00.000Z",
        archived_by: "Spoofed User",
      });
    expect(updOk.status).toBe(200);
    expect(updOk.body.data).toMatchObject({
      id: prog.id,
      name: "Updatable Program v2",
      sponsor: "Intel India",
      eligibility_years: [3, 4],
      eligibility_branches: ["CSE", "ECE"],
      eligibility_gender: "FEMALE",
      min_attendance_pct: 80,
      pass_pct: 68,
      max_retakes: 3,
      project_mode: "BOTH",
      max_team_size: 5,
      project_required: false,
      cert_template_id: "tpl-v2",
      status: "ACTIVE",
      archived_at: null,
      archived_by: null,
    });

    // Archive -> PUT must fail until reactivated
    await request(app)
      .patch(`/api/programs/${prog.id}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);

    const updArchived = await request(app)
      .put(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ pass_pct: 72 });
    expect(updArchived.status).toBe(409);
    expect(updArchived.body.error_code).toBe("ENTITY_ARCHIVED");

    await request(app)
      .patch(`/api/programs/${prog.id}/reactivate`)
      .set("Authorization", `Bearer ${adminToken}`);

    const updAfterReactivate = await request(app)
      .put(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ pass_pct: 72 });
    expect(updAfterReactivate.status).toBe(200);
    expect(updAfterReactivate.body.data.pass_pct).toBe(72);
    expect(updAfterReactivate.body.data.status).toBe("ACTIVE");
  });

  it("records CREATE, UPDATE, ARCHIVE, REACTIVATE, and DELETE in audit_logs and preserves history after deletion", async () => {
    const createRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Audit Trail Program",
        sponsor: "EY GDS",
        eligibility_years: [2, 3],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 70,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: null,
        cert_template_id: "cert-standard",
      });
    expect(createRes.status).toBe(201);
    expect(createRes.body.data.status).toBe("ACTIVE");
    const progId = createRes.body.data.id as number;

    const updateRes = await request(app)
      .put(`/api/programs/${progId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ pass_pct: 65 });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data.pass_pct).toBe(65);

    const archiveRes = await request(app)
      .patch(`/api/programs/${progId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.data.status).toBe("ARCHIVED");
    expect(archiveRes.body.data.archived_by).toBe("Asha Admin");

    // Archiving an already archived program returns 409 ENTITY_ARCHIVED
    const dupArchiveRes = await request(app)
      .patch(`/api/programs/${progId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(dupArchiveRes.status).toBe(409);
    expect(dupArchiveRes.body.error_code).toBe("ENTITY_ARCHIVED");

    const missingReactivate = await request(app)
      .patch("/api/programs/999999/reactivate")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingReactivate.status).toBe(404);

    const reactivateRes = await request(app)
      .patch(`/api/programs/${progId}/reactivate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(reactivateRes.status).toBe(200);
    expect(reactivateRes.body.data.status).toBe("ACTIVE");
    expect(reactivateRes.body.data.archived_at).toBeNull();
    expect(reactivateRes.body.data.archived_by).toBeNull();
    expect(reactivateRes.body.data.pass_pct).toBe(65);
    expect(reactivateRes.body.data.cert_template_id).toBe("cert-standard");

    // Reactivating an already ACTIVE program returns 409 CONFLICT
    const dupReactivateRes = await request(app)
      .patch(`/api/programs/${progId}/reactivate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(dupReactivateRes.status).toBe(409);
    expect(dupReactivateRes.body.error_code).toBe("CONFLICT");

    const activeDropdownProg = await request(app)
      .get("/api/programs?active_only=true")
      .set("Authorization", `Bearer ${adminToken}`);
    expect((activeDropdownProg.body.data as Array<{ id: number }>).some((p) => p.id === progId)).toBe(true);

    // Pending admin request blocks deletion with 409 ENTITY_HAS_LINKED_RECORDS
    const student = (
      await request(app).get("/api/users?q=student@edunet.org").set("Authorization", `Bearer ${adminToken}`)
    ).body.data.users[0];
    const reqIns = await db.query<{ id: number }>(
      `INSERT INTO admin_requests (type, requested_by, student_id, payload_json, reason)
       VALUES ('FIX_DETAILS', $1, $1, $2::jsonb, 'Pending request')
       RETURNING id`,
      [student.id, JSON.stringify({ program_id: progId })],
    );
    const blockedByReq = await request(app)
      .delete(`/api/programs/${progId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(blockedByReq.status).toBe(409);
    expect(blockedByReq.body.error_code).toBe("ENTITY_HAS_LINKED_RECORDS");

    // Close the pending request -> deletion now succeeds
    await db.query(`UPDATE admin_requests SET status = 'REJECTED' WHERE id = $1`, [reqIns.rows[0].id]);
    const delRes = await request(app)
      .delete(`/api/programs/${progId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);

    // Audit log retains all 5 lifecycle actions even after permanent deletion
    const auditRes = await request(app)
      .get(`/api/admin/audit-logs?entity_type=PROGRAM&entity_id=${progId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(auditRes.status).toBe(200);
    const actions = auditRes.body.data.map((l: { action: string }) => l.action);
    expect(actions).toEqual(["DELETE", "REACTIVATE", "ARCHIVE", "UPDATE", "CREATE"]);
    expect(auditRes.body.data[0].actor_name).toBe("Asha Admin");
    expect(auditRes.body.data[0].performed_by).toBeTypeOf("number");
    expect(auditRes.body.data[0].entity_type).toBe("PROGRAM");
    expect(auditRes.body.data[0].entity_name).toBe("Audit Trail Program");
    expect(auditRes.body.data[0].details.event).toBe("PROGRAM_DELETED");
    expect(auditRes.body.data[1].action).toBe("REACTIVATE");
    expect(auditRes.body.data[1].details.event).toBe("PROGRAM_REACTIVATED");
    expect(auditRes.body.data[1].performed_by).toBeTypeOf("number");
  });

  it("blocks DELETE /api/programs/:id on linked announcements and prioritizes ACTIVE over CLOSED batch conflict", async () => {
    const adminRow = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'admin@edunet.org'`)
    ).rows[0];
    const prog = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Delete Priority & Announcement Program",
          sponsor: "Edunet",
          eligibility_years: [2, 3, 4],
          eligibility_branches: ["CSE"],
          min_attendance_pct: 70,
          pass_pct: 60,
          project_mode: "SOLO",
          project_required: false,
        })
    ).body.data;

    // Linked announcement blocks permanent deletion
    const annRes = await db.query<{ id: number }>(
      `INSERT INTO announcements (author_id, audience, program_id, title, body)
       VALUES ($1, 'PROGRAM', $2, 'Notice', 'Linked program notice') RETURNING id`,
      [adminRow.id, prog.id],
    );
    const blockedByAnn = await request(app)
      .delete(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(blockedByAnn.status).toBe(409);
    expect(blockedByAnn.body.error_code).toBe("ENTITY_HAS_LINKED_RECORDS");
    await db.query(`DELETE FROM announcements WHERE id = $1`, [annRes.rows[0].id]);

    // Create 1 CLOSED batch and 1 ACTIVE batch -> ACTIVE batch error takes precedence
    const inst = (await request(app).get("/api/institutions").set("Authorization", `Bearer ${adminToken}`)).body.data[0];
    const course = (await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`)).body.data.find(
      (c: { is_published: boolean }) => c.is_published,
    );
    const trainer = (
      await request(app).get("/api/users?role=TRAINER").set("Authorization", `Bearer ${adminToken}`)
    ).body.data.users.find((u: { is_active: boolean }) => u.is_active);

    const closedBatch = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: prog.id,
          institution_id: inst.id,
          course_id: course.id,
          trainer_id: trainer.id,
          start_date: "2026-10-01",
          end_date: "2026-11-01",
        })
    ).body.data;
    await request(app).post(`/api/batches/${closedBatch.id}/close`).set("Authorization", `Bearer ${adminToken}`);

    const activeBatch = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: prog.id,
          institution_id: inst.id,
          course_id: course.id,
          trainer_id: trainer.id,
          start_date: "2027-01-01",
          end_date: "2027-03-01",
        })
    ).body.data;

    const mixedDel = await request(app)
      .delete(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(mixedDel.status).toBe(409);
    expect(mixedDel.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");
    expect(mixedDel.body.details.count).toBe(1);
    expect(mixedDel.body.details.batch_codes).toEqual([activeBatch.batch_code]);

    const mixedArch = await request(app)
      .patch(`/api/programs/${prog.id}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(mixedArch.status).toBe(409);
    expect(mixedArch.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");
    expect(mixedArch.body.details.count).toBe(1);
    expect(mixedArch.body.details.batch_codes).toEqual([activeBatch.batch_code]);

    // Close remaining active batch -> program stays ACTIVE (no auto-archive) and DELETE returns ARCHIVE_ONLY
    await request(app).post(`/api/batches/${activeBatch.id}/close`).set("Authorization", `Bearer ${adminToken}`);
    const afterCloseGet = await request(app)
      .get(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(afterCloseGet.status).toBe(200);
    expect(afterCloseGet.body.data.status).toBe("ACTIVE");

    const closedOnlyDel = await request(app)
      .delete(`/api/programs/${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closedOnlyDel.status).toBe(409);
    expect(closedOnlyDel.body.error_code).toBe("ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY");
    expect(closedOnlyDel.body.details.suggested_action).toBe("ARCHIVE");

    // Manual archive succeeds once all batches are CLOSED
    const manualArch = await request(app)
      .patch(`/api/programs/${prog.id}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(manualArch.status).toBe(200);
    expect(manualArch.body.data.status).toBe("ARCHIVED");

    const activeDropdown = await request(app)
      .get("/api/programs?active_only=true")
      .set("Authorization", `Bearer ${adminToken}`);
    expect((activeDropdown.body.data as Array<{ id: number }>).some((p) => p.id === prog.id)).toBe(false);

    const newBatchBlocked = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: prog.id,
        institution_id: inst.id,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2027-04-01",
        end_date: "2027-06-01",
      });
    expect(newBatchBlocked.status).toBe(409);
    expect(newBatchBlocked.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");

    const archAudit = await request(app)
      .get(`/api/admin/audit-logs?entity_type=PROGRAM&entity_id=${prog.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archAudit.status).toBe(200);
    expect(archAudit.body.data[0].action).toBe("ARCHIVE");
    expect(archAudit.body.data[0].details.event).toBe("PROGRAM_ARCHIVED");
    expect(archAudit.body.data[0].performed_by).toBe(adminRow.id);
  });

  it("blocks archival during CERTIFICATE_GENERATION_IN_PROGRESS and preserves issued certificates after archival", async () => {
    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Cert Preservation Program",
        sponsor: "Shell India",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 70,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: null,
        project_required: false,
      });
    const programId = progRes.body.data.id as number;
    const inst = (await request(app).get("/api/institutions").set("Authorization", `Bearer ${adminToken}`)).body.data[0];
    const course = (await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`)).body.data.find(
      (c: { is_published: boolean }) => c.is_published,
    );
    const trainer = (
      await request(app).get("/api/users?role=TRAINER").set("Authorization", `Bearer ${adminToken}`)
    ).body.data.users.find((u: { is_active: boolean }) => u.is_active);
    const student = (
      await request(app).get("/api/users?q=student@edunet.org").set("Authorization", `Bearer ${adminToken}`)
    ).body.data.users[0];

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: inst.id,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2026-12-20",
        end_date: "2027-02-20",
      });
    const batchId = batchRes.body.data.id as number;

    // Enroll student, complete all modules, mark 100% attendance, close batch
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, student.id]);
    const mods = await db.query<{ id: number }>(`SELECT id FROM course_modules WHERE course_id = $1`, [course.id]);
    for (const m of mods.rows) {
      await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
        batchId,
        student.id,
        m.id,
      ]);
    }
    const sess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2026-12-21', 'Session 1', $2) RETURNING id`,
      [batchId, trainer.id],
    );
    await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
      sess.rows[0].id,
      student.id,
    ]);

    const closeRes = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closeRes.status).toBe(200);

    const certRow = await db.query<{ certificate_uid: string }>(
      `SELECT certificate_uid FROM certificates WHERE batch_id = $1 AND student_id = $2`,
      [batchId, student.id],
    );
    const certUid = certRow.rows[0].certificate_uid;

    // Simulate PDF generation still in progress -> archive must block with 409 CERTIFICATE_GENERATION_IN_PROGRESS
    await db.query(`UPDATE batches SET cert_generation_status = 'IN_PROGRESS' WHERE id = $1`, [batchId]);
    const archiveBlocked = await request(app)
      .patch(`/api/programs/${programId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveBlocked.status).toBe(409);
    expect(archiveBlocked.body.error_code).toBe("CERTIFICATE_GENERATION_IN_PROGRESS");

    // Finish PDF generation -> archive succeeds
    await db.query(`UPDATE batches SET cert_generation_status = 'COMPLETED' WHERE id = $1`, [batchId]);
    const archiveOk = await request(app)
      .patch(`/api/programs/${programId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveOk.status).toBe(200);
    expect(archiveOk.body.data.status).toBe("ARCHIVED");

    // Issued certificate public verify + reports + CSV export remain intact after archival
    const verifyRes = await request(app).get(`/api/public/verify/${certUid}`);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.status).toBe("VALID");
    expect(verifyRes.body.data.program_name).toBe("Cert Preservation Program");

    const repRes = await request(app)
      .get(`/api/admin/reports?program_id=${programId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(repRes.status).toBe(200);
    expect(repRes.body.data.batches[0].certified_count).toBe(1);
  });

  it("enforces SUPER_ADMIN-only authorization on all 6 Institution Management APIs", async () => {
    const unauthGet = await request(app).get("/api/institutions");
    expect(unauthGet.status).toBe(401);

    for (const token of [trainerToken, studentToken]) {
      const getRes = await request(app).get("/api/institutions").set("Authorization", `Bearer ${token}`);
      expect(getRes.status).toBe(403);

      const postRes = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${token}`)
        .send({
          name: "Unauthorized Inst",
          code: "UNAUTH-01",
          contact_phone: "9876543210",
          contact_email: "unauth@inst.edu",
        });
      expect(postRes.status).toBe(403);

      const putRes = await request(app)
        .put("/api/institutions/1")
        .set("Authorization", `Bearer ${token}`)
        .send({ name: "Unauthorized" });
      expect(putRes.status).toBe(403);

      const archRes = await request(app)
        .patch("/api/institutions/1/archive")
        .set("Authorization", `Bearer ${token}`);
      expect(archRes.status).toBe(403);

      const reactRes = await request(app)
        .patch("/api/institutions/1/reactivate")
        .set("Authorization", `Bearer ${token}`);
      expect(reactRes.status).toBe(403);

      const delRes = await request(app)
        .delete("/api/institutions/1")
        .set("Authorization", `Bearer ${token}`);
      expect(delRes.status).toBe(403);
    }
  });

  it("enforces institution validation, archival metadata, pending request delete guard, and persistent audit logs", async () => {
    const adminRow = await db.query<{ full_name: string }>(`SELECT full_name FROM users WHERE email = 'admin@edunet.org'`);
    const adminName = adminRow.rows[0].full_name;

    // Invalid code pattern -> 400
    const badCodeRes = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Invalid Code Inst",
        code: "BAD CODE!",
        state: "Karnataka",
        district: "Bengaluru",
        contact_person: "Dr. Rao",
        contact_phone: "9876543210",
        contact_email: "rao@inst.edu",
      });
    expect(badCodeRes.status).toBe(400);

    // Create institution -> ACTIVE by default with null archival metadata
    const createRes = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Audit Test Institute",
        code: "ati-ka-001",
        state: "Karnataka",
        district: "Bengaluru",
        contact_person: "Dr. Rao",
        contact_phone: "9876543210",
        contact_email: "rao@inst.edu",
      });
    expect(createRes.status).toBe(201);
    const instId = createRes.body.data.id as number;
    expect(createRes.body.data.code).toBe("ATI-KA-001");
    expect(createRes.body.data.status).toBe("ACTIVE");
    expect(createRes.body.data.archived_at).toBeNull();
    expect(createRes.body.data.archived_by).toBeNull();

    // Non-existent institution update -> 404
    const missingPut = await request(app)
      .put("/api/institutions/999999")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Missing" });
    expect(missingPut.status).toBe(404);

    // Update active institution (including spoofed lifecycle fields that must be ignored)
    const updateRes = await request(app)
      .put(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        contact_person: "Prof. Meera Rao",
        district: "Mysuru",
        status: "ARCHIVED",
        is_active: false,
        archived_at: "2020-01-01T00:00:00.000Z",
        archived_by: "Spoofed",
      });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.data).toMatchObject({
      id: instId,
      name: "Audit Test Institute",
      code: "ATI-KA-001",
      state: "Karnataka",
      district: "Mysuru",
      contact_person: "Prof. Meera Rao",
      contact_phone: "9876543210",
      contact_email: "rao@inst.edu",
      status: "ACTIVE",
      archived_at: null,
      archived_by: null,
    });

    // Archive institution -> records archived_at and archived_by
    const archiveRes = await request(app)
      .patch(`/api/institutions/${instId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveRes.status).toBe(200);
    expect(archiveRes.body.data.status).toBe("ARCHIVED");
    expect(archiveRes.body.data.archived_at).toBeTruthy();
    expect(archiveRes.body.data.archived_by).toBe(adminName);

    // GET /api/institutions returns both ACTIVE and ARCHIVED institutions + handles empty search cleanly
    const listAllInst = await request(app)
      .get("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(listAllInst.status).toBe(200);
    const listData = listAllInst.body.data as Array<Record<string, unknown>>;
    expect(listData.some((i) => i.status === "ACTIVE")).toBe(true);
    expect(listData.find((i) => i.id === instId)).toMatchObject({
      id: instId,
      name: "Audit Test Institute",
      code: "ATI-KA-001",
      state: "Karnataka",
      district: "Mysuru",
      contact_person: "Prof. Meera Rao",
      contact_phone: "9876543210",
      contact_email: "rao@inst.edu",
      status: "ARCHIVED",
      archived_by: adminName,
    });

    const emptyInstSearch = await request(app)
      .get("/api/institutions?q=NO_SUCH_INST_XYZ")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyInstSearch.status).toBe(200);
    expect(emptyInstSearch.body.data).toEqual([]);

    // Active institution cannot take the code of an ARCHIVED institution via PUT -> 409 DUPLICATE_INSTITUTION_CODE
    const activeSeededInst = listData.find((i) => i.status === "ACTIVE")!;
    const dupCodeAcrossArchived = await request(app)
      .put(`/api/institutions/${activeSeededInst.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ code: "ATI-KA-001" });
    expect(dupCodeAcrossArchived.status).toBe(409);
    expect(dupCodeAcrossArchived.body.error_code).toBe("DUPLICATE_INSTITUTION_CODE");

    // Double archive -> 409 ENTITY_ARCHIVED
    const doubleArchive = await request(app)
      .patch(`/api/institutions/${instId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(doubleArchive.status).toBe(409);
    expect(doubleArchive.body.error_code).toBe("ENTITY_ARCHIVED");

    // Locked edit while archived -> 409 ENTITY_ARCHIVED
    const editArchived = await request(app)
      .put(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ name: "Cannot Edit Archived" });
    expect(editArchived.status).toBe(409);
    expect(editArchived.body.error_code).toBe("ENTITY_ARCHIVED");

    // Duplicate archived code on POST /api/institutions -> 409 INSTITUTION_CODE_ARCHIVED with reactivation metadata
    const dupArchived = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Duplicate Archived Attempt",
        code: "ATI-KA-001",
        state: "Karnataka",
        district: "Bengaluru",
        contact_person: "Someone",
        contact_phone: "9876543211",
        contact_email: "someone@inst.edu",
      });
    expect(dupArchived.status).toBe(409);
    expect(dupArchived.body.error_code).toBe("INSTITUTION_CODE_ARCHIVED");
    expect(dupArchived.body.details).toEqual({
      field: "code",
      institution_id: instId,
      name: "Audit Test Institute",
    });

    // Reactivating missing institution -> 404
    const missingReactivate = await request(app)
      .patch("/api/institutions/999999/reactivate")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingReactivate.status).toBe(404);

    // Reactivate -> clears archival metadata and restores ACTIVE status
    const reactivateRes = await request(app)
      .patch(`/api/institutions/${instId}/reactivate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(reactivateRes.status).toBe(200);
    expect(reactivateRes.body.data.status).toBe("ACTIVE");
    expect(reactivateRes.body.data.code).toBe("ATI-KA-001");
    expect(reactivateRes.body.data.archived_at).toBeNull();
    expect(reactivateRes.body.data.archived_by).toBeNull();

    // Already active -> 409 CONFLICT
    const doubleReactivate = await request(app)
      .patch(`/api/institutions/${instId}/reactivate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(doubleReactivate.status).toBe(409);
    expect(doubleReactivate.body.error_code).toBe("CONFLICT");

    // Pending OPEN admin_request referencing this institution blocks deletion
    const student = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'student@edunet.org'`)
    ).rows[0];
    const reqIns = await db.query<{ id: number }>(
      `INSERT INTO admin_requests (type, requested_by, student_id, payload_json, reason)
       VALUES ('FIX_DETAILS', $1, $1, $2::jsonb, 'Pending institution update')
       RETURNING id`,
      [student.id, JSON.stringify({ institution_id: instId })],
    );

    const blockedDel = await request(app)
      .delete(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(blockedDel.status).toBe(409);
    expect(blockedDel.body.error_code).toBe("ENTITY_HAS_LINKED_RECORDS");

    // Resolve pending request -> permanent delete succeeds
    await db.query(`UPDATE admin_requests SET status = 'REJECTED' WHERE id = $1`, [reqIns.rows[0].id]);
    const delRes = await request(app)
      .delete(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delRes.status).toBe(200);

    const afterDelGet = await request(app)
      .get(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(afterDelGet.status).toBe(404);

    // Audit records remain intact after permanent deletion
    const auditRes = await request(app)
      .get(`/api/admin/audit-logs?entity_type=INSTITUTION&entity_id=${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(auditRes.status).toBe(200);
    const actions = (auditRes.body.data as Array<{ action: string }>).map((r) => r.action);
    expect(actions).toEqual(expect.arrayContaining(["CREATE", "UPDATE", "ARCHIVE", "REACTIVATE", "DELETE"]));
    expect(auditRes.body.data[0].entity_type).toBe("INSTITUTION");
    expect(auditRes.body.data[0].entity_id).toBe(String(instId));
    expect(auditRes.body.data[0].entity_name).toBe("Audit Test Institute");
    expect(auditRes.body.data[0].performed_by).toBeTypeOf("number");
    expect(auditRes.body.data[0].details.event).toBe("INSTITUTION_DELETED");
  });

  it("blocks institution archival during certificate generation and preserves reports & verification after archival", async () => {
    const instRes = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Cert Preservation College",
        code: "CPC-TN-007",
        state: "Tamil Nadu",
        district: "Chennai",
        contact_person: "Dr. Priya",
        contact_phone: "9876543219",
        contact_email: "priya@cpc.edu",
      });
    expect(instRes.status).toBe(201);
    const instId = instRes.body.data.id as number;

    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Inst Cert Lifecycle Program",
        sponsor: "Edunet",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["CSE"],
        min_attendance_pct: 50,
        pass_pct: 0,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(progRes.status).toBe(201);
    const programId = progRes.body.data.id as number;

    const course = (
      await db.query<{ id: number }>(`SELECT id FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1`)
    ).rows[0];
    const trainer = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'meena.iyer@edunet.org'`)
    ).rows[0];
    const student = (
      await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'student@edunet.org'`)
    ).rows[0];

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2026-12-01",
        end_date: "2027-01-31",
      });
    expect(batchRes.status).toBe(201);
    const batchId = batchRes.body.data.id as number;

    // Active batch blocks both delete and archive
    const activeDel = await request(app)
      .delete(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(activeDel.status).toBe(409);
    expect(activeDel.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");
    expect(activeDel.body.details.count).toBe(1);
    expect(activeDel.body.details.batches[0].code).toBe(batchRes.body.data.batch_code);
    expect(activeDel.body.details.batch_codes).toEqual([batchRes.body.data.batch_code]);

    const activeArch = await request(app)
      .patch(`/api/institutions/${instId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(activeArch.status).toBe(409);
    expect(activeArch.body.error_code).toBe("ENTITY_HAS_ACTIVE_BATCHES");
    expect(activeArch.body.details.count).toBe(1);
    expect(activeArch.body.details.batch_codes).toEqual([batchRes.body.data.batch_code]);

    // Enroll student, complete modules, mark 100% attendance, close batch
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, student.id]);
    const mods = await db.query<{ id: number }>(`SELECT id FROM course_modules WHERE course_id = $1`, [course.id]);
    for (const m of mods.rows) {
      await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
        batchId,
        student.id,
        m.id,
      ]);
    }
    const sess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2026-12-10', 'Session 1', $2) RETURNING id`,
      [batchId, trainer.id],
    );
    await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
      sess.rows[0].id,
      student.id,
    ]);

    const closeRes = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closeRes.status).toBe(200);

    // Closing batches must NOT automatically archive the institution
    const afterCloseInst = await request(app)
      .get(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(afterCloseInst.status).toBe(200);
    expect(afterCloseInst.body.data.status).toBe("ACTIVE");

    // Closed batch only -> delete blocked with ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY
    const closedDel = await request(app)
      .delete(`/api/institutions/${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(closedDel.status).toBe(409);
    expect(closedDel.body.error_code).toBe("ENTITY_HAS_CLOSED_BATCHES_ARCHIVE_ONLY");
    expect(closedDel.body.details.suggested_action).toBe("ARCHIVE");
    expect(closedDel.body.details.batch_codes).toEqual([batchRes.body.data.batch_code]);

    // Simulate cert generation in progress -> block archive
    await db.query(`UPDATE batches SET cert_generation_status = 'IN_PROGRESS' WHERE id = $1`, [batchId]);
    const archiveInProgress = await request(app)
      .patch(`/api/institutions/${instId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveInProgress.status).toBe(409);
    expect(archiveInProgress.body.error_code).toBe("CERTIFICATE_GENERATION_IN_PROGRESS");

    // Complete cert generation -> archive succeeds
    await db.query(`UPDATE batches SET cert_generation_status = 'COMPLETED' WHERE id = $1`, [batchId]);
    const archiveOk = await request(app)
      .patch(`/api/institutions/${instId}/archive`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archiveOk.status).toBe(200);
    expect(archiveOk.body.data.status).toBe("ARCHIVED");

    // Excluded from ?active_only=true dropdown data & audit log records INSTITUTION_ARCHIVED
    const activeDropdown = await request(app)
      .get("/api/institutions?active_only=true")
      .set("Authorization", `Bearer ${adminToken}`);
    expect((activeDropdown.body.data as Array<{ id: number }>).some((i) => i.id === instId)).toBe(false);

    const archAudit = await request(app)
      .get(`/api/admin/audit-logs?entity_type=INSTITUTION&entity_id=${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(archAudit.status).toBe(200);
    expect(archAudit.body.data[0].action).toBe("ARCHIVE");
    expect(archAudit.body.data[0].details.event).toBe("INSTITUTION_ARCHIVED");
    expect(archAudit.body.data[0].performed_by).toBeTypeOf("number");

    // Cannot create new batch for archived institution -> 409 ENTITY_ARCHIVED_FOR_NEW_BATCH
    const batchArchivedInst = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-03-31",
      });
    expect(batchArchivedInst.status).toBe(409);
    expect(batchArchivedInst.body.error_code).toBe("ENTITY_ARCHIVED_FOR_NEW_BATCH");

    // Issued certificate verify + reports remain intact after institution archival
    const certRow = await db.query<{ certificate_uid: string }>(
      `SELECT certificate_uid FROM certificates WHERE batch_id = $1 AND student_id = $2`,
      [batchId, student.id],
    );
    const certUid = certRow.rows[0].certificate_uid;

    const verifyRes = await request(app).get(`/api/public/verify/${certUid}`);
    expect(verifyRes.status).toBe(200);
    expect(verifyRes.body.data.status).toBe("VALID");
    expect(verifyRes.body.data.institution_name).toBe("Cert Preservation College");

    const repRes = await request(app)
      .get(`/api/admin/reports?institution_id=${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(repRes.status).toBe(200);
    expect(repRes.body.data.batches[0].certified_count).toBe(1);

    // Reactivating restores availability in ?active_only=true & POST /api/batches while keeping historical records
    const reactCertInst = await request(app)
      .patch(`/api/institutions/${instId}/reactivate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(reactCertInst.status).toBe(200);
    expect(reactCertInst.body.data.status).toBe("ACTIVE");
    expect(reactCertInst.body.data.code).toBe("CPC-TN-007");
    expect(reactCertInst.body.data.archived_at).toBeNull();
    expect(reactCertInst.body.data.archived_by).toBeNull();

    const activeAfterReact = await request(app)
      .get("/api/institutions?active_only=true")
      .set("Authorization", `Bearer ${adminToken}`);
    expect((activeAfterReact.body.data as Array<{ id: number }>).some((i) => i.id === instId)).toBe(true);

    const newBatchOk = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2027-02-01",
        end_date: "2027-03-31",
      });
    expect(newBatchOk.status).toBe(201);

    const reactAudit = await request(app)
      .get(`/api/admin/audit-logs?entity_type=INSTITUTION&entity_id=${instId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(reactAudit.status).toBe(200);
    expect(reactAudit.body.data[0].action).toBe("REACTIVATE");
    expect(reactAudit.body.data[0].details.event).toBe("INSTITUTION_REACTIVATED");
    expect(reactAudit.body.data[0].performed_by).toBeTypeOf("number");
  });

  it("supports GET /api/institutions with program_id filtering, empty/invalid/missing validation, and ACTIVE/ARCHIVED history", async () => {
    const course = (await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`)).body.data.find(
      (c: { is_published: boolean }) => c.is_published,
    );
    const trainer = (
      await request(app).get("/api/users?role=TRAINER").set("Authorization", `Bearer ${adminToken}`)
    ).body.data.users.find((u: { is_active: boolean }) => u.is_active);

    const progA = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Inst Filter Program A",
          sponsor: "SAP",
          eligibility_years: [2, 3],
          eligibility_branches: ["CSE"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
        })
    ).body.data;

    const progB = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Inst Filter Program B",
          sponsor: "IBM",
          eligibility_years: [3, 4],
          eligibility_branches: ["IT"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
        })
    ).body.data;

    const progEmpty = (
      await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Inst Filter Empty Program",
          sponsor: "Edunet",
          eligibility_years: [2],
          eligibility_branches: ["CSE"],
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
        })
    ).body.data;

    const instActiveA = (
      await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Alpha Engineering College",
          code: "AEC-FILT-01",
          state: "Maharashtra",
          district: "Pune",
          contact_person: "Dr. Kulkarni",
          contact_phone: "9811111111",
          contact_email: "kulkarni@aec.edu",
        })
    ).body.data;

    const instArchivedA = (
      await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Beta Archived Institute",
          code: "BAI-FILT-02",
          state: "Karnataka",
          district: "Mysuru",
          contact_person: "Prof. Hegde",
          contact_phone: "9822222222",
          contact_email: "hegde@bai.edu",
        })
    ).body.data;

    const instOtherB = (
      await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Gamma Tech University",
          code: "GTU-FILT-03",
          state: "Gujarat",
          district: "Ahmedabad",
          contact_person: "Dr. Patel",
          contact_phone: "9833333333",
          contact_email: "patel@gtu.edu",
        })
    ).body.data;

    // Associate instActiveA and instArchivedA with progA; instOtherB with progB
    await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: progA.id,
        institution_id: instActiveA.id,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2027-01-10",
        end_date: "2027-03-10",
      });

    const batchArch = (
      await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: progA.id,
          institution_id: instArchivedA.id,
          course_id: course.id,
          trainer_id: trainer.id,
          start_date: "2027-01-10",
          end_date: "2027-03-10",
        })
    ).body.data;
    await request(app).post(`/api/batches/${batchArch.id}/close`).set("Authorization", `Bearer ${adminToken}`);
    await request(app).patch(`/api/institutions/${instArchivedA.id}/archive`).set("Authorization", `Bearer ${adminToken}`);

    await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: progB.id,
        institution_id: instOtherB.id,
        course_id: course.id,
        trainer_id: trainer.id,
        start_date: "2027-01-10",
        end_date: "2027-03-10",
      });

    // 1. Valid program_id returns both ACTIVE & ARCHIVED institutions for that program with program_id field, excluding unrelated programs
    const filteredA = await request(app)
      .get(`/api/institutions?program_id=${progA.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(filteredA.status).toBe(200);
    const itemsA = filteredA.body.data as Array<Record<string, unknown>>;
    expect(itemsA.map((i) => i.id).sort((a, b) => Number(a) - Number(b))).toEqual(
      [instActiveA.id, instArchivedA.id].sort((a, b) => Number(a) - Number(b)),
    );
    expect(itemsA.some((i) => i.id === instOtherB.id)).toBe(false);
    expect(itemsA.find((i) => i.id === instActiveA.id)).toMatchObject({
      id: instActiveA.id,
      name: "Alpha Engineering College",
      code: "AEC-FILT-01",
      state: "Maharashtra",
      district: "Pune",
      contact_person: "Dr. Kulkarni",
      contact_phone: "9811111111",
      contact_email: "kulkarni@aec.edu",
      status: "ACTIVE",
      archived_at: null,
      archived_by: null,
      program_id: progA.id,
    });
    expect(itemsA.find((i) => i.id === instArchivedA.id)).toMatchObject({
      id: instArchivedA.id,
      name: "Beta Archived Institute",
      status: "ARCHIVED",
      archived_by: "Asha Admin",
      program_id: progA.id,
    });
    expect(itemsA.find((i) => i.id === instArchivedA.id)?.archived_at).toBeTruthy();

    // 2. Empty program_id returns all institutions
    const emptyParam = await request(app)
      .get("/api/institutions?program_id=")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyParam.status).toBe(200);
    const allIds = (emptyParam.body.data as Array<{ id: number }>).map((i) => i.id);
    expect(allIds).toEqual(expect.arrayContaining([instActiveA.id, instArchivedA.id, instOtherB.id]));

    // 3. Valid program with no associated institutions returns []
    const emptyProgRes = await request(app)
      .get(`/api/institutions?program_id=${progEmpty.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyProgRes.status).toBe(200);
    expect(emptyProgRes.body.data).toEqual([]);

    // 4. Invalid or non-existent program_id returns appropriate 400 / 404 error responses
    const invalidProg = await request(app)
      .get("/api/institutions?program_id=abc")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(invalidProg.status).toBe(400);
    expect(invalidProg.body.error_code).toBe("VALIDATION_ERROR");

    const zeroProg = await request(app)
      .get("/api/institutions?program_id=0")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(zeroProg.status).toBe(400);

    const missingProg = await request(app)
      .get("/api/institutions?program_id=999999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingProg.status).toBe(404);
    expect(missingProg.body.error_code).toBe("NOT_FOUND");
  });
});
