import { PGlite } from "@electric-sql/pglite";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { setDb, type Database, type DatabaseClient } from "../src/db/pool.js";
import { seedDatabase } from "../src/db/seed.js";
import { buildUserInvitationEmail, emailWorker } from "../src/workers/emailWorker.js";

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

describe("User Directory v2, CSV Import v2, and Epic 3 Trainer/Student APIs", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;

  let adminToken: string;
  let adminId: number;
  let trainerAToken: string;
  let trainerAId: number;
  let trainerBToken: string;
  let studentAToken: string;
  let studentAId: number;
  let outsiderStudentToken: string;

  let programId: number;
  let institutionId: number;
  let draftCourseId: number;
  let publishedCourseId: number;
  let pdfModuleId: number;
  let videoModuleId: number;
  let batchId: number;
  let closedBatchId: number;
  let draftBatchId: number;
  let studentBId: number;

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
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
    adminId = adminLogin.body.data.user.id;

    // meena.iyer@edunet.org is seeded as TRAINER with is_first_login = false
    const trainerALogin = await request(app)
      .post("/api/auth/login")
      .send({ role: "TRAINER", email: "meena.iyer@edunet.org", password: "Trainer@123" });
    trainerAToken = trainerALogin.body.data.token;
    trainerAId = trainerALogin.body.data.user.id;

    // Create Trainer B for cross-trainer isolation checks
    const createTrainerB = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Kiran Trainer",
        email: "kiran.trainer@edunet.org",
        phone: "9811112233",
        role: "TRAINER",
      });
    expect(createTrainerB.status).toBe(201);
    const trainerBId = createTrainerB.body.data.id as number;
    await db.query(
      `UPDATE users SET is_first_login = FALSE WHERE id = $1`,
      [trainerBId],
    );
    await db.query(
      `UPDATE users SET password_hash = (SELECT password_hash FROM users WHERE id = $1) WHERE id = $2`,
      [trainerAId, trainerBId],
    );
    const trainerBLogin = await request(app)
      .post("/api/auth/login")
      .send({ role: "TRAINER", email: "kiran.trainer@edunet.org", password: "Trainer@123" });
    trainerBToken = trainerBLogin.body.data.token;

    const studentALogin = await request(app)
      .post("/api/auth/login")
      .send({ role: "STUDENT", email: "student@edunet.org", password: "Student@123" });
    studentAToken = studentALogin.body.data.token;
    studentAId = studentALogin.body.data.user.id;

    // Create studentB (for batch attendance) and outsiderStudent (not in batchId)
    const sB = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Deepak Student",
        email: "deepak.student@edunet.org",
        phone: "9811112244",
        role: "STUDENT",
        year: 3,
        branch: "Computer Science",
        gender: "MALE",
      });
    studentBId = sB.body.data.id;

    const sOut = await request(app)
      .post("/api/users")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        full_name: "Outsider Student",
        email: "outsider.student@edunet.org",
        phone: "9811112255",
        role: "STUDENT",
        year: 3,
        branch: "Computer Science",
        gender: "FEMALE",
      });
    const outsiderId = sOut.body.data.id as number;
    await db.query(
      `UPDATE users
       SET is_first_login = FALSE,
           password_hash = (SELECT password_hash FROM users WHERE id = $1)
       WHERE id = $2`,
      [studentAId, outsiderId],
    );
    const outLogin = await request(app)
      .post("/api/auth/login")
      .send({ role: "STUDENT", email: "outsider.student@edunet.org", password: "Student@123" });
    outsiderStudentToken = outLogin.body.data.token;

    // Seed Program, Institution, Published Course with PDF + Video modules, and Draft Course
    const progRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Epic3 Green Tech",
        sponsor: "Edunet Foundation",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science", "Information Technology"],
        eligibility_gender: "ANY",
        min_attendance_pct: 75,
        pass_pct: 60,
        max_retakes: 1,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    programId = progRes.body.data.id;

    const instRes = await request(app)
      .post("/api/institutions")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "Epic3 Institute",
        code: "EP3-001",
        state: "Karnataka",
        district: "Bengaluru",
        contact_person: "Coordinator",
        contact_phone: "9811112299",
        contact_email: "ep3@inst.edu",
      });
    institutionId = instRes.body.data.id;

    const pubCourseRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Epic3 Course", description: "Modules with PDF and video" });
    publishedCourseId = pubCourseRes.body.data.id;

    const pdfBytes = Buffer.from("%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n", "utf8");
    const mod1Res = await request(app)
      .post(`/api/courses/${publishedCourseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Solar Handout PDF")
      .field("material_type", "PDF")
      .attach("file", pdfBytes, { filename: "solar.pdf", contentType: "application/pdf" });
    expect(mod1Res.status).toBe(201);
    pdfModuleId = mod1Res.body.data.id;

    const mod2Res = await request(app)
      .post(`/api/courses/${publishedCourseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Solar Walkthrough Video",
        material_type: "VIDEO_LINK",
        material_url: "https://www.youtube.com/watch?v=solar123",
      });
    expect(mod2Res.status).toBe(201);
    videoModuleId = mod2Res.body.data.id;

    const pubPatch = await request(app)
      .patch(`/api/courses/${publishedCourseId}/publish`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(pubPatch.status).toBe(200);

    // Create batches: active batchId (for Trainer A), closedBatchId (for Trainer A), draftBatchId (with draft course)
    const activeBatchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: institutionId,
        course_id: publishedCourseId,
        trainer_id: trainerAId,
        start_date: "2026-01-10",
        end_date: "2026-04-30",
      });
    expect(activeBatchRes.status).toBe(201);
    batchId = activeBatchRes.body.data.id;

    const closedBatchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: institutionId,
        course_id: publishedCourseId,
        trainer_id: trainerAId,
        start_date: "2025-08-01",
        end_date: "2025-11-30",
      });
    closedBatchId = closedBatchRes.body.data.id;

    const draftCourseRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Future Draft Course", description: "Not yet published" });
    draftCourseId = draftCourseRes.body.data.id;

    const draftModRes = await request(app)
      .post(`/api/courses/${draftCourseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Draft Video",
        material_type: "VIDEO_LINK",
        material_url: "https://www.youtube.com/watch?v=draft",
      });
    expect(draftModRes.status).toBe(201);

    // Publish temporarily to attach to batch, then unpublish to test COURSE_NOT_PUBLISHED guard
    await request(app).patch(`/api/courses/${draftCourseId}/publish`).set("Authorization", `Bearer ${adminToken}`);
    const draftBatchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: institutionId,
        course_id: draftCourseId,
        trainer_id: trainerAId,
        start_date: "2026-02-01",
        end_date: "2026-05-01",
      });
    draftBatchId = draftBatchRes.body.data.id;
    await db.query(`UPDATE courses SET is_published = FALSE WHERE id = $1`, [draftCourseId]);

    // Enroll studentA + studentB in batchId, studentA in draftBatchId
    await db.query(
      `INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2), ($1, $3), ($4, $2)`,
      [batchId, studentAId, studentBId, draftBatchId],
    );
    await db.query(`UPDATE batches SET status = 'CLOSED' WHERE id = $1`, [closedBatchId]);
  });

  afterAll(async () => {
    await db.end();
  });

  describe("User Directory v2 (ELAM-138/139)", () => {
    it("supports pagination, is_locked filter, and returns { items, total, page, limit }", async () => {
      const page1 = await request(app)
        .get("/api/users?page=1&limit=3")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(page1.status).toBe(200);
      expect(page1.body.data.items).toHaveLength(3);
      expect(page1.body.data.page).toBe(1);
      expect(page1.body.data.limit).toBe(3);
      expect(page1.body.data.total).toBeGreaterThanOrEqual(8);
      for (const u of page1.body.data.items) {
        expect(u.password_hash).toBeUndefined();
        expect(u.failed_attempts).toBeUndefined();
        expect(u.token_version).toBeUndefined();
      }

      const page2 = await request(app)
        .get("/api/users?page=2&limit=3")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(page2.status).toBe(200);
      expect(page2.body.data.page).toBe(2);
      expect(page2.body.data.items[0].id).not.toBe(page1.body.data.items[0].id);

      const lockedRes = await request(app)
        .get("/api/users?is_locked=false&is_active=true&role=TRAINER")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(lockedRes.status).toBe(200);
      expect(lockedRes.body.data.items.length).toBeGreaterThan(0);
      expect(
        lockedRes.body.data.items.every(
          (u: { role: string; is_active: boolean; is_locked: boolean }) =>
            u.role === "TRAINER" && u.is_active === true && u.is_locked === false,
        ),
      ).toBe(true);

      const searchByEmail = await request(app)
        .get("/api/users?q=admin@edunet.org")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(searchByEmail.status).toBe(200);
      expect(searchByEmail.body.data.items).toHaveLength(1);
      expect(searchByEmail.body.data.items[0].email).toBe("admin@edunet.org");

      const emptySearch = await request(app)
        .get("/api/users?q=no_such_user_xyz_999")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(emptySearch.status).toBe(200);
      expect(emptySearch.body.data.items).toEqual([]);
      expect(emptySearch.body.data.total).toBe(0);
      expect(emptySearch.body.data.page).toBe(1);
    });

    it("supports PUT /api/users/:id, duplicate email/phone codes, self-role guard, and PATCH /deactivate", async () => {
      const created = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Editable User",
          email: "editable.user@edunet.org",
          phone: "9811112266",
          role: "TRAINER",
          year: 3, // Ignored/nulled because role is TRAINER
        });
      expect(created.status).toBe(201);
      expect(created.body.data.year).toBeNull();
      const targetId = created.body.data.id as number;

      // Duplicate email returns USER_EMAIL_EXISTS w/ details.field
      const dupEmail = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Dup Email",
          email: "editable.user@edunet.org",
          phone: "9811112267",
          role: "TRAINER",
        });
      expect(dupEmail.status).toBe(409);
      expect(dupEmail.body.error_code).toBe("USER_EMAIL_EXISTS");
      expect(dupEmail.body.details.field).toBe("email");

      // Duplicate phone on POST returns USER_PHONE_EXISTS
      const dupPhonePost = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Dup Phone",
          email: "dup.phone.post@edunet.org",
          phone: "9811112266",
          role: "SUPER_ADMIN",
        });
      expect(dupPhonePost.status).toBe(409);
      expect(dupPhonePost.body.error_code).toBe("USER_PHONE_EXISTS");
      expect(dupPhonePost.body.details.field).toBe("phone");

      // Super Admin and Student creation initialize defaults cleanly
      const createdAdmin = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Created Admin",
          email: "created.admin@edunet.org",
          phone: "9811112268",
          role: "SUPER_ADMIN",
        });
      expect(createdAdmin.status).toBe(201);
      expect(createdAdmin.body.data).toMatchObject({
        role: "SUPER_ADMIN",
        is_first_login: true,
        is_locked: false,
        is_active: true,
        email_status: "SENT",
      });
      const adminDbCheck = await db.query<{ failed_attempts: number; is_locked: boolean; password_hash: string }>(
        `SELECT failed_attempts, is_locked, password_hash FROM users WHERE id = $1`,
        [createdAdmin.body.data.id],
      );
      expect(adminDbCheck.rows[0].failed_attempts).toBe(0);
      expect(adminDbCheck.rows[0].is_locked).toBe(false);
      expect(adminDbCheck.rows[0].password_hash).not.toBe("");
      await db.query(`DELETE FROM users WHERE id = $1`, [createdAdmin.body.data.id]);

      // Duplicate phone on PUT returns USER_PHONE_EXISTS
      const dupPhone = await request(app)
        .put(`/api/users/${targetId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ phone: "9811112233" });
      expect(dupPhone.status).toBe(409);
      expect(dupPhone.body.error_code).toBe("USER_PHONE_EXISTS");
      expect(dupPhone.body.details.field).toBe("phone");

      // Changing own role is blocked with 403 FORBIDDEN
      const selfRole = await request(app)
        .put(`/api/users/${adminId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ role: "TRAINER" });
      expect(selfRole.status).toBe(403);
      expect(selfRole.body.error_code).toBe("FORBIDDEN");

      // Valid PUT update works and clears student fields when TRAINER
      const updated = await request(app)
        .put(`/api/users/${targetId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ full_name: "Updated Trainer Name", role: "TRAINER" });
      expect(updated.status).toBe(200);
      expect(updated.body.data.full_name).toBe("Updated Trainer Name");

      // Cannot deactivate self on PATCH /deactivate (403 CANNOT_DEACTIVATE_SELF)
      const selfDeact = await request(app)
        .patch(`/api/users/${adminId}/deactivate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(selfDeact.status).toBe(403);
      expect(selfDeact.body.error_code).toBe("CANNOT_DEACTIVATE_SELF");

      // Deactivate target user, then second deactivate and resend-invite return 409 USER_INACTIVE
      const deact = await request(app)
        .patch(`/api/users/${targetId}/deactivate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(deact.status).toBe(200);
      expect(deact.body.data.is_active).toBe(false);

      const deactAgain = await request(app)
        .patch(`/api/users/${targetId}/deactivate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(deactAgain.status).toBe(409);
      expect(deactAgain.body.error_code).toBe("USER_INACTIVE");

      const resendInactive = await request(app)
        .post(`/api/users/${targetId}/resend-invite`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(resendInactive.status).toBe(409);
      expect(resendInactive.body.error_code).toBe("USER_INACTIVE");
    });

    it("enforces User Directory RBAC, protected auth fields on PUT, individual FAILED/SENT invites, resend unlock, and active-session revocation on deactivate", async () => {
      // Unauthenticated and non-admin callers blocked across user management endpoints
      const unauthUsers = await request(app).get("/api/users");
      expect(unauthUsers.status).toBe(401);
      expect(unauthUsers.body.error_code).toBe("UNAUTHORIZED");

      for (const nonAdminToken of [trainerAToken, studentAToken]) {
        const forbiddenList = await request(app)
          .get("/api/users")
          .set("Authorization", `Bearer ${nonAdminToken}`);
        expect(forbiddenList.status).toBe(403);
        expect(forbiddenList.body.error_code).toBe("FORBIDDEN");

        const forbiddenCreate = await request(app)
          .post("/api/users")
          .set("Authorization", `Bearer ${nonAdminToken}`)
          .send({ full_name: "No", email: "no@edunet.org", role: "TRAINER" });
        expect(forbiddenCreate.status).toBe(403);

        const forbiddenDetails = await request(app)
          .get(`/api/users/${studentAId}`)
          .set("Authorization", `Bearer ${nonAdminToken}`);
        expect(forbiddenDetails.status).toBe(403);

        const forbiddenResend = await request(app)
          .post(`/api/users/${studentAId}/resend-invite`)
          .set("Authorization", `Bearer ${nonAdminToken}`);
        expect(forbiddenResend.status).toBe(403);
      }

      const unauthDetails = await request(app).get(`/api/users/${studentAId}`);
      expect(unauthDetails.status).toBe(401);

      const unauthResend = await request(app).post(`/api/users/${studentAId}/resend-invite`);
      expect(unauthResend.status).toBe(401);

      // GET /api/users/:id validation & 404
      const badGetId = await request(app)
        .get("/api/users/bad-id")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(badGetId.status).toBe(400);
      expect(badGetId.body.error_code).toBe("VALIDATION_ERROR");

      const missingGetId = await request(app)
        .get("/api/users/999999")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(missingGetId.status).toBe(404);

      const validGetId = await request(app)
        .get(`/api/users/${studentAId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(validGetId.status).toBe(200);
      expect(validGetId.body.data).toMatchObject({
        id: studentAId,
        role: "STUDENT",
        is_active: true,
        is_locked: false,
        email_status: expect.any(String),
      });
      expect(validGetId.body.data.password_hash).toBeUndefined();
      expect(validGetId.body.data.failed_attempts).toBeUndefined();
      expect(missingGetId.body.error_code).toBe("NOT_FOUND");

      // Missing student fields rejected on POST /api/users
      const missingStudentFields = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ full_name: "Incomplete Stu", email: "inc.stu@edunet.org", phone: "9844440001", role: "STUDENT" });
      expect(missingStudentFields.status).toBe(400);
      expect(missingStudentFields.body.error_code).toBe("VALIDATION_ERROR");
      expect(missingStudentFields.body.details.fields).toMatchObject({
        year: expect.any(Array),
        branch: expect.any(Array),
        gender: expect.any(Array),
      });

      // Missing phone, bad email/phone format, and unsupported role rejected consistently on POST & PUT
      const badCreate = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ full_name: "Bad User", email: "not-an-email", role: "GUEST" });
      expect(badCreate.status).toBe(400);
      expect(badCreate.body.error_code).toBe("VALIDATION_ERROR");
      expect(badCreate.body.details.fields).toMatchObject({
        email: expect.any(Array),
        phone: expect.any(Array),
        role: expect.any(Array),
      });

      const badPhoneCreate = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ full_name: "Bad Phone", email: "bad.phone@edunet.org", phone: "12345", role: "TRAINER" });
      expect(badPhoneCreate.status).toBe(400);
      expect(badPhoneCreate.body.error_code).toBe("VALIDATION_ERROR");
      expect(badPhoneCreate.body.details.fields.phone).toBeDefined();

      // Individual creation on @fail.example records FAILED (never falsely SENT) & hides sensitive fields
      const failedInviteUser = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Fail Invite User",
          email: "bad.invite@fail.example",
          phone: "9844440002",
          role: "TRAINER",
        });
      expect(failedInviteUser.status).toBe(201);
      expect(failedInviteUser.body.data.email_status).toBe("FAILED");
      expect(failedInviteUser.body.data.password_hash).toBeUndefined();
      expect(failedInviteUser.body.data.password).toBeUndefined();
      const inviteUserId = failedInviteUser.body.data.id as number;

      // Allowing unchanged email/phone on PUT, rejecting other user's email, and ignoring protected auth fields
      const unchangedPut = await request(app)
        .put(`/api/users/${inviteUserId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Fixed Name",
          email: "bad.invite@fail.example",
          phone: "9844440002",
          role: "TRAINER",
          is_locked: true,
          is_first_login: false,
          failed_attempts: 5,
          email_status: "SENT",
          password_hash: "tampered-hash",
        });
      expect(unchangedPut.status).toBe(200);
      expect(unchangedPut.body.data).toMatchObject({
        full_name: "Fixed Name",
        is_locked: false,
        is_first_login: true,
        email_status: "FAILED",
      });
      const dbBeforeResend = await db.query<{ password_hash: string; failed_attempts: number }>(
        `SELECT password_hash, failed_attempts FROM users WHERE id = $1`,
        [inviteUserId],
      );
      expect(dbBeforeResend.rows[0].password_hash).not.toBe("tampered-hash");
      expect(dbBeforeResend.rows[0].failed_attempts).toBe(0);

      const dupEmailOnPut = await request(app)
        .put(`/api/users/${inviteUserId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ email: "admin@edunet.org" });
      expect(dupEmailOnPut.status).toBe(409);
      expect(dupEmailOnPut.body.error_code).toBe("USER_EMAIL_EXISTS");

      const badPut = await request(app)
        .put(`/api/users/${inviteUserId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ email: "bad-email", phone: "123", role: "GUEST" });
      expect(badPut.status).toBe(400);
      expect(badPut.body.error_code).toBe("VALIDATION_ERROR");
      expect(badPut.body.details.fields).toMatchObject({
        email: expect.any(Array),
        phone: expect.any(Array),
        role: expect.any(Array),
      });

      // Failed resend delivery marks email_status=FAILED, rotates hash, and hides temporary password
      const emailSpy = vi.spyOn(emailWorker, "sendTempPasswordNow");
      const logSpy = vi.spyOn(console, "log");
      const resendFail = await request(app)
        .post(`/api/users/${inviteUserId}/resend-invite`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(resendFail.status).toBe(200);
      expect(resendFail.body.data.email_status).toBe("FAILED");
      expect(resendFail.body.data.user.email_status).toBe("FAILED");
      expect(resendFail.body.data.user.password_hash).toBeUndefined();
      expect(resendFail.body.data.temporary_password).toBeUndefined();
      const firstTempPassword = emailSpy.mock.calls[0]?.[0].temporaryPassword as string;
      const dbAfterFailResend = await db.query<{ password_hash: string }>(
        `SELECT password_hash FROM users WHERE id = $1`,
        [inviteUserId],
      );
      expect(dbAfterFailResend.rows[0].password_hash).not.toBe(dbBeforeResend.rows[0].password_hash);

      // Fix email address, simulate prior lock, then resend invite -> clears lock, rotates temp password, sets SENT
      await request(app)
        .put(`/api/users/${inviteUserId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ email: "good.invite@edunet.org" });
      await db.query(`UPDATE users SET is_locked = TRUE, failed_attempts = 5, is_first_login = FALSE WHERE id = $1`, [
        inviteUserId,
      ]);
      const resendOk = await request(app)
        .post(`/api/users/${inviteUserId}/resend-invite`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(resendOk.status).toBe(200);
      expect(resendOk.body.data.email_status).toBe("SENT");
      expect(resendOk.body.data.temporary_password).toBeUndefined();
      expect(resendOk.body.data.user).toMatchObject({
        is_locked: false,
        is_first_login: true,
        email_status: "SENT",
      });
      expect(resendOk.body.data.user.password_hash).toBeUndefined();
      expect(emailSpy).toHaveBeenLastCalledWith(
        expect.objectContaining({
          userId: inviteUserId,
          email: "good.invite@edunet.org",
          isResend: true,
          temporaryPassword: expect.any(String),
        }),
      );
      const issuedTempPassword = emailSpy.mock.calls[1]?.[0].temporaryPassword as string;
      expect(issuedTempPassword).not.toBe(firstTempPassword);
      expect(JSON.stringify(resendOk.body)).not.toContain(issuedTempPassword);
      for (const args of logSpy.mock.calls) {
        expect(args.join(" ")).not.toContain(firstTempPassword);
        expect(args.join(" ")).not.toContain(issuedTempPassword);
      }
      emailSpy.mockRestore();
      logSpy.mockRestore();

      const oldTempLogin = await request(app)
        .post("/api/auth/login")
        .send({ role: "TRAINER", email: "good.invite@edunet.org", password: firstTempPassword });
      expect(oldTempLogin.status).toBe(401);

      const tempLogin = await request(app)
        .post("/api/auth/login")
        .send({ role: "TRAINER", email: "good.invite@edunet.org", password: issuedTempPassword });
      expect(tempLogin.status).toBe(200);
      expect(tempLogin.body.data.user.is_first_login).toBe(true);

      const badResendId = await request(app)
        .post("/api/users/bad-id/resend-invite")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(badResendId.status).toBe(400);

      const resendMissing = await request(app)
        .post("/api/users/999999/resend-invite")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(resendMissing.status).toBe(404);
      expect(resendMissing.body.error_code).toBe("NOT_FOUND");

      // Deactivating a user with an active JWT immediately blocks both existing sessions and new logins while keeping records
      const badDeact = await request(app)
        .patch("/api/users/bad-id/deactivate")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(badDeact.status).toBe(400);

      const missingDeact = await request(app)
        .patch("/api/users/999999/deactivate")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(missingDeact.status).toBe(404);

      const stuWithHistory = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Deactivate Session Stu",
          email: "deact.session@edunet.org",
          phone: "9844440003",
          role: "STUDENT",
          year: 3,
          branch: "Computer Science",
          gender: "FEMALE",
        });
      const stuHistId = stuWithHistory.body.data.id as number;
      await db.query(
        `UPDATE users SET is_first_login = FALSE, password_hash = (SELECT password_hash FROM users WHERE id = $1) WHERE id = $2`,
        [studentAId, stuHistId],
      );
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [closedBatchId, stuHistId]);
      const histLogin = await request(app)
        .post("/api/auth/login")
        .send({ role: "STUDENT", email: "deact.session@edunet.org", password: "Student@123" });
      const histToken = histLogin.body.data.token as string;

      const deactHist = await request(app)
        .patch(`/api/users/${stuHistId}/deactivate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(deactHist.status).toBe(200);
      expect(deactHist.body.data.is_active).toBe(false);

      // Existing JWT immediately rejected & login blocked
      const blockedJwt = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${histToken}`);
      expect(blockedJwt.status).toBe(403);
      expect(blockedJwt.body.error_code).toBe("AUTH_ACCOUNT_INACTIVE");

      const blockedLogin = await request(app)
        .post("/api/auth/login")
        .send({ role: "STUDENT", email: "deact.session@edunet.org", password: "Student@123" });
      expect(blockedLogin.status).toBe(403);
      expect(blockedLogin.body.error_code).toBe("AUTH_ACCOUNT_INACTIVE");

      // Record & enrollment history preserved in directory (`is_active=false` + `GET /api/users/:id`)
      const deactivatedGet = await request(app)
        .get(`/api/users/${stuHistId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(deactivatedGet.status).toBe(200);
      expect(deactivatedGet.body.data).toMatchObject({
        id: stuHistId,
        is_active: false,
        batch_count: 1,
      });

      await db.query(`DELETE FROM batch_enrollments WHERE student_id = $1`, [stuHistId]);
      await db.query(`DELETE FROM users WHERE id IN ($1, $2)`, [inviteUserId, stuHistId]);
    });

    it("supports batch enrollment/assignment on create & edit, activate/deactivate, and deleting inactive users", async () => {
      const origBatch = await db.query<{ trainer_id: number; batch_code: string }>(
        `SELECT trainer_id, batch_code FROM batches WHERE id = $1`,
        [batchId],
      );
      const origTrainerId = origBatch.rows[0].trainer_id;
      const origBatchCode = origBatch.rows[0].batch_code;

      const createStuRes = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Batch Stu",
          email: "batch.stu@edunet.org",
          phone: "9844440091",
          role: "STUDENT",
          year: 3,
          branch: "Computer Science",
          gender: "MALE",
          batch_ids: [batchId],
        });
      expect(createStuRes.status).toBe(201);
      const stuId = createStuRes.body.data.id as number;
      expect(createStuRes.body.data.batch_ids).toEqual([batchId]);
      expect(createStuRes.body.data.batch_summary).toBe(origBatchCode);

      const moveStuRes = await request(app)
        .put(`/api/users/${stuId}`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Batch Stu Updated",
          batch_ids: [closedBatchId],
        });
      expect(moveStuRes.status).toBe(200);
      expect(moveStuRes.body.data.batch_ids).toEqual([closedBatchId]);

      // Delete blocked while active
      const delActiveRes = await request(app)
        .delete(`/api/users/${stuId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delActiveRes.status).toBe(409);
      expect(delActiveRes.body.error_code).toBe("USER_ACTIVE");

      // Deactivate -> Activate -> Deactivate -> Delete succeeds
      expect(
        (await request(app).patch(`/api/users/${stuId}/deactivate`).set("Authorization", `Bearer ${adminToken}`))
          .body.data.is_active,
      ).toBe(false);
      const reactRes = await request(app)
        .patch(`/api/users/${stuId}/activate`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(reactRes.status).toBe(200);
      expect(reactRes.body.data.is_active).toBe(true);
      await request(app).patch(`/api/users/${stuId}/deactivate`).set("Authorization", `Bearer ${adminToken}`);
      const delRes = await request(app)
        .delete(`/api/users/${stuId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delRes.status).toBe(200);
      expect(delRes.body.data).toMatchObject({ deleted: true, id: stuId });

      // Trainer optional batch assignment & delete guard
      const createTrainerRes = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Batch Trainer",
          email: "batch.trainer@edunet.org",
          phone: "9844440092",
          role: "TRAINER",
          batch_ids: [batchId],
        });
      expect(createTrainerRes.status).toBe(201);
      const newTrainerId = createTrainerRes.body.data.id as number;
      expect(createTrainerRes.body.data.batch_ids).toEqual([batchId]);
      expect(createTrainerRes.body.data.batch_summary).toBe(origBatchCode);

      await request(app).patch(`/api/users/${newTrainerId}/deactivate`).set("Authorization", `Bearer ${adminToken}`);
      const delTrainerBlocked = await request(app)
        .delete(`/api/users/${newTrainerId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delTrainerBlocked.status).toBe(409);
      expect(delTrainerBlocked.body.error_code).toBe("USER_IN_USE");

      // Restore original trainer and delete temporary trainer
      await db.query(`UPDATE batches SET trainer_id = $1 WHERE id = $2`, [origTrainerId, batchId]);
      const delTrainerOk = await request(app)
        .delete(`/api/users/${newTrainerId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(delTrainerOk.status).toBe(200);
    });

    it("tracks invitation email_status (PENDING -> SENT / FAILED) accurately across queued imports, directory filters, and repeated attempts", async () => {
      const enqueueSpy = vi.spyOn(emailWorker, "enqueueTempPassword");

      const csv = [
        "full_name,email,phone,year,branch,gender",
        "Track Queued Ok,track.ok@edunet.org,9844440011,2,Computer Science,Female",
        "Track Queued Fail,track.fail@fail.example,9844440012,2,Computer Science,Female",
      ].join("\n");

      let okUserId: number | undefined;
      let failUserId: number | undefined;
      try {
        const impRes = await request(app)
          .post(`/api/batches/${batchId}/import-students`)
          .set("Authorization", `Bearer ${adminToken}`)
          .attach("file", Buffer.from(csv, "utf8"), { filename: "track.csv", contentType: "text/csv" });
        expect(impRes.status).toBe(201);
        expect(impRes.body.data.imported).toBe(2);
        expect(enqueueSpy).toHaveBeenCalledTimes(2);
        enqueueSpy.mockRestore();

        // Wait for queued worker jobs to finish and verify SENT / FAILED states in DB and retrieval APIs
        await emailWorker.flush();

        const okUserRow = (
          await db.query<{ id: number }>(`SELECT id FROM users WHERE LOWER(email) = 'track.ok@edunet.org'`)
        ).rows[0];
        const failUserRow = (
          await db.query<{ id: number }>(`SELECT id FROM users WHERE LOWER(email) = 'track.fail@fail.example'`)
        ).rows[0];
        okUserId = okUserRow.id;
        failUserId = failUserRow.id;

        const okDetails = await request(app)
          .get(`/api/users/${okUserId}`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(okDetails.status).toBe(200);
        expect(okDetails.body.data).toMatchObject({
          id: okUserId,
          full_name: "Track Queued Ok",
          email: "track.ok@edunet.org",
          phone: "9844440011",
          role: "STUDENT",
          is_active: true,
          email_status: "SENT",
        });

        const failList = await request(app)
          .get("/api/users?email_status=FAILED&q=track.fail")
          .set("Authorization", `Bearer ${adminToken}`);
        expect(failList.status).toBe(200);
        expect(failList.body.data.items).toEqual([
          expect.objectContaining({
            id: failUserId,
            full_name: "Track Queued Fail",
            email_status: "FAILED",
          }),
        ]);

        // Verify PENDING status is tracked without overwriting other user fields and filterable via GET /api/users
        await emailWorker.updateEmailStatus(okUserId, "PENDING");
        const pendingList = await request(app)
          .get("/api/users?email_status=PENDING&q=track.ok")
          .set("Authorization", `Bearer ${adminToken}`);
        expect(pendingList.status).toBe(200);
        expect(pendingList.body.data.items).toEqual([
          expect.objectContaining({
            id: okUserId,
            full_name: "Track Queued Ok",
            email: "track.ok@edunet.org",
            phone: "9844440011",
            role: "STUDENT",
            is_active: true,
            email_status: "PENDING",
          }),
        ]);

        // Processing queued job transitions PENDING -> SENT without changing unrelated user fields
        emailWorker.enqueueTempPassword({
          userId: okUserId,
          email: "track.ok@edunet.org",
          fullName: "Track Queued Ok",
          temporaryPassword: "Tmp#Password123",
          isResend: false,
        });
        await emailWorker.flush();
        const afterQueuedOk = await request(app)
          .get(`/api/users/${okUserId}`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(afterQueuedOk.body.data).toMatchObject({
          full_name: "Track Queued Ok",
          phone: "9844440011",
          email_status: "SENT",
        });

        // Repeated attempt: FAILED -> SENT -> FAILED reflects latest attempt without clobbering unrelated fields
        await request(app)
          .put(`/api/users/${failUserId}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ email: "track.recovered@edunet.org" });
        await request(app)
          .post(`/api/users/${failUserId}/resend-invite`)
          .set("Authorization", `Bearer ${adminToken}`);
        const recoveredDetails = await request(app)
          .get(`/api/users/${failUserId}`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(recoveredDetails.body.data).toMatchObject({
          full_name: "Track Queued Fail",
          phone: "9844440012",
          email_status: "SENT",
        });

        await request(app)
          .put(`/api/users/${failUserId}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ email: "track.brokenagain@fail.example" });
        await request(app)
          .post(`/api/users/${failUserId}/resend-invite`)
          .set("Authorization", `Bearer ${adminToken}`);
        const brokenAgainDetails = await request(app)
          .get(`/api/users/${failUserId}`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(brokenAgainDetails.body.data).toMatchObject({
          full_name: "Track Queued Fail",
          phone: "9844440012",
          email_status: "FAILED",
        });

        const createTpl = buildUserInvitationEmail({
          fullName: "Asha <Student>",
          email: "asha@edunet.org",
          temporaryPassword: "Tmp#Password123",
          isResend: false,
          batchCode: "BATCH-01",
          loginUrl: "https://lms.edunet.org/login",
        });
        expect(createTpl.subject).toContain("Welcome to Edunet Unified LMS");
        expect(createTpl.text).toContain("BATCH-01");
        expect(createTpl.text).toContain("https://lms.edunet.org/login");
        expect(createTpl.text).toContain("Tmp#Password123");
        expect(createTpl.text).toContain("required to change this temporary password");
        expect(createTpl.html).toContain("Asha &lt;Student&gt;");
        expect(createTpl.html).toContain("Sign in to Edunet Unified LMS");

        const resendTpl = buildUserInvitationEmail({
          fullName: "Asha",
          email: "asha@edunet.org",
          temporaryPassword: "New#Password456",
          isResend: true,
        });
        expect(resendTpl.subject).toContain("new Edunet Unified LMS temporary password");
        expect(resendTpl.text).toContain("previous password is no longer valid");
        expect(resendTpl.text).toContain("New#Password456");

        // Delayed older attempt must NOT overwrite the newer invitation status
        const oldAttempt = emailWorker.beginAttempt(failUserId);
        // Newer resend succeeds for recovered email
        await request(app)
          .put(`/api/users/${failUserId}`)
          .set("Authorization", `Bearer ${adminToken}`)
          .send({ email: "track.recovered2@edunet.org" });
        const latestResend = await request(app)
          .post(`/api/users/${failUserId}/resend-invite`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(latestResend.status).toBe(200);
        expect(latestResend.body.data.email_status).toBe("SENT");

        // Older delayed attempt finishes later with FAILED domain, but must NOT overwrite newer SENT status
        await emailWorker.sendTempPasswordNow({
          userId: failUserId,
          email: "track.brokenagain@fail.example",
          fullName: "Track Queued Fail",
          temporaryPassword: "Stale#Password1",
          isResend: false,
          attemptToken: oldAttempt,
        });
        const afterStaleAttempt = await request(app)
          .get(`/api/users/${failUserId}`)
          .set("Authorization", `Bearer ${adminToken}`);
        expect(afterStaleAttempt.status).toBe(200);
        expect(afterStaleAttempt.body.data.email_status).toBe("SENT");
      } finally {
        enqueueSpy.mockRestore();
        await emailWorker.flush();
        const ids = [okUserId, failUserId].filter((x): x is number => x != null);
        if (ids.length > 0) {
          await db.query(`DELETE FROM batch_enrollments WHERE student_id = ANY($1::int[])`, [ids]);
          await db.query(`DELETE FROM users WHERE id = ANY($1::int[])`, [ids]);
        }
      }
    });

    it("supports Browse by Program: institution_count on GET /api/programs, program_id batch filter, GET /api/batches/:id/roster, and ?batch_id= user filter", async () => {
      const progsRes = await request(app)
        .get("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(progsRes.status).toBe(200);
      const prog = progsRes.body.data.find((p: { id: number }) => p.id === programId);
      expect(prog.batch_count).toBeGreaterThanOrEqual(3);
      expect(prog.institution_count).toBe(1);

      const progBatchesRes = await request(app)
        .get(`/api/batches?program_id=${programId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(progBatchesRes.status).toBe(200);
      expect(progBatchesRes.body.data.length).toBeGreaterThanOrEqual(3);
      expect(progBatchesRes.body.data.every((b: { program_id: number }) => b.program_id === programId)).toBe(true);

      const rosterRes = await request(app)
        .get(`/api/batches/${batchId}/roster`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(rosterRes.status).toBe(200);
      expect(rosterRes.body.data.batch.id).toBe(batchId);
      expect(rosterRes.body.data.trainers.map((t: { id: number }) => t.id)).toEqual([trainerAId]);
      expect(rosterRes.body.data.students.map((s: { id: number }) => s.id)).toEqual(
        expect.arrayContaining([studentAId, studentBId]),
      );
      expect(
        [...rosterRes.body.data.trainers, ...rosterRes.body.data.students].some(
          (u: { role: string; password_hash?: string }) => u.role === "SUPER_ADMIN" || u.password_hash !== undefined,
        ),
      ).toBe(false);

      const rosterMissing = await request(app)
        .get("/api/batches/999999/roster")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(rosterMissing.status).toBe(404);

      const rosterForbidden = await request(app)
        .get(`/api/batches/${batchId}/roster`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(rosterForbidden.status).toBe(403);

      const byBatchUsers = await request(app)
        .get(`/api/users?batch_id=${batchId}`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(byBatchUsers.status).toBe(200);
      expect(byBatchUsers.body.data.items.some((u: { role: string }) => u.role === "SUPER_ADMIN")).toBe(false);
      expect(byBatchUsers.body.data.items.map((u: { id: number }) => u.id)).toEqual(
        expect.arrayContaining([trainerAId, studentAId, studentBId]),
      );
    });
  });

  describe("CSV Student Import v2 (ELAM-136/137)", () => {
    it("rejects header-only, empty, unsupported, malformed CSV files and invalid batch IDs", async () => {
      const headerOnly = "full_name,email,phone,year,branch,gender\n";
      const resHeaderOnly = await request(app)
        .post(`/api/batches/${batchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(headerOnly, "utf8"), { filename: "empty_rows.csv", contentType: "text/csv" });
      expect(resHeaderOnly.status).toBe(400);
      expect(resHeaderOnly.body.error_code).toBe("CSV_EMPTY");

      const badExt = await request(app)
        .post(`/api/batches/${batchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(headerOnly, "utf8"), { filename: "students.txt", contentType: "text/plain" });
      expect(badExt.status).toBe(400);
      expect(badExt.body.error_code).toBe("INVALID_FILE_TYPE");

      const malformedCsv =
        'full_name,email,phone,year,branch,gender\n"Unclosed,alice@test.edu,9811111111,2,CS,Female\n';
      const malformedRes = await request(app)
        .post(`/api/batches/${batchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(malformedCsv, "utf8"), { filename: "malformed.csv", contentType: "text/csv" });
      expect(malformedRes.status).toBe(400);
      expect(malformedRes.body.error_code).toBe("VALIDATION_ERROR");

      const noFile = await request(app)
        .post(`/api/batches/${batchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(noFile.status).toBe(400);
      expect(noFile.body.error_code).toBe("VALIDATION_ERROR");

      const badBatchId = await request(app)
        .post("/api/batches/not-an-id/import-students")
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(headerOnly, "utf8"), { filename: "x.csv", contentType: "text/csv" });
      expect(badBatchId.status).toBe(400);
      expect(badBatchId.body.error_code).toBe("VALIDATION_ERROR");

      const missingBatch = await request(app)
        .post("/api/batches/999999/import-students")
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(headerOnly, "utf8"), { filename: "x.csv", contentType: "text/csv" });
      expect(missingBatch.status).toBe(404);
      expect(missingBatch.body.error_code).toBe("NOT_FOUND");
    });

    it("returns structured rows[], imported, rejected, duplicates counts and serves error CSV without .csv suffix", async () => {
      const csv = [
        "full_name,email,phone,year,branch,gender",
        "Csv Valid One,csv.valid1@edunet.org,9822223301,2,Computer Science,Female",
        "Csv Dup Inside,csv.valid1@edunet.org,9822223302,2,Computer Science,Female",
        "Csv Inelig First,csv.inelig@edunet.org,9822223309,1,Computer Science,Male",
        "Csv Dup Phone File,csv.dupphonefile@edunet.org,9822223309,2,Computer Science,Female",
        "Csv Dup Phone DB,csv.dupphonedb@edunet.org,9822045512,2,Computer Science,Female",
        "Csv Multi Bad,not-an-email,123,5,Computer Science,UnknownGender",
      ].join("\n");

      const res = await request(app)
        .post(`/api/batches/${batchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(csv, "utf8"), { filename: "v2.csv", contentType: "text/csv" });
      expect(res.status).toBe(201);
      expect(res.body.data.total_rows).toBe(6);
      expect(res.body.data.imported).toBe(1);
      expect(res.body.data.duplicates).toBe(3);
      expect(res.body.data.rejected).toBe(2);
      expect(res.body.data.rows).toEqual([
        expect.objectContaining({ row: 2, status: "IMPORTED", errors: [] }),
        expect.objectContaining({ row: 3, status: "DUPLICATE", errors: ["Duplicate email in CSV file"] }),
        expect.objectContaining({ row: 4, status: "REJECTED" }),
        expect.objectContaining({ row: 5, status: "DUPLICATE", errors: ["Duplicate phone in CSV file"] }),
        expect.objectContaining({ row: 6, status: "DUPLICATE", errors: ["Duplicate phone already exists"] }),
        expect.objectContaining({
          row: 7,
          status: "REJECTED",
          errors: [
            "Invalid email format",
            "Invalid phone (must be 10 digits)",
            "Invalid year: 5",
            "Invalid gender: UnknownGender",
          ],
        }),
      ]);
      expect(res.body.data.errors.find((e: { row: number }) => e.row === 7)?.fields).toEqual([
        "email",
        "phone",
        "year",
        "gender",
      ]);

      const noExtUrl = (res.body.data.error_csv_url as string).replace(/\.csv$/, "");
      const dlRes = await request(app)
        .get(noExtUrl)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(dlRes.status).toBe(200);
      expect(dlRes.text).toContain("Duplicate email");

      // Clean up extra imported enrollment so attendance assertions below stay exact
      await db.query(`DELETE FROM users WHERE LOWER(email) = 'csv.valid1@edunet.org'`);
      await emailWorker.flush();
    });

    it("enforces program gender, year, and branch eligibility criteria including FEMALE-only restriction", async () => {
      const fProg = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Women in Green Tech",
          sponsor: "Shell",
          eligibility_years: [2, 3],
          eligibility_branches: ["Computer Science"],
          eligibility_gender: "FEMALE",
          min_attendance_pct: 75,
          pass_pct: 60,
          project_mode: "SOLO",
          max_team_size: 1,
        });
      const fProgId = fProg.body.data.id as number;
      const fBatch = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: fProgId,
          institution_id: institutionId,
          course_id: publishedCourseId,
          trainer_id: trainerAId,
          start_date: "2026-05-01",
          end_date: "2026-07-01",
        });
      const fBatchId = fBatch.body.data.id as number;

      const csv = [
        "full_name,email,phone,year,branch,gender",
        "Eligible Woman,women.ok@edunet.org,9833330001,2,Computer Science,Female",
        "Ineligible Male,male.rej@edunet.org,9833330002,2,Computer Science,Male",
        "Ineligible Other,other.rej@edunet.org,9833330003,2,Computer Science,Other",
        "Multi Elig Fail,multi.rej@edunet.org,9833330004,1,Mechanical,Male",
      ].join("\n");

      const res = await request(app)
        .post(`/api/batches/${fBatchId}/import-students`)
        .set("Authorization", `Bearer ${adminToken}`)
        .attach("file", Buffer.from(csv, "utf8"), { filename: "female_only.csv", contentType: "text/csv" });
      expect(res.status).toBe(201);
      expect(res.body.data.total_rows).toBe(4);
      expect(res.body.data.imported).toBe(1);
      expect(res.body.data.rejected).toBe(3);
      expect(res.body.data.rows).toEqual([
        expect.objectContaining({ row: 2, status: "IMPORTED", errors: [] }),
        expect.objectContaining({ row: 3, status: "REJECTED", errors: ["Not eligible: gender MALE (program needs FEMALE)"] }),
        expect.objectContaining({ row: 4, status: "REJECTED", errors: ["Not eligible: gender OTHER (program needs FEMALE)"] }),
        expect.objectContaining({
          row: 5,
          status: "REJECTED",
          errors: [
            "Not eligible: year 1 (program needs 2, 3)",
            "Not eligible: branch Mechanical",
            "Not eligible: gender MALE (program needs FEMALE)",
          ],
        }),
      ]);

      const errCsv = await request(app)
        .get(res.body.data.error_csv_url)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(errCsv.status).toBe(200);
      expect(errCsv.text).toContain("Not eligible: gender MALE (program needs FEMALE)");

      await emailWorker.flush();

      // Verify valid imported student is enrolled in fBatchId, has hashed temp password, is_first_login=true, and SENT email_status
      const enrolledRes = await request(app)
        .get(`/api/batches/${fBatchId}/students`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(enrolledRes.status).toBe(200);
      expect(enrolledRes.body.data).toHaveLength(1);
      expect(enrolledRes.body.data[0]).toMatchObject({
        email: "women.ok@edunet.org",
        email_status: "SENT",
      });
      const dbUser = await db.query<{ password_hash: string; is_first_login: boolean; email_status: string }>(
        `SELECT password_hash, is_first_login, email_status FROM users WHERE LOWER(email) = 'women.ok@edunet.org'`,
      );
      expect(dbUser.rows[0].is_first_login).toBe(true);
      expect(dbUser.rows[0].email_status).toBe("SENT");
      expect(dbUser.rows[0].password_hash).toMatch(/^\$2[aby]\$/);

      await db.query(`DELETE FROM users WHERE LOWER(email) = 'women.ok@edunet.org'`);
      await db.query(`DELETE FROM import_jobs WHERE batch_id = $1`, [fBatchId]);
      await db.query(`DELETE FROM batches WHERE id = $1`, [fBatchId]);
      await db.query(`DELETE FROM programs WHERE id = $1`, [fProgId]);
    });
  });

  describe("Epic 3 — Trainer Dashboard, Attendance & Question Bank", () => {
    let session1Id: number;
    let session2Id: number;

    it("returns trainer batches & summary and enforces RBAC + cross-trainer isolation", async () => {
      const sumRes = await request(app)
        .get("/api/trainer/dashboard/summary")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(sumRes.status).toBe(200);
      expect(sumRes.body.data).toEqual({
        total_batches: 3,
        active_batches: 2,
        closed_batches: 1,
        total_students: 2,
      });

      // Trainer without assigned batches receives zero values
      const trainerBSumRes = await request(app)
        .get("/api/trainer/dashboard/summary")
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(trainerBSumRes.status).toBe(200);
      expect(trainerBSumRes.body).toEqual({
        success: true,
        data: {
          total_batches: 0,
          active_batches: 0,
          closed_batches: 0,
          total_students: 0,
        },
      });

      // Unauthenticated and non-trainer requests rejected on summary endpoint
      const unauthSumRes = await request(app).get("/api/trainer/dashboard/summary");
      expect(unauthSumRes.status).toBe(401);
      expect(unauthSumRes.body.error_code).toBe("UNAUTHORIZED");

      const adminSumRes = await request(app)
        .get("/api/trainer/dashboard/summary")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminSumRes.status).toBe(403);
      expect(adminSumRes.body.error_code).toBe("FORBIDDEN");

      const stuSumRes = await request(app)
        .get("/api/trainer/dashboard/summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(stuSumRes.status).toBe(403);
      expect(stuSumRes.body.error_code).toBe("FORBIDDEN");

      const listRes = await request(app)
        .get("/api/trainer/batches")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.success).toBe(true);
      const ownedBatch = listRes.body.data.find((b: { id: number }) => b.id === batchId);
      expect(ownedBatch).toMatchObject({
        id: batchId,
        batch_code: expect.any(String),
        program_id: programId,
        program_name: "Epic3 Green Tech",
        institution_id: institutionId,
        institution_name: "Epic3 Institute",
        course_id: publishedCourseId,
        course_title: "Epic3 Course",
        status: "ACTIVE",
        student_count: 2,
      });

      // Trainer with no assigned batches receives an empty list
      const trainerBList = await request(app)
        .get("/api/trainer/batches")
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(trainerBList.status).toBe(200);
      expect(trainerBList.body).toEqual({ success: true, data: [] });

      // Unauthenticated request rejected with standard error format
      const unauthRes = await request(app).get("/api/trainer/batches");
      expect(unauthRes.status).toBe(401);
      expect(unauthRes.body).toMatchObject({
        success: false,
        error_code: "UNAUTHORIZED",
        message: expect.any(String),
        details: expect.any(Object),
      });

      // Non-trainer roles (STUDENT and SUPER_ADMIN) forbidden
      const adminForbidden = await request(app)
        .get("/api/trainer/batches")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminForbidden.status).toBe(403);
      expect(adminForbidden.body.error_code).toBe("FORBIDDEN");

      const stuForbidden = await request(app)
        .get("/api/trainer/batches")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(stuForbidden.status).toBe(403);
      expect(stuForbidden.body.error_code).toBe("FORBIDDEN");

      // Query parameter manipulation (?trainer_id=...) is ignored; identity comes from JWT only
      const spoofList = await request(app)
        .get(`/api/trainer/batches?trainer_id=${trainerAId}`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(spoofList.status).toBe(200);
      expect(spoofList.body.data).toEqual([]);

      const spoofSummary = await request(app)
        .get(`/api/trainer/dashboard/summary?trainer_id=${trainerAId}`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(spoofSummary.status).toBe(200);
      expect(spoofSummary.body.data).toEqual({
        total_batches: 0,
        active_batches: 0,
        closed_batches: 0,
        total_students: 0,
      });

      // Trainer B blocked from accessing Trainer A's batch details & Epic 3 batch sub-resources
      const crossBatchDetail = await request(app)
        .get(`/api/batches/${batchId}`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(crossBatchDetail.status).toBe(403);
      expect(crossBatchDetail.body.error_code).toBe("FORBIDDEN");

      const crossTrainer = await request(app)
        .get(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(crossTrainer.status).toBe(403);
      expect(crossTrainer.body.error_code).toBe("BATCH_ACCESS_DENIED");

      const crossSummary = await request(app)
        .get(`/api/batches/${batchId}/attendance-summary`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(crossSummary.status).toBe(403);
      expect(crossSummary.body.error_code).toBe("BATCH_ACCESS_DENIED");

      const crossQuestions = await request(app)
        .get(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(crossQuestions.status).toBe(403);
      expect(crossQuestions.body.error_code).toBe("BATCH_ACCESS_DENIED");
    });

    it("maintains strict mutual batch isolation and excludes soft-removed enrollments from counts", async () => {
      const trainerBRow = await db.query<{ id: number }>(
        `SELECT id FROM users WHERE LOWER(email) = 'kiran.trainer@edunet.org'`,
      );
      const trainerBId = trainerBRow.rows[0].id;

      const bRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourseId,
          trainer_id: trainerBId,
          start_date: "2025-07-01",
          end_date: "2025-09-30",
        });
      expect(bRes.status).toBe(201);
      const trainerBBatchId = bRes.body.data.id as number;
      await db.query(`UPDATE batches SET status = 'CLOSED' WHERE id = $1`, [trainerBBatchId]);

      // One active enrollment + one soft-removed enrollment
      await db.query(
        `INSERT INTO batch_enrollments (batch_id, student_id, removed_at)
         VALUES ($1, $2, NULL), ($1, $3, NOW())`,
        [trainerBBatchId, studentAId, studentBId],
      );

      const bList = await request(app)
        .get("/api/trainer/batches")
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(bList.status).toBe(200);
      expect(bList.body.data).toHaveLength(1);
      expect(bList.body.data[0]).toMatchObject({
        id: trainerBBatchId,
        status: "CLOSED",
        student_count: 1,
      });

      const bSum = await request(app)
        .get("/api/trainer/dashboard/summary")
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(bSum.status).toBe(200);
      expect(bSum.body.data).toEqual({
        total_batches: 1,
        active_batches: 0,
        closed_batches: 1,
        total_students: 1,
      });

      // Trainer A never sees Trainer B's batch or students
      const aList = await request(app)
        .get("/api/trainer/batches")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(aList.status).toBe(200);
      expect(aList.body.data.some((b: { id: number }) => b.id === trainerBBatchId)).toBe(false);

      // Clean up temporary Trainer B batch
      await db.query(`DELETE FROM batch_enrollments WHERE batch_id = $1`, [trainerBBatchId]);
      await db.query(`DELETE FROM batches WHERE id = $1`, [trainerBBatchId]);
    });

    it("creates sessions, blocks future/duplicate/closed dates, saves attendance, and calculates summary & flags", async () => {
      const beforeStartRes = await request(app)
        .post(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-01-09", topic: "Before batch start" });
      expect(beforeStartRes.status).toBe(400);
      expect(beforeStartRes.body.error_code).toBe("VALIDATION_ERROR");
      expect(beforeStartRes.body.details.fields.date).toBeDefined();

      const futureRes = await request(app)
        .post(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2099-01-01", topic: "Future session" });
      expect(futureRes.status).toBe(400);
      expect(futureRes.body.error_code).toBe("VALIDATION_ERROR");
      expect(futureRes.body.details.fields.date).toBeDefined();

      const invalidDateRes = await request(app)
        .post(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-02-30", topic: "Impossible date" });
      expect(invalidDateRes.status).toBe(400);
      expect(invalidDateRes.body.error_code).toBe("VALIDATION_ERROR");

      const badSessPut = await request(app)
        .put("/api/attendance-sessions/bad-id")
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: studentAId, status: "PRESENT" }] });
      expect(badSessPut.status).toBe(400);
      expect(badSessPut.body.error_code).toBe("VALIDATION_ERROR");

      const closedRes = await request(app)
        .post(`/api/batches/${closedBatchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2025-10-01", topic: "Closed batch session" });
      expect(closedRes.status).toBe(409);
      expect(closedRes.body.error_code).toBe("BATCH_CLOSED");

      const s1Res = await request(app)
        .post(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-01-12", time: "10:30", topic: "Green Tech Intro" });
      expect(s1Res.status).toBe(201);
      expect(s1Res.body.data.time).toBe("10:30");
      session1Id = s1Res.body.data.id;

      // Duplicate date returns DUPLICATE_SESSION + session_id
      const dupRes = await request(app)
        .post(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-01-12", topic: "Duplicate topic" });
      expect(dupRes.status).toBe(409);
      expect(dupRes.body.error_code).toBe("DUPLICATE_SESSION");
      expect(dupRes.body.details.session_id).toBe(session1Id);

      const s2Res = await request(app)
        .post(`/api/batches/${batchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-01-13", topic: "Solar Basics" });
      expect(s2Res.status).toBe(201);
      session2Id = s2Res.body.data.id;

      // Unauthenticated, non-trainer, missing session, and cross-trainer blocked on session detail
      const unauthSess = await request(app).get(`/api/attendance-sessions/${session1Id}`);
      expect(unauthSess.status).toBe(401);
      expect(unauthSess.body.error_code).toBe("UNAUTHORIZED");

      const stuSess = await request(app)
        .get(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(stuSess.status).toBe(403);
      expect(stuSess.body.error_code).toBe("FORBIDDEN");

      const missingSess = await request(app)
        .get("/api/attendance-sessions/999999")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(missingSess.status).toBe(404);
      expect(missingSess.body.error_code).toBe("SESSION_NOT_FOUND");

      const crossSess = await request(app)
        .get(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(crossSess.status).toBe(403);
      expect(crossSess.body.error_code).toBe("BATCH_ACCESS_DENIED");

      // Before saving marks: returns topic, date, only batch's enrolled students with status: null
      const beforeSaveSess = await request(app)
        .get(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(beforeSaveSess.status).toBe(200);
      expect(beforeSaveSess.body.data).toMatchObject({
        id: session1Id,
        batch_id: batchId,
        date: "2026-01-12",
        topic: "Green Tech Intro",
      });
      expect(beforeSaveSess.body.data.students).toHaveLength(2);
      expect(beforeSaveSess.body.data.students.every((s: { status: string | null }) => s.status === null)).toBe(true);

      // Session 1: studentA PRESENT, studentB ABSENT
      const save1 = await request(app)
        .put(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          records: [
            { student_id: studentAId, status: "PRESENT" },
            { student_id: studentBId, status: "ABSENT" },
          ],
        });
      expect(save1.status).toBe(200);
      expect(save1.body.data.students).toHaveLength(2);

      // Re-fetching session detail returns recorded PRESENT / ABSENT statuses
      const afterSaveSess = await request(app)
        .get(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(afterSaveSess.status).toBe(200);
      expect(afterSaveSess.body.data.students.find((s: { student_id: number }) => s.student_id === studentAId)?.status).toBe("PRESENT");
      expect(afterSaveSess.body.data.students.find((s: { student_id: number }) => s.student_id === studentBId)?.status).toBe("ABSENT");

      // Update previously recorded statuses & deduplicate repeated student_id in payload
      const updateToPresent = await request(app)
        .put(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          records: [
            { student_id: studentAId, status: "PRESENT" },
            { student_id: studentBId, status: "PRESENT" },
            { student_id: studentBId, status: "ABSENT" },
          ],
        });
      expect(updateToPresent.status).toBe(200);
      expect(updateToPresent.body.data.students.find((s: { student_id: number }) => s.student_id === studentBId)?.status).toBe("ABSENT");
      const recCount = await db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM attendance_records WHERE session_id = $1 AND student_id = $2`,
        [session1Id, studentBId],
      );
      expect(recCount.rows[0].count).toBe(1);

      // Rejects invalid statuses, invalid batch/session IDs, non-enrolled student, and cross-trainer PUT
      const badStatus = await request(app)
        .put(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: studentAId, status: "LATE" }] });
      expect(badStatus.status).toBe(400);
      expect(badStatus.body.error_code).toBe("VALIDATION_ERROR");

      const outsiderRow = await db.query<{ id: number }>(
        `SELECT id FROM users WHERE LOWER(email) = 'outsider.student@edunet.org'`,
      );
      const nonEnrolledPut = await request(app)
        .put(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: outsiderRow.rows[0].id, status: "PRESENT" }] });
      expect(nonEnrolledPut.status).toBe(400);
      expect(nonEnrolledPut.body.error_code).toBe("VALIDATION_ERROR");

      const crossPut = await request(app)
        .put(`/api/attendance-sessions/${session1Id}`)
        .set("Authorization", `Bearer ${trainerBToken}`)
        .send({ records: [{ student_id: studentAId, status: "ABSENT" }] });
      expect(crossPut.status).toBe(403);
      expect(crossPut.body.error_code).toBe("BATCH_ACCESS_DENIED");

      const badBatchGet = await request(app)
        .get("/api/batches/not-an-id/attendance")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(badBatchGet.status).toBe(400);
      expect(badBatchGet.body.error_code).toBe("VALIDATION_ERROR");

      const missingBatchGet = await request(app)
        .get("/api/batches/999999/attendance")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(missingBatchGet.status).toBe(404);
      expect(missingBatchGet.body.error_code).toBe("NOT_FOUND");

      // Batch with no enrolled students returns empty students array cleanly
      const emptyBatchRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: publishedCourseId,
          trainer_id: trainerAId,
          start_date: "2026-04-01",
          end_date: "2026-06-01",
        });
      const emptyBatchId = emptyBatchRes.body.data.id as number;
      const emptySessCreate = await request(app)
        .post(`/api/batches/${emptyBatchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-04-02", topic: "Empty batch day 1" });
      const emptySessDetail = await request(app)
        .get(`/api/attendance-sessions/${emptySessCreate.body.data.id}`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(emptySessDetail.status).toBe(200);
      expect(emptySessDetail.body.data.students).toEqual([]);
      await db.query(`DELETE FROM attendance_sessions WHERE batch_id = $1`, [emptyBatchId]);
      await db.query(`DELETE FROM batches WHERE id = $1`, [emptyBatchId]);

      // Session 2: studentA PRESENT (studentB left unmarked => 0 present / 1 absent = 0%)
      const save2 = await request(app)
        .put(`/api/attendance-sessions/${session2Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          records: [{ student_id: studentAId, status: "PRESENT" }],
        });
      expect(save2.status).toBe(200);

      const summaryRes = await request(app)
        .get(`/api/batches/${batchId}/attendance-summary`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.data.total_sessions).toBe(2);
      expect(summaryRes.body.data.min_attendance_pct).toBe(75);
      const stuA = summaryRes.body.data.students.find((s: { student_id: number }) => s.student_id === studentAId);
      const stuB = summaryRes.body.data.students.find((s: { student_id: number }) => s.student_id === studentBId);
      expect(stuA).toMatchObject({
        present: 2,
        absent: 0,
        attendance_pct: 100,
        eligibility: "MEETS_REQUIREMENT",
        is_flagged: false,
      });
      expect(stuB).toMatchObject({
        present: 0,
        absent: 1,
        total_recorded: 1,
        attendance_pct: 0,
        eligibility: "BELOW_REQUIREMENT",
        is_flagged: true,
      });

      // Zero recorded sessions returns NOT_EVALUATED & null attendance_pct safely
      const noSessSummary = await request(app)
        .get(`/api/batches/${draftBatchId}/attendance-summary`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(noSessSummary.status).toBe(200);
      expect(noSessSummary.body.data.total_sessions).toBe(0);
      expect(noSessSummary.body.data.average_attendance_pct).toBeNull();
      expect(noSessSummary.body.data.students[0]).toMatchObject({
        student_id: studentAId,
        present: 0,
        absent: 0,
        total_recorded: 0,
        attendance_pct: null,
        eligibility: "NOT_EVALUATED",
        is_flagged: false,
      });

      // Unauthenticated, non-trainer, invalid ID, and missing batch rejected
      const unauthSummary = await request(app).get(`/api/batches/${batchId}/attendance-summary`);
      expect(unauthSummary.status).toBe(401);
      expect(unauthSummary.body.error_code).toBe("UNAUTHORIZED");

      const stuSummary = await request(app)
        .get(`/api/batches/${batchId}/attendance-summary`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(stuSummary.status).toBe(403);
      expect(stuSummary.body.error_code).toBe("FORBIDDEN");

      const badSummary = await request(app)
        .get("/api/batches/bad-id/attendance-summary")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(badSummary.status).toBe(400);
      expect(badSummary.body.error_code).toBe("VALIDATION_ERROR");

      const missingSummary = await request(app)
        .get("/api/batches/999999/attendance-summary")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(missingSummary.status).toBe(404);
      expect(missingSummary.body.error_code).toBe("NOT_FOUND");
    });

    it("evaluates attendance at exact program min_attendance_pct threshold and updates dynamically on record edits", async () => {
      const threshProg = await request(app)
        .post("/api/programs")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Threshold 50 Program",
          sponsor: "Test",
          eligibility_years: [3],
          eligibility_branches: ["Computer Science"],
          min_attendance_pct: 50,
          pass_pct: 60,
          project_mode: "SOLO",
          max_team_size: 1,
        });
      const tpId = threshProg.body.data.id as number;
      const tbRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: tpId,
          institution_id: institutionId,
          course_id: publishedCourseId,
          trainer_id: trainerAId,
          start_date: "2026-04-01",
          end_date: "2026-06-01",
        });
      const tbId = tbRes.body.data.id as number;
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [tbId, studentAId]);

      const ts1 = await request(app)
        .post(`/api/batches/${tbId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-04-05", topic: "Day 1" });
      const ts2 = await request(app)
        .post(`/api/batches/${tbId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-04-06", topic: "Day 2" });

      // 1 present + 1 absent = 50% (exactly at min_attendance_pct=50 -> MEETS_REQUIREMENT)
      await request(app)
        .put(`/api/attendance-sessions/${ts1.body.data.id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: studentAId, status: "PRESENT" }] });
      await request(app)
        .put(`/api/attendance-sessions/${ts2.body.data.id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: studentAId, status: "ABSENT" }] });

      const atThreshold = await request(app)
        .get(`/api/batches/${tbId}/attendance-summary`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(atThreshold.status).toBe(200);
      expect(atThreshold.body.data.min_attendance_pct).toBe(50);
      expect(atThreshold.body.data.students[0]).toMatchObject({
        attendance_pct: 50,
        eligibility: "MEETS_REQUIREMENT",
        is_flagged: false,
      });

      // Update Day 1 to ABSENT -> drops to 0% (< 50 -> BELOW_REQUIREMENT & flagged)
      await request(app)
        .put(`/api/attendance-sessions/${ts1.body.data.id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: studentAId, status: "ABSENT" }] });

      const belowThreshold = await request(app)
        .get(`/api/batches/${tbId}/attendance-summary`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(belowThreshold.body.data.students[0]).toMatchObject({
        attendance_pct: 0,
        eligibility: "BELOW_REQUIREMENT",
        is_flagged: true,
      });

      await db.query(`DELETE FROM attendance_sessions WHERE batch_id = $1`, [tbId]);
      await db.query(`DELETE FROM batch_enrollments WHERE batch_id = $1`, [tbId]);
      await db.query(`DELETE FROM batches WHERE id = $1`, [tbId]);
      await db.query(`DELETE FROM programs WHERE id = $1`, [tpId]);
    });

    it("lists and creates batch-scoped questions and blocks closed batch writes", async () => {
      // Empty bank returns [] cleanly
      const emptyListQ = await request(app)
        .get(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(emptyListQ.status).toBe(200);
      expect(emptyListQ.body.data).toEqual([]);

      // Unauthenticated, non-trainer, invalid/missing batch ID, and other trainer checks
      const unauthQ = await request(app).get(`/api/batches/${batchId}/questions`);
      expect(unauthQ.status).toBe(401);

      const stuPostQ = await request(app)
        .post(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({
          question_text: "No access",
          option_a: "A",
          option_b: "B",
          option_c: "C",
          option_d: "D",
          correct_option: "A",
        });
      expect(stuPostQ.status).toBe(403);

      const adminGetQ = await request(app)
        .get(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminGetQ.status).toBe(403);

      const spoofTrainerQ = await request(app)
        .get(`/api/batches/${batchId}/questions?trainer_id=${trainerAId}`)
        .set("Authorization", `Bearer ${trainerBToken}`);
      expect(spoofTrainerQ.status).toBe(403);
      expect(spoofTrainerQ.body.error_code).toBe("BATCH_ACCESS_DENIED");

      const otherTrainerPostQ = await request(app)
        .post(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerBToken}`)
        .send({
          question_text: "Other trainer",
          option_a: "A",
          option_b: "B",
          option_c: "C",
          option_d: "D",
          correct_option: "A",
        });
      expect(otherTrainerPostQ.status).toBe(403);
      expect(otherTrainerPostQ.body.error_code).toBe("BATCH_ACCESS_DENIED");

      const badBatchQ = await request(app)
        .get("/api/batches/bad-id/questions")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(badBatchQ.status).toBe(400);

      const missingBatchQ = await request(app)
        .get("/api/batches/999999/questions")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(missingBatchQ.status).toBe(404);

      // Validation: blank question/options & invalid correct_option rejected
      const invalidQ = await request(app)
        .post(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "   ",
          option_a: "",
          option_b: "Wind",
          option_c: "Tidal",
          option_d: "Geothermal",
          correct_option: "E",
        });
      expect(invalidQ.status).toBe(400);
      expect(invalidQ.body.error_code).toBe("VALIDATION_ERROR");
      expect(invalidQ.body.details.fields).toMatchObject({
        question_text: expect.any(Array),
        option_a: expect.any(Array),
        correct_option: expect.any(Array),
      });

      const createdQ = await request(app)
        .post(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "Which renewable energy source uses photovoltaic cells?",
          option_a: "Solar",
          option_b: "Wind",
          option_c: "Tidal",
          option_d: "Geothermal",
          correct_option: "A",
        });
      expect(createdQ.status).toBe(201);
      expect(createdQ.body.data).toMatchObject({
        batch_id: batchId,
        correct_option: "A",
      });

      const listQ = await request(app)
        .get(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(listQ.status).toBe(200);
      expect(listQ.body.data).toHaveLength(1);
      expect(listQ.body.data[0].correct_option).toBe("A");

      // Duplicate MCQ options rejected (case-insensitive & trimmed)
      const dupOptCreate = await request(app)
        .post(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "Duplicate options test?",
          option_a: "Solar",
          option_b: " solar ",
          option_c: "Tidal",
          option_d: "Wind",
          correct_option: "A",
        });
      expect(dupOptCreate.status).toBe(400);
      expect(dupOptCreate.body.error_code).toBe("VALIDATION_ERROR");
      expect(dupOptCreate.body.details.fields.option_b).toBeDefined();

      // Edit existing question (PUT) succeeds and rejects duplicate options
      const q1Id = createdQ.body.data.id as number;
      const dupOptEdit = await request(app)
        .put(`/api/batches/${batchId}/questions/${q1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "Updated?",
          option_a: "Hydro",
          option_b: "Wind",
          option_c: "HYDRO",
          option_d: "Geothermal",
          correct_option: "A",
        });
      expect(dupOptEdit.status).toBe(400);
      expect(dupOptEdit.body.error_code).toBe("VALIDATION_ERROR");
      expect(dupOptEdit.body.details.fields.option_c).toBeDefined();

      const editedQ = await request(app)
        .put(`/api/batches/${batchId}/questions/${q1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "Which renewable energy source uses photovoltaic (PV) cells?",
          option_a: "Solar energy",
          option_b: "Wind",
          option_c: "Tidal",
          option_d: "Geothermal",
          correct_option: "A",
        });
      expect(editedQ.status).toBe(200);
      expect(editedQ.body.data.option_a).toBe("Solar energy");

      // Delete is blocked when question is published under a test
      const pubTestRes = await db.query<{ id: number }>(
        `INSERT INTO tests (course_id, batch_id, title, module_ids, question_count, duration_min, shuffle, status, is_published, question_ids, opens_at, closes_at)
         VALUES ($1, $2, 'Published Check Test', '[]'::jsonb, 1, 15, TRUE, 'READY', TRUE, $3::jsonb, NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 hour')
         RETURNING id`,
        [publishedCourseId, batchId, JSON.stringify([q1Id])],
      );
      const blockedDel = await request(app)
        .delete(`/api/batches/${batchId}/questions/${q1Id}`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(blockedDel.status).toBe(409);
      expect(blockedDel.body.error_code).toBe("QUESTION_IN_USE");
      await db.query(`DELETE FROM tests WHERE id = $1`, [pubTestRes.rows[0].id]);

      // Unused question can be deleted cleanly
      const spareQ = await request(app)
        .post(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "Temporary question to delete?",
          option_a: "Alpha",
          option_b: "Beta",
          option_c: "Gamma",
          option_d: "Delta",
          correct_option: "C",
        });
      expect(spareQ.status).toBe(201);
      const spareDel = await request(app)
        .delete(`/api/batches/${batchId}/questions/${spareQ.body.data.id}`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(spareDel.status).toBe(200);
      expect(spareDel.body.data).toEqual({ id: spareQ.body.data.id, deleted: true });

      const afterDelList = await request(app)
        .get(`/api/batches/${batchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(afterDelList.status).toBe(200);
      expect(afterDelList.body.data).toHaveLength(1);

      // Other batch owned by the same trainer on the same course does not see batchId's questions
      const otherBatchQ = await request(app)
        .get(`/api/batches/${closedBatchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(otherBatchQ.status).toBe(200);
      expect(otherBatchQ.body.data).toEqual([]);

      // Closed batch rejects creating questions
      const closedQ = await request(app)
        .post(`/api/batches/${closedBatchId}/questions`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({
          question_text: "Closed test?",
          option_a: "A",
          option_b: "B",
          option_c: "C",
          option_d: "D",
          correct_option: "B",
        });
      expect(closedQ.status).toBe(409);
      expect(closedQ.body.error_code).toBe("BATCH_CLOSED");
    });
  });

  describe("Epic 3 — Student Dashboard, Enrollments, Course Player & Attendance", () => {
    it("returns student dashboard summary & enrollments organized by program, rejects tampering & unauthorized roles", async () => {
      const sumRes = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(sumRes.status).toBe(200);
      expect(sumRes.body.data).toMatchObject({
        total_programs: 2, // 3 batches across 2 distinct programs
        total_batches: 3, // 1 from seed + batchId + draftBatchId
        active_batches: 3,
        closed_batches: 0,
      });
      expect(Array.isArray(sumRes.body.data.upcoming_tests)).toBe(true);
      expect(Array.isArray(sumRes.body.data.certificates)).toBe(true);

      // Zero summary & ?student_id=... spoofing ignored for outsider student with no enrollments
      const emptySumRes = await request(app)
        .get(`/api/student/dashboard/summary?student_id=${studentAId}`)
        .set("Authorization", `Bearer ${outsiderStudentToken}`);
      expect(emptySumRes.status).toBe(200);
      expect(emptySumRes.body).toEqual({
        success: true,
        data: {
          total_programs: 0,
          total_batches: 0,
          active_batches: 0,
          closed_batches: 0,
          upcoming_tests: [],
          certificates: [],
        },
      });

      // Unauthenticated and non-student requests rejected on /student/dashboard/summary
      const unauthSum = await request(app).get("/api/student/dashboard/summary");
      expect(unauthSum.status).toBe(401);
      expect(unauthSum.body.error_code).toBe("UNAUTHORIZED");

      const trainerSumForbidden = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(trainerSumForbidden.status).toBe(403);
      expect(trainerSumForbidden.body.error_code).toBe("FORBIDDEN");

      const adminSumForbidden = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminSumForbidden.status).toBe(403);
      expect(adminSumForbidden.body.error_code).toBe("FORBIDDEN");

      // Closed batch enrollment reflects in active_batches vs closed_batches counts
      await db.query(
        `INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`,
        [closedBatchId, studentAId],
      );
      const mixedSumRes = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(mixedSumRes.status).toBe(200);
      expect(mixedSumRes.body.data).toMatchObject({
        total_programs: 2,
        total_batches: 4,
        active_batches: 3,
        closed_batches: 1,
      });
      await db.query(
        `DELETE FROM batch_enrollments WHERE batch_id = $1 AND student_id = $2`,
        [closedBatchId, studentAId],
      );

      const enrRes = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(enrRes.status).toBe(200);
      expect(enrRes.body.data).toHaveLength(3);
      // Ordered contiguously by program so UI groups multiple batches under each program cleanly
      const progIds = enrRes.body.data.map((e: { program: { id: number } }) => e.program.id);
      const transitions = progIds.filter((id: number, idx: number) => idx > 0 && id !== progIds[idx - 1]);
      expect(new Set(progIds).size - 1).toBe(transitions.length);

      const activeEnr = enrRes.body.data.find((e: { batch: { id: number } }) => e.batch.id === batchId);
      const draftEnr = enrRes.body.data.find((e: { batch: { id: number } }) => e.batch.id === draftBatchId);
      expect(activeEnr).toMatchObject({
        program: { id: programId, name: "Epic3 Green Tech" },
        batch: {
          id: batchId,
          batch_code: expect.any(String),
          status: "ACTIVE",
          institution_name: "Epic3 Institute",
          course_title: "Epic3 Course",
        },
        progress_pct: 0,
        attendance_pct: 100,
        eligibility: "MEETS_REQUIREMENT",
      });
      expect(draftEnr.progress_pct).toBeNull();

      // Empty enrollments & query spoofing (?student_id=...) rejected/ignored
      const emptyRes = await request(app)
        .get(`/api/student/enrollments?student_id=${studentAId}`)
        .set("Authorization", `Bearer ${outsiderStudentToken}`);
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body).toEqual({ success: true, data: [] });

      // Unauthenticated and non-student requests rejected
      const unauthEnr = await request(app).get("/api/student/enrollments");
      expect(unauthEnr.status).toBe(401);
      expect(unauthEnr.body.error_code).toBe("UNAUTHORIZED");

      const trainerForbidden = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(trainerForbidden.status).toBe(403);
      expect(trainerForbidden.body.error_code).toBe("FORBIDDEN");

      const adminForbidden = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${adminToken}`);
      expect(adminForbidden.status).toBe(403);
      expect(adminForbidden.body.error_code).toBe("FORBIDDEN");
    });

    it("enforces enrollment & publish gates on course player, serves tokenized PDF via HEAD/GET, and updates idempotent module completion", async () => {
      // Unauthenticated, non-student, missing, and invalid batch requests rejected
      const unauthCourse = await request(app).get(`/api/student/batches/${batchId}/course`);
      expect(unauthCourse.status).toBe(401);
      expect(unauthCourse.body.error_code).toBe("UNAUTHORIZED");

      const trainerCourseForbidden = await request(app)
        .get(`/api/student/batches/${batchId}/course`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(trainerCourseForbidden.status).toBe(403);
      expect(trainerCourseForbidden.body.error_code).toBe("FORBIDDEN");

      const missingBatchCourse = await request(app)
        .get("/api/student/batches/999999/course")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(missingBatchCourse.status).toBe(404);
      expect(missingBatchCourse.body.error_code).toBe("NOT_FOUND");

      const badIdCourse = await request(app)
        .get("/api/student/batches/not-an-id/course")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(badIdCourse.status).toBe(400);
      expect(badIdCourse.body.error_code).toBe("VALIDATION_ERROR");

      // Non-enrolled student blocked
      const outsiderCourse = await request(app)
        .get(`/api/student/batches/${batchId}/course`)
        .set("Authorization", `Bearer ${outsiderStudentToken}`);
      expect(outsiderCourse.status).toBe(403);
      expect(outsiderCourse.body.error_code).toBe("BATCH_ACCESS_DENIED");

      // Unpublished course blocked with 409 COURSE_NOT_PUBLISHED
      const draftCourse = await request(app)
        .get(`/api/student/batches/${draftBatchId}/course`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(draftCourse.status).toBe(409);
      expect(draftCourse.body.error_code).toBe("COURSE_NOT_PUBLISHED");

      // Enrolled student opens published course
      const courseRes = await request(app)
        .get(`/api/student/batches/${batchId}/course`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(courseRes.status).toBe(200);
      expect(courseRes.body.data.course).toEqual({
        id: publishedCourseId,
        title: "Epic3 Course",
        description: "Modules with PDF and video",
        is_published: true,
      });
      expect(courseRes.body.data.modules.map((m: { sequence_order: number }) => m.sequence_order)).toEqual([1, 2]);
      expect(courseRes.body.data.progress_pct).toBe(0);
      expect(courseRes.body.data.total_modules).toBe(2);

      const pdfMod = courseRes.body.data.modules.find((m: { id: number }) => m.id === pdfModuleId);
      expect(pdfMod.material_type).toBe("PDF");
      expect(pdfMod.material_url).toContain("?token=");

      // MaterialViewer compatibility: HEAD & GET without Authorization header succeed with ?token=
      // and allow cross-origin <object> framing from http://localhost:5173
      const headRes = await request(app).head(pdfMod.material_url);
      expect(headRes.status).toBe(200);
      expect(headRes.headers["content-type"]).toContain("application/pdf");
      expect(headRes.headers["cross-origin-resource-policy"]).toBe("cross-origin");
      expect(headRes.headers["x-frame-options"]).toBeUndefined();
      expect(headRes.headers["content-security-policy"]).toContain("http://localhost:5173");

      const getPdfRes = await request(app).get(pdfMod.material_url);
      expect(getPdfRes.status).toBe(200);
      expect(getPdfRes.headers["content-type"]).toContain("application/pdf");

      // Cross-origin request (Origin: http://localhost:5173) returns absolute backend URL for PDF <object>
      const crossOriginCourse = await request(app)
        .get(`/api/student/batches/${batchId}/course`)
        .set("Origin", "http://localhost:5173")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(crossOriginCourse.status).toBe(200);
      const crossPdfMod = crossOriginCourse.body.data.modules.find((m: { id: number }) => m.id === pdfModuleId);
      expect(crossPdfMod.material_url).toMatch(/^http:\/\/[^/]+\/api\/courses\/\d+\/modules\/\d+\/material\?token=/);

      // Scoped material token cannot be used as Bearer token on regular API endpoints
      const matToken = new URL(`http://localhost${pdfMod.material_url}`).searchParams.get("token");
      const abuseRes = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${matToken}`);
      expect(abuseRes.status).toBe(401);

      // Unauthenticated, non-student, missing, and invalid module IDs rejected
      const unauthComp = await request(app).post(`/api/student/modules/${pdfModuleId}/complete`).send({});
      expect(unauthComp.status).toBe(401);
      expect(unauthComp.body.error_code).toBe("UNAUTHORIZED");

      const trainerComp = await request(app)
        .post(`/api/student/modules/${pdfModuleId}/complete`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({});
      expect(trainerComp.status).toBe(403);
      expect(trainerComp.body.error_code).toBe("FORBIDDEN");

      const missingModComp = await request(app)
        .post("/api/student/modules/999999/complete")
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({});
      expect(missingModComp.status).toBe(404);
      expect(missingModComp.body.error_code).toBe("NOT_FOUND");

      const badModComp = await request(app)
        .post("/api/student/modules/bad-id/complete")
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({});
      expect(badModComp.status).toBe(400);
      expect(badModComp.body.error_code).toBe("VALIDATION_ERROR");

      // Non-enrolled student cannot mark modules complete even if guessing batch_id
      const outsiderComp = await request(app)
        .post(`/api/student/modules/${pdfModuleId}/complete`)
        .set("Authorization", `Bearer ${outsiderStudentToken}`)
        .send({ batch_id: batchId });
      expect(outsiderComp.status).toBe(403);
      expect(outsiderComp.body.error_code).toBe("BATCH_ACCESS_DENIED");

      // Mark module 1 complete twice (idempotent) -> progress becomes 50%, single DB row stored
      const comp1 = await request(app)
        .post(`/api/student/modules/${pdfModuleId}/complete`)
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({});
      expect(comp1.status).toBe(200);
      expect(comp1.body.data).toMatchObject({
        module_id: pdfModuleId,
        completed: true,
        progress_pct: 50,
        completed_count: 1,
        total_modules: 2,
      });

      const compDup = await request(app)
        .post(`/api/student/modules/${pdfModuleId}/complete`)
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({});
      expect(compDup.status).toBe(200);
      expect(compDup.body.data.completed_count).toBe(1);

      const progRowCount = await db.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM module_progress WHERE batch_id = $1 AND student_id = $2 AND module_id = $3`,
        [batchId, studentAId, pdfModuleId],
      );
      expect(progRowCount.rows[0].count).toBe(1);

      // Mark module 2 complete -> progress becomes 100%
      const comp2 = await request(app)
        .post(`/api/student/modules/${videoModuleId}/complete`)
        .set("Authorization", `Bearer ${studentAToken}`)
        .send({});
      expect(comp2.status).toBe(200);
      expect(comp2.body.data.progress_pct).toBe(100);

      // Progress is tracked independently per batch (2nd batch of same course still starts at 0%)
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [closedBatchId, studentAId]);
      const secondBatchCourse = await request(app)
        .get(`/api/student/batches/${closedBatchId}/course`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(secondBatchCourse.status).toBe(200);
      expect(secondBatchCourse.body.data).toMatchObject({
        progress_pct: 0,
        completed_count: 0,
        total_modules: 2,
      });
      await db.query(`DELETE FROM batch_enrollments WHERE batch_id = $1 AND student_id = $2`, [closedBatchId, studentAId]);

      // Published course with 0 modules handles progress_pct safely without NaN / division by zero
      const zeroCourseRes = await db.query<{ id: number }>(
        `INSERT INTO courses (course_code, title, description, is_published) VALUES ('EMPTY-PUB-1', 'Empty Pub Course', '', TRUE) RETURNING id`,
      );
      const zeroBatchRes = await request(app)
        .post("/api/batches")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          program_id: programId,
          institution_id: institutionId,
          course_id: zeroCourseRes.rows[0].id,
          trainer_id: trainerAId,
          start_date: "2026-03-01",
          end_date: "2026-05-01",
        });
      const zeroBatchId = zeroBatchRes.body.data.id as number;
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [zeroBatchId, studentAId]);
      const zeroPlayer = await request(app)
        .get(`/api/student/batches/${zeroBatchId}/course`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(zeroPlayer.status).toBe(200);
      expect(zeroPlayer.body.data).toMatchObject({
        progress_pct: 0,
        completed_count: 0,
        total_modules: 0,
      });
      await db.query(`DELETE FROM batch_enrollments WHERE batch_id = $1`, [zeroBatchId]);
      await db.query(`DELETE FROM batches WHERE id = $1`, [zeroBatchId]);
      await db.query(`DELETE FROM courses WHERE id = $1`, [zeroCourseRes.rows[0].id]);
    });

    it("returns student's own attendance summary & sessions with eligibility & is_flagged and blocks outsiders", async () => {
      // Query parameter ?student_id= is ignored; returns only authenticated student's attendance
      const attRes = await request(app)
        .get(`/api/student/batches/${batchId}/attendance-summary?student_id=${studentBId}`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(attRes.status).toBe(200);
      expect(attRes.body.data).toMatchObject({
        min_attendance_pct: 75,
        present: 2,
        absent: 0,
        total_recorded: 2,
        attendance_pct: 100,
        eligibility: "MEETS_REQUIREMENT",
        is_flagged: false,
      });
      expect(attRes.body.data.sessions).toHaveLength(2);

      // Zero recorded sessions -> NOT_EVALUATED, attendance_pct: null, is_flagged: false
      const noSessAtt = await request(app)
        .get(`/api/student/batches/${draftBatchId}/attendance-summary`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(noSessAtt.status).toBe(200);
      expect(noSessAtt.body.data).toMatchObject({
        min_attendance_pct: 75,
        present: 0,
        absent: 0,
        total_recorded: 0,
        attendance_pct: null,
        eligibility: "NOT_EVALUATED",
        is_flagged: false,
      });

      // Below-threshold attendance -> BELOW_REQUIREMENT & is_flagged: true
      const lowSess = await request(app)
        .post(`/api/batches/${draftBatchId}/attendance`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ date: "2026-02-02", topic: "Draft Batch Day 1" });
      await request(app)
        .put(`/api/attendance-sessions/${lowSess.body.data.id}`)
        .set("Authorization", `Bearer ${trainerAToken}`)
        .send({ records: [{ student_id: studentAId, status: "ABSENT" }] });
      const lowAttRes = await request(app)
        .get(`/api/student/batches/${draftBatchId}/attendance-summary`)
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(lowAttRes.status).toBe(200);
      expect(lowAttRes.body.data).toMatchObject({
        attendance_pct: 0,
        eligibility: "BELOW_REQUIREMENT",
        is_flagged: true,
      });
      await db.query(`DELETE FROM attendance_sessions WHERE batch_id = $1`, [draftBatchId]);

      // Outsider, unauthenticated, non-student, invalid ID, and missing batch rejected
      const outsiderAtt = await request(app)
        .get(`/api/student/batches/${batchId}/attendance-summary`)
        .set("Authorization", `Bearer ${outsiderStudentToken}`);
      expect(outsiderAtt.status).toBe(403);
      expect(outsiderAtt.body.error_code).toBe("BATCH_ACCESS_DENIED");

      const unauthStuAtt = await request(app).get(`/api/student/batches/${batchId}/attendance-summary`);
      expect(unauthStuAtt.status).toBe(401);
      expect(unauthStuAtt.body.error_code).toBe("UNAUTHORIZED");

      const trainerStuAtt = await request(app)
        .get(`/api/student/batches/${batchId}/attendance-summary`)
        .set("Authorization", `Bearer ${trainerAToken}`);
      expect(trainerStuAtt.status).toBe(403);
      expect(trainerStuAtt.body.error_code).toBe("FORBIDDEN");

      const badStuAtt = await request(app)
        .get("/api/student/batches/bad-id/attendance-summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(badStuAtt.status).toBe(400);
      expect(badStuAtt.body.error_code).toBe("VALIDATION_ERROR");

      const missingStuAtt = await request(app)
        .get("/api/student/batches/999999/attendance-summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(missingStuAtt.status).toBe(404);
      expect(missingStuAtt.body.error_code).toBe("NOT_FOUND");
    });

    it("surfaces completed/total module progress, upcoming/available/completed tests, and pending/eligible/not_eligible certificates cleanly", async () => {
      // Enrollment now reflects 100% progress (2 of 2 modules) and attendance
      const enrRes = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(enrRes.status).toBe(200);
      const activeEnr = enrRes.body.data.find((e: { batch: { id: number } }) => e.batch.id === batchId);
      const draftEnr = enrRes.body.data.find((e: { batch: { id: number } }) => e.batch.id === draftBatchId);
      expect(activeEnr).toMatchObject({
        progress_pct: 100,
        completed_modules: 2,
        total_modules: 2,
        attendance_pct: 100,
        min_attendance_pct: 75,
        eligibility: "MEETS_REQUIREMENT",
      });
      expect(draftEnr.completed_modules).toBeNull();
      expect(draftEnr.total_modules).toBeNull();

      // Schedule one AVAILABLE test (already submitted) and one UPCOMING test
      const t1 = await db.query<{ id: number }>(
        `INSERT INTO tests (course_id, title, module_ids, question_count, duration_min, status)
         VALUES ($1, 'Midterm Assessment', '[]'::jsonb, 1, 30, 'READY')
         RETURNING id`,
        [publishedCourseId],
      );
      const t2 = await db.query<{ id: number }>(
        `INSERT INTO tests (course_id, title, module_ids, question_count, duration_min, status)
         VALUES ($1, 'Final Assessment', '[]'::jsonb, 1, 45, 'READY')
         RETURNING id`,
        [publishedCourseId],
      );
      const sch1 = await db.query<{ id: number }>(
        `INSERT INTO test_schedules (batch_id, test_id, open_at, close_at)
         VALUES ($1, $2, NOW() - INTERVAL '1 hour', NOW() + INTERVAL '1 day')
         RETURNING id`,
        [batchId, t1.rows[0].id],
      );
      await db.query(
        `INSERT INTO test_schedules (batch_id, test_id, open_at, close_at)
         VALUES ($1, $2, NOW() + INTERVAL '2 days', NOW() + INTERVAL '3 days')`,
        [batchId, t2.rows[0].id],
      );
      await db.query(
        `INSERT INTO test_attempts (schedule_id, batch_id, test_id, student_id, attempt_number, status, score_pct, passed, submitted_at)
         VALUES ($1, $2, $3, $4, 1, 'SUBMITTED', 90, TRUE, NOW())`,
        [sch1.rows[0].id, batchId, t1.rows[0].id, studentAId],
      );

      // Enroll studentA in closedBatchId (pending cert before certificate row) & add ELIGIBLE cert on batchId
      await db.query(
        `INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`,
        [closedBatchId, studentAId],
      );
      await db.query(
        `INSERT INTO certificates (certificate_uid, batch_id, student_id, is_eligible, issued_at)
         VALUES ('EDU-TEST-CERT-1', $1, $2, TRUE, NOW())`,
        [batchId, studentAId],
      );

      const sumRes = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(sumRes.status).toBe(200);
      expect(sumRes.body.data.upcoming_tests).toEqual([
        expect.objectContaining({ title: "Midterm Assessment", status: "COMPLETED" }),
        expect.objectContaining({ title: "Final Assessment", status: "UPCOMING" }),
      ]);
      expect(sumRes.body.data.certificates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ program_name: "Epic3 Green Tech", status: "ELIGIBLE" }),
          expect.objectContaining({ program_name: "Epic3 Green Tech", status: "PENDING" }),
        ]),
      );

      // Outsider student never sees studentA's upcoming tests or certificates
      const outsiderSum = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${outsiderStudentToken}`);
      expect(outsiderSum.status).toBe(200);
      expect(outsiderSum.body.data.upcoming_tests).toEqual([]);
      expect(outsiderSum.body.data.certificates).toEqual([]);

      // Soft-removed enrollments (removed_at IS NOT NULL) are excluded from both student APIs
      await db.query(
        `UPDATE batch_enrollments SET removed_at = NOW() WHERE batch_id = $1 AND student_id = $2`,
        [closedBatchId, studentAId],
      );
      const afterRemoveEnr = await request(app)
        .get("/api/student/enrollments")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(afterRemoveEnr.status).toBe(200);
      expect(afterRemoveEnr.body.data.some((e: { batch: { id: number } }) => e.batch.id === closedBatchId)).toBe(false);

      const afterRemoveSum = await request(app)
        .get("/api/student/dashboard/summary")
        .set("Authorization", `Bearer ${studentAToken}`);
      expect(afterRemoveSum.status).toBe(200);
      expect(afterRemoveSum.body.data).toMatchObject({
        total_programs: 2,
        total_batches: 3,
        active_batches: 3,
        closed_batches: 0,
      });
    });
  });
});
