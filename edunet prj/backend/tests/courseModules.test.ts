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

describe("Super Admin Course & Learning Module Management", () => {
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

  it("enforces SUPER_ADMIN-only authorization on all course and module mutation endpoints", async () => {
    const unauth = await request(app).post("/api/courses").send({ title: "No Auth" });
    expect(unauth.status).toBe(401);

    for (const token of [trainerToken, studentToken]) {
      const cPost = await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${token}`)
        .send({ title: "Forbidden Course" });
      expect(cPost.status).toBe(403);

      const cPut = await request(app)
        .put("/api/courses/1")
        .set("Authorization", `Bearer ${token}`)
        .send({ title: "Forbidden Edit" });
      expect(cPut.status).toBe(403);

      const cPub = await request(app)
        .patch("/api/courses/1/publish")
        .set("Authorization", `Bearer ${token}`);
      expect(cPub.status).toBe(403);

      const cDel = await request(app)
        .delete("/api/courses/1")
        .set("Authorization", `Bearer ${token}`);
      expect(cDel.status).toBe(403);

      const mPost = await request(app)
        .post("/api/courses/1/modules")
        .set("Authorization", `Bearer ${token}`)
        .send({ title: "Forbidden Mod", material_type: "VIDEO_LINK", material_url: "https://example.com" });
      expect(mPost.status).toBe(403);

      const mPut = await request(app)
        .put("/api/courses/1/modules/1")
        .set("Authorization", `Bearer ${token}`)
        .send({ title: "Forbidden Mod Edit" });
      expect(mPut.status).toBe(403);

      const mOrder = await request(app)
        .patch("/api/courses/1/modules/order")
        .set("Authorization", `Bearer ${token}`)
        .send({ module_ids: [1] });
      expect(mOrder.status).toBe(403);

      const mDel = await request(app)
        .delete("/api/courses/1/modules/1")
        .set("Authorization", `Bearer ${token}`);
      expect(mDel.status).toBe(403);
    }
  });

  it("supports course CRUD, unpublished student isolation, publication status preservation, and module sequence updates", async () => {
    // Missing or blank course title returns 400 validation error
    const missingTitle = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "   ", description: "Missing title" });
    expect(missingTitle.status).toBe(400);
    expect(missingTitle.body.error_code).toBe("VALIDATION_ERROR");

    const createRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Edge AI Foundations", description: "Draft description", is_published: true });
    expect(createRes.status).toBe(201);
    const courseId = createRes.body.data.id as number;
    expect(createRes.body.data.title).toBe("Edge AI Foundations");
    expect(createRes.body.data.description).toBe("Draft description");
    expect(createRes.body.data.is_published).toBe(false);
    expect(createRes.body.data.created_at).toBeTruthy();

    // Admin list includes draft, student list excludes draft
    const adminList = await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`);
    expect(adminList.status).toBe(200);
    expect((adminList.body.data as Array<{ id: number }>).some((c) => c.id === courseId)).toBe(true);

    const studentList = await request(app).get("/api/courses").set("Authorization", `Bearer ${studentToken}`);
    expect(studentList.status).toBe(200);
    expect((studentList.body.data as Array<{ id: number }>).some((c) => c.id === courseId)).toBe(false);

    // Non-existent course publish returns 404, empty course publish returns 400 COURSE_HAS_NO_MODULES, and student detail returns 404 while unpublished
    const missingPub = await request(app)
      .patch("/api/courses/999999/publish")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingPub.status).toBe(404);

    const emptyPub = await request(app)
      .patch(`/api/courses/${courseId}/publish`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(emptyPub.status).toBe(400);
    expect(emptyPub.body.error_code).toBe("COURSE_HAS_NO_MODULES");

    const studentDraftDetail = await request(app)
      .get(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${studentToken}`);
    expect(studentDraftDetail.status).toBe(404);

    // Update course title & description while unpublished -> preserves is_published: false
    const updDraft = await request(app)
      .put(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Edge AI Foundations v2", description: "Updated intro", is_published: true });
    expect(updDraft.status).toBe(200);
    expect(updDraft.body.data.title).toBe("Edge AI Foundations v2");
    expect(updDraft.body.data.is_published).toBe(false);

    // Add PDF module first, then insert VIDEO_LINK at explicit sequence_order = 1
    const pdf1 = Buffer.from("%PDF-1.4\n1 0 obj <<>> endobj\n%%EOF\n", "ascii");
    const m1Res = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "PDF Primer")
      .field("material_type", "PDF")
      .attach("file", pdf1, { filename: "primer.pdf", contentType: "application/pdf" });
    expect(m1Res.status).toBe(201);
    const m1Id = m1Res.body.data.id as number;
    expect(m1Res.body.data.sequence_order).toBe(1);
    expect(m1Res.body.data.material_url).toBe(`/api/courses/${courseId}/modules/${m1Id}/material`);

    // Unpublished course PDF cannot be downloaded by student
    const hiddenPdf = await request(app)
      .get(`/api/courses/${courseId}/modules/${m1Id}/material`)
      .set("Authorization", `Bearer ${studentToken}`);
    expect(hiddenPdf.status).toBe(404);

    // Non-existent course returns 404, invalid material_type returns 400, missing material reference returns 400
    const missingCourseMod = await request(app)
      .post("/api/courses/999999/modules")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Orphan Mod", material_type: "VIDEO_LINK", material_url: "https://example.com/v" });
    expect(missingCourseMod.status).toBe(404);

    const badMaterialType = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Audio Mod", material_type: "AUDIO", material_url: "https://example.com/a" });
    expect(badMaterialType.status).toBe(400);

    const missingPdfRef = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Empty PDF Mod", material_type: "PDF" });
    expect(missingPdfRef.status).toBe(400);

    // JSON PDF module with external URL succeeds when no file upload is used
    const pdfUrlMod = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "External PDF Notes",
        sequence_order: 3,
        material_type: "PDF",
        material_url: "https://example.com/notes.pdf",
      });
    expect(pdfUrlMod.status).toBe(201);
    expect(pdfUrlMod.body.data.material_type).toBe("PDF");
    expect(pdfUrlMod.body.data.material_url).toBe("https://example.com/notes.pdf");
    await request(app)
      .delete(`/api/courses/${courseId}/modules/${pdfUrlMod.body.data.id}`)
      .set("Authorization", `Bearer ${adminToken}`);

    // Reject invalid sequence_order
    const badOrder = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Bad Order",
        material_type: "VIDEO_LINK",
        material_url: "https://example.com/vid",
        sequence_order: 0,
      });
    expect(badOrder.status).toBe(400);

    // Insert second module explicitly at position 1 -> shifts PDF module to position 2
    const m2Res = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Welcome Video",
        material_type: "VIDEO_LINK",
        material_url: "https://example.com/welcome",
        sequence_order: 1,
      });
    expect(m2Res.status).toBe(201);
    const m2Id = m2Res.body.data.id as number;
    expect(m2Res.body.data.sequence_order).toBe(1);

    const detailBeforeEdit = await request(app)
      .get(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(detailBeforeEdit.status).toBe(200);
    expect(detailBeforeEdit.body.data.modules.map((m: { id: number }) => m.id)).toEqual([m2Id, m1Id]);

    // Reject blank course title on PUT & 404 on missing course
    const missingUpdCourse = await request(app)
      .put("/api/courses/999999")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Nope" });
    expect(missingUpdCourse.status).toBe(404);

    const blankCourseTitle = await request(app)
      .put(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "   " });
    expect(blankCourseTitle.status).toBe(400);

    // Module cannot be updated through a different course ID -> 404
    const otherCourse = (
      await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Other Course", description: "" })
    ).body.data;
    const crossCourseModUpdate = await request(app)
      .put(`/api/courses/${otherCourse.id}/modules/${m2Id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Cross Course Tamper" });
    expect(crossCourseModUpdate.status).toBe(404);
    await request(app).delete(`/api/courses/${otherCourse.id}`).set("Authorization", `Bearer ${adminToken}`);

    // Reject blank module title on PUT
    const blankTitle = await request(app)
      .put(`/api/courses/${courseId}/modules/${m2Id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "   " });
    expect(blankTitle.status).toBe(400);

    // Update module title, material_type (VIDEO_LINK -> PDF upload), and sequence_order (1 -> 2)
    const pdf2 = Buffer.from("%PDF-1.4\n%updated\n%%EOF\n", "ascii");
    const modUpdate = await request(app)
      .put(`/api/courses/${courseId}/modules/${m2Id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Welcome Guide PDF")
      .field("material_type", "PDF")
      .field("sequence_order", "2")
      .attach("file", pdf2, { filename: "welcome-guide.pdf", contentType: "application/pdf" });
    expect(modUpdate.status).toBe(200);
    expect(modUpdate.body.data.title).toBe("Welcome Guide PDF");
    expect(modUpdate.body.data.material_type).toBe("PDF");
    expect(modUpdate.body.data.sequence_order).toBe(2);
    expect(modUpdate.body.data.file_name).toBe("welcome-guide.pdf");

    // Update module back to VIDEO_LINK with new URL + sequence_order 1
    const modBackToVideo = await request(app)
      .put(`/api/courses/${courseId}/modules/${m2Id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        title: "Welcome Walkthrough",
        material_type: "VIDEO_LINK",
        material_url: "https://example.com/walkthrough",
        sequence_order: 1,
      });
    expect(modBackToVideo.status).toBe(200);
    expect(modBackToVideo.body.data.material_type).toBe("VIDEO_LINK");
    expect(modBackToVideo.body.data.material_url).toBe("https://example.com/walkthrough");
    expect(modBackToVideo.body.data.sequence_order).toBe(1);

    // Publish and confirm student can now access & update preserves is_published: true
    const pubRes = await request(app)
      .patch(`/api/courses/${courseId}/publish`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(pubRes.status).toBe(200);
    expect(pubRes.body.data.is_published).toBe(true);

    const studentPubDetail = await request(app)
      .get(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${studentToken}`);
    expect(studentPubDetail.status).toBe(200);
    expect(studentPubDetail.body.data.modules.length).toBe(2);

    const updPub = await request(app)
      .put(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Edge AI Foundations Final", is_published: false });
    expect(updPub.status).toBe(200);
    expect(updPub.body.data.is_published).toBe(true);

    // Unused module can be deleted when >1 module exists, then last module cannot be deleted from published course
    const delM2 = await request(app)
      .delete(`/api/courses/${courseId}/modules/${m2Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delM2.status).toBe(200);

    const delLastPub = await request(app)
      .delete(`/api/courses/${courseId}/modules/${m1Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delLastPub.status).toBe(400);
    expect(delLastPub.body.error_code).toBe("COURSE_HAS_NO_MODULES");

    // Unused course without batches can be permanently deleted along with its stored PDFs
    const delCourseOk = await request(app)
      .delete(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delCourseOk.status).toBe(200);

    const afterDelete = await request(app)
      .get(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(afterDelete.status).toBe(404);
  });

  it("blocks course deletion when referenced by a batch and blocks module deletion when referenced by student progress", async () => {
    const prog = (await db.query<{ id: number }>(`SELECT id FROM programs WHERE is_active = TRUE LIMIT 1`)).rows[0];
    const inst = (await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE LIMIT 1`)).rows[0];
    const trainer = (await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'meena.iyer@edunet.org'`)).rows[0];
    const student = (await db.query<{ id: number }>(`SELECT id FROM users WHERE email = 'student@edunet.org'`)).rows[0];

    const cRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Protected Course", description: "Batch + progress protection" });
    expect(cRes.status).toBe(201);
    const courseId = cRes.body.data.id as number;

    const m1Res = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Mod One", material_type: "VIDEO_LINK", material_url: "https://example.com/1" });
    const m1Id = m1Res.body.data.id as number;

    const m2Res = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Mod Two", material_type: "VIDEO_LINK", material_url: "https://example.com/2" });
    const m2Id = m2Res.body.data.id as number;

    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const batchRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: prog.id,
        institution_id: inst.id,
        course_id: courseId,
        trainer_id: trainer.id,
        start_date: "2027-01-05",
        end_date: "2027-03-05",
      });
    expect(batchRes.status).toBe(201);
    const batchId = batchRes.body.data.id as number;

    // Course used by batch cannot be deleted
    const delCourseBlocked = await request(app)
      .delete(`/api/courses/${courseId}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delCourseBlocked.status).toBe(409);
    expect(delCourseBlocked.body.error_code).toBe("COURSE_IN_USE");

    // Module referenced in module_progress cannot be deleted
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, student.id]);
    await db.query(
      `INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`,
      [batchId, student.id, m1Id],
    );

    const delModBlocked = await request(app)
      .delete(`/api/courses/${courseId}/modules/${m1Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delModBlocked.status).toBe(409);
    expect(delModBlocked.body.error_code).toBe("MODULE_HAS_PROGRESS");

    // Unused module on same course can still be deleted
    const delMod2Ok = await request(app)
      .delete(`/api/courses/${courseId}/modules/${m2Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delMod2Ok.status).toBe(200);

    // Non-existent course / module and cross-course module delete must return 404
    const delMissingCourse = await request(app)
      .delete("/api/courses/999999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delMissingCourse.status).toBe(404);

    const delMissingMod = await request(app)
      .delete(`/api/courses/${courseId}/modules/999999`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(delMissingMod.status).toBe(404);

    const otherPubCourse = (
      await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Cross Delete Guard", description: "" })
    ).body.data;
    await request(app)
      .post(`/api/courses/${otherPubCourse.id}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Own Mod", material_type: "VIDEO_LINK", material_url: "https://example.com/own" });
    await request(app)
      .patch(`/api/courses/${otherPubCourse.id}/publish`)
      .set("Authorization", `Bearer ${adminToken}`);

    const crossDelete = await request(app)
      .delete(`/api/courses/${otherPubCourse.id}/modules/${m1Id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(crossDelete.status).toBe(404);
  });

  it("retrieves published and unpublished courses for Super Admin, orders modules by sequence_order, and handles missing or empty courses", async () => {
    const unauthList = await request(app).get("/api/courses");
    expect(unauthList.status).toBe(401);

    const unauthDetail = await request(app).get("/api/courses/1");
    expect(unauthDetail.status).toBe(401);

    const notFoundDetail = await request(app)
      .get("/api/courses/999999")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(notFoundDetail.status).toBe(404);

    // Super Admin list contains both published and unpublished courses with required fields
    const listRes = await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`);
    expect(listRes.status).toBe(200);
    const courses = listRes.body.data as Array<Record<string, unknown>>;
    expect(courses.some((c) => c.is_published === true)).toBe(true);
    expect(courses.some((c) => c.is_published === false)).toBe(true);
    for (const c of courses) {
      expect(c).toEqual(
        expect.objectContaining({
          id: expect.any(Number),
          title: expect.any(String),
          description: expect.any(String),
          is_published: expect.any(Boolean),
          created_at: expect.anything(),
        }),
      );
    }

    // Create draft course with 2 modules -> Admin sees details + ascending sequence_order; Student sees 404
    const draft = (
      await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Draft Retrieval Course", description: "Detail check" })
    ).body.data;
    await request(app)
      .post(`/api/courses/${draft.id}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Second", sequence_order: 1, material_type: "VIDEO_LINK", material_url: "https://example.com/2" });
    await request(app)
      .post(`/api/courses/${draft.id}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "First", sequence_order: 1, material_type: "VIDEO_LINK", material_url: "https://example.com/1" });

    const adminDetail = await request(app)
      .get(`/api/courses/${draft.id}`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(adminDetail.status).toBe(200);
    expect(adminDetail.body.data.modules.map((m: { sequence_order: number }) => m.sequence_order)).toEqual([1, 2]);
    expect(adminDetail.body.data.modules[0]).toEqual(
      expect.objectContaining({
        id: expect.any(Number),
        title: "First",
        sequence_order: 1,
        material_type: "VIDEO_LINK",
        material_url: "https://example.com/1",
      }),
    );

    const studentDraft = await request(app)
      .get(`/api/courses/${draft.id}`)
      .set("Authorization", `Bearer ${studentToken}`);
    expect(studentDraft.status).toBe(404);

    // Empty courses table returns 200 with []
    await db.query(`DELETE FROM batches`);
    await db.query(`DELETE FROM courses`);
    const emptyList = await request(app).get("/api/courses").set("Authorization", `Bearer ${adminToken}`);
    expect(emptyList.status).toBe(200);
    expect(emptyList.body.data).toEqual([]);
  });

  it("uploads PDF materials via POST /api/courses/:courseId/modules/:moduleId/upload with RBAC, validation, and course ownership", async () => {
    const c1 = (
      await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "PDF Upload Course", description: "Upload endpoint check" })
    ).body.data;
    const c2 = (
      await request(app)
        .post("/api/courses")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({ title: "Other Upload Course", description: "" })
    ).body.data;

    const mod = (
      await request(app)
        .post(`/api/courses/${c1.id}/modules`)
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          title: "Convertible Module",
          material_type: "VIDEO_LINK",
          material_url: "https://example.com/initial",
        })
    ).body.data;

    const validPdf = Buffer.from("%PDF-1.4\n%upload-endpoint\n%%EOF\n", "ascii");

    // Unauthorized access blocked
    const unauth = await request(app)
      .post(`/api/courses/${c1.id}/modules/${mod.id}/upload`)
      .attach("file", validPdf, { filename: "notes.pdf", contentType: "application/pdf" });
    expect(unauth.status).toBe(401);

    for (const token of [trainerToken, studentToken]) {
      const forbidden = await request(app)
        .post(`/api/courses/${c1.id}/modules/${mod.id}/upload`)
        .set("Authorization", `Bearer ${token}`)
        .attach("file", validPdf, { filename: "notes.pdf", contentType: "application/pdf" });
      expect(forbidden.status).toBe(403);
    }

    // Missing file, non-PDF extension/MIME, spoofed PDF magic bytes rejected
    const missingFile = await request(app)
      .post(`/api/courses/${c1.id}/modules/${mod.id}/upload`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(missingFile.status).toBe(400);

    const badMime = await request(app)
      .post(`/api/courses/${c1.id}/modules/${mod.id}/upload`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("plain text"), { filename: "notes.txt", contentType: "text/plain" });
    expect(badMime.status).toBe(400);
    expect(badMime.body.error_code).toBe("INVALID_FILE_TYPE");

    const badMagic = await request(app)
      .post(`/api/courses/${c1.id}/modules/${mod.id}/upload`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", Buffer.from("not-a-pdf"), { filename: "fake.pdf", contentType: "application/pdf" });
    expect(badMagic.status).toBe(400);
    expect(badMagic.body.error_code).toBe("INVALID_FILE_TYPE");

    // Cross-course and missing module IDs return 404
    const crossCourseUpload = await request(app)
      .post(`/api/courses/${c2.id}/modules/${mod.id}/upload`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", validPdf, { filename: "notes.pdf", contentType: "application/pdf" });
    expect(crossCourseUpload.status).toBe(404);

    const missingCourseUpload = await request(app)
      .post(`/api/courses/999999/modules/${mod.id}/upload`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", validPdf, { filename: "notes.pdf", contentType: "application/pdf" });
    expect(missingCourseUpload.status).toBe(404);

    // Valid upload stores file, updates material_type=PDF and material_url, and serves the PDF
    const uploadOk = await request(app)
      .post(`/api/courses/${c1.id}/modules/${mod.id}/upload`)
      .set("Authorization", `Bearer ${adminToken}`)
      .attach("file", validPdf, { filename: "module-notes.pdf", contentType: "application/pdf" });
    expect(uploadOk.status).toBe(200);
    expect(uploadOk.body.data.material_type).toBe("PDF");
    expect(uploadOk.body.data.material_url).toBe(`/api/courses/${c1.id}/modules/${mod.id}/material`);
    expect(uploadOk.body.data.file_name).toBe("module-notes.pdf");

    const downloadRes = await request(app)
      .get(uploadOk.body.data.material_url)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(downloadRes.status).toBe(200);
    expect(downloadRes.headers["content-type"]).toContain("application/pdf");
  });

  it("supports unique course_code, dual PDF + video_url modules, and strict email validation", async () => {
    const validPdf = Buffer.from("%PDF-1.4\n% dual module test\n%%EOF\n");

    // Custom course_code + duplicate detection
    const first = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ course_code: "py-101", title: "Python Basics", description: "First" });
    expect(first.status).toBe(201);
    expect(first.body.data.course_code).toBe("PY-101");

    const dupCode = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ course_code: "PY-101", title: "Python Basics", description: "Dup" });
    expect(dupCode.status).toBe(409);
    expect(dupCode.body.error_code).toBe("DUPLICATE_COURSE_CODE");

    // Same title with different course_code is allowed and auto-generates if omitted
    const second = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "Python Basics", description: "Second" });
    expect(second.status).toBe(201);
    expect(second.body.data.course_code).toMatch(/^CRS-\d+/);
    expect(second.body.data.course_code).not.toBe("PY-101");

    // Dual PDF + video_url module
    const dualRes = await request(app)
      .post(`/api/courses/${first.body.data.id}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Dual Material Module")
      .field("material_type", "PDF")
      .field("video_url", "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
      .attach("file", validPdf, { filename: "dual.pdf", contentType: "application/pdf" });
    expect(dualRes.status).toBe(201);
    expect(dualRes.body.data.material_type).toBe("PDF");
    expect(dualRes.body.data.video_url).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(dualRes.body.data.materials).toHaveLength(2);

    // Removing PDF while keeping video_url converts cleanly to VIDEO_LINK
    const removePdfRes = await request(app)
      .put(`/api/courses/${first.body.data.id}/modules/${dualRes.body.data.id}`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Dual Material Module")
      .field("video_url", "https://www.youtube.com/watch?v=dQw4w9WgXcQ")
      .field("remove_pdf", "true");
    expect(removePdfRes.status).toBe(200);
    expect(removePdfRes.body.data.material_type).toBe("VIDEO_LINK");
    expect(removePdfRes.body.data.material_url).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(removePdfRes.body.data.materials).toHaveLength(1);

    // Strict email validation on institutions and users
    for (const badEmail of ["abc@gmail.c", "abc..def@gmail.com", "abc@domain.123", "abc@.com"]) {
      const badInst = await request(app)
        .post("/api/institutions")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          name: "Bad Email College",
          code: "BAD-EML-1",
          state: "Telangana",
          district: "Hyderabad",
          contact_person: "Test",
          contact_phone: "9876543210",
          contact_email: badEmail,
        });
      expect(badInst.status).toBe(400);

      const badUser = await request(app)
        .post("/api/users")
        .set("Authorization", `Bearer ${adminToken}`)
        .send({
          full_name: "Bad Email User",
          email: badEmail,
          phone: "9876543219",
          role: "TRAINER",
        });
      expect(badUser.status).toBe(400);
    }
  });
});
