import crypto from "node:crypto";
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
import { certificationService } from "../src/services/certificationService.js";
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

describe("T49 — Certificate PDF Generation, Storage, Lifecycle & Download API", () => {
  let pg: PGlite;
  let db: Database;
  let app: ReturnType<typeof createApp>;
  let originalCertsDir: string;
  let tempCertsDir: string;

  let adminToken = "";
  let trainerToken = "";
  let trainerId = 0;
  let instId = 0;
  let programId = 0;
  let courseId = 0;
  let modId = 0;

  let s1Id = 0;
  let s1Token = "";
  let s2Id = 0;
  let s2Token = "";
  let sFailId = 0;
  let sFailToken = "";
  let outsiderToken = "";

  const login = async (role: "SUPER_ADMIN" | "TRAINER" | "STUDENT", email: string, password: string) => {
    const res = await request(app).post("/api/auth/login").send({ role, email, password });
    expect(res.status).toBe(200);
    return res.body.data as { token: string; user: { id: number } };
  };

  beforeAll(async () => {
    process.env.NODE_ENV = "test";
    originalCertsDir = env.CERTIFICATES_DIR;
    tempCertsDir = fs.mkdtempSync(path.join(os.tmpdir(), "edunet-certs-t49-"));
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

    instId = (
      await db.query<{ id: number }>(`SELECT id FROM institutions WHERE is_active = TRUE ORDER BY id LIMIT 1`)
    ).rows[0].id;

    const pRes = await request(app)
      .post("/api/programs")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        name: "T49 Signed PDF Program",
        sponsor: "Edunet Foundation",
        eligibility_years: [2, 3, 4],
        eligibility_branches: ["Computer Science"],
        min_attendance_pct: 70,
        pass_pct: 60,
        project_mode: "SOLO",
        max_team_size: 1,
        project_required: false,
      });
    expect(pRes.status).toBe(201);
    programId = pRes.body.data.id as number;

    const cRes = await request(app)
      .post("/api/courses")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ title: "T49 Course", description: "Certificate PDF testing" });
    courseId = cRes.body.data.id as number;

    const mRes = await request(app)
      .post(`/api/courses/${courseId}/modules`)
      .set("Authorization", `Bearer ${adminToken}`)
      .field("title", "Only Module")
      .field("material_type", "VIDEO_LINK")
      .field("material_url", "https://example.com/m1");
    modId = mRes.body.data.id as number;
    await request(app).patch(`/api/courses/${courseId}/publish`).set("Authorization", `Bearer ${adminToken}`);

    const mkStudent = async (name: string, email: string, phone: string) => {
      const uRes = await request(app)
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
      expect(uRes.status).toBe(201);
      const id = uRes.body.data.id as number;
      await db.query(`UPDATE users SET is_first_login = FALSE, password_hash = $1 WHERE id = $2`, [
        await hashPassword("Student@123"),
        id,
      ]);
      const logged = await login("STUDENT", email, "Student@123");
      return { id, token: logged.token };
    };

    const st1 = await mkStudent("Alice Cert", "alice.t49@edunet.org", "9895000001");
    const st2 = await mkStudent("Bob Cert", "bob.t49@edunet.org", "9895000002");
    const stFail = await mkStudent("Cara Ineligible", "cara.t49@edunet.org", "9895000003");
    const stOut = await mkStudent("Dan Outsider", "dan.t49@edunet.org", "9895000004");
    s1Id = st1.id;
    s1Token = st1.token;
    s2Id = st2.id;
    s2Token = st2.token;
    sFailId = stFail.id;
    sFailToken = stFail.token;
    outsiderToken = stOut.token;
  });

  afterAll(async () => {
    env.CERTIFICATES_DIR = originalCertsDir;
    fs.rmSync(tempCertsDir, { recursive: true, force: true });
    await emailWorker.flush();
    setDb(null);
    await db.end();
  });

  it("generates, signs, stores PDFs with QR codes for eligible students, prevents duplicates, and handles storage failures + revocation", async () => {
    const bRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-01-01",
        end_date: "2027-06-30",
      });
    expect(bRes.status).toBe(201);
    const batchId = bRes.body.data.id as number;

    for (const sid of [s1Id, s2Id, sFailId]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, sid]);
    }
    for (const sid of [s1Id, s2Id]) {
      await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
        batchId,
        sid,
        modId,
      ]);
    }

    const sess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-02-01', 'Day 1', $2) RETURNING id`,
      [batchId, trainerId],
    );
    await db.query(
      `INSERT INTO attendance_records (session_id, student_id, present)
       VALUES ($1, $2, TRUE), ($1, $3, TRUE), ($1, $4, FALSE)`,
      [sess.rows[0].id, s1Id, s2Id, sFailId],
    );

    // Simulate storage failure on the 2nd eligible student (Bob) during batch closure:
    // Student 1 (Alice) succeeds and is ISSUED; Student 2 (Bob) stays ELIGIBLE (NOT ISSUED) with generation_error and zero orphan files.
    const origStore = certificationService.storeCertificatePdfFile.bind(certificationService);
    const storeSpy = vi
      .spyOn(certificationService, "storeCertificatePdfFile")
      .mockImplementationOnce(origStore)
      .mockRejectedValueOnce(new Error("Simulated disk full ENOSPC"));

    const partialClose = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(partialClose.status).toBe(500);
    expect(partialClose.body.details).toMatchObject({
      batch_id: batchId,
      batch_status: "CLOSED",
      cert_generation_status: "FAILED",
    });
    storeSpy.mockRestore();

    // Only 1 PDF file on disk (for Alice); Bob stays ELIGIBLE with generation_error; Cara stays NOT_ELIGIBLE
    const filesAfterFailure = fs.readdirSync(tempCertsDir);
    expect(filesAfterFailure).toHaveLength(1);

    const rowsAfterFailure = await db.query<{
      student_id: number;
      program_id: number;
      status: string;
      certificate_uid: string | null;
      storage_path: string | null;
      pdf_sha256: string | null;
      signature: string | null;
      generation_error: string | null;
    }>(
      `SELECT student_id, program_id, status, certificate_uid, storage_path, pdf_sha256, signature, generation_error
       FROM certificates WHERE batch_id = $1`,
      [batchId],
    );
    const mapAfterFail = new Map(rowsAfterFailure.rows.map((r) => [r.student_id, r]));
    expect(mapAfterFail.get(s1Id)!.status).toBe("ISSUED");
    expect(mapAfterFail.get(s1Id)!.program_id).toBe(programId);
    expect(mapAfterFail.get(s1Id)!.certificate_uid).toMatch(/^EDU-[A-F0-9]{32}$/);
    expect(mapAfterFail.get(s1Id)!.signature).toMatch(/^[a-f0-9]{64}$/);
    expect(mapAfterFail.get(s2Id)!.status).toBe("ELIGIBLE");
    expect(mapAfterFail.get(s2Id)!.certificate_uid).toBeNull();
    expect(mapAfterFail.get(s2Id)!.storage_path).toBeNull();
    expect(mapAfterFail.get(s2Id)!.generation_error).toContain("ENOSPC");
    expect(mapAfterFail.get(sFailId)!.status).toBe("NOT_ELIGIBLE");

    // Unissued ELIGIBLE student (Bob) gets 409 when trying to download before retry completes
    const bobEarlyDl = await request(app)
      .get(`/api/student/batches/${batchId}/certificate`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(bobEarlyDl.status).toBe(409);

    const aliceUidBeforeRetry = mapAfterFail.get(s1Id)!.certificate_uid!;
    const aliceSigBeforeRetry = mapAfterFail.get(s1Id)!.signature!;

    // Retry certificate generation: Alice is skipped (same UID & signature!), Bob succeeds and gets ISSUED
    const retryRes = await request(app)
      .post(`/api/batches/${batchId}/certificates/generate`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(retryRes.status).toBe(200);
    expect(retryRes.body.data.cert_generation_status).toBe("COMPLETED");
    expect(fs.readdirSync(tempCertsDir)).toHaveLength(2);

    const rowsAfterRetry = await db.query<{
      student_id: number;
      status: string;
      certificate_uid: string | null;
      storage_path: string | null;
      file_size_bytes: number | null;
      pdf_sha256: string | null;
      signature: string | null;
      generation_error: string | null;
    }>(
      `SELECT student_id, status, certificate_uid, storage_path, file_size_bytes, pdf_sha256, signature, generation_error
       FROM certificates WHERE batch_id = $1`,
      [batchId],
    );
    const mapAfterRetry = new Map(rowsAfterRetry.rows.map((r) => [r.student_id, r]));
    expect(mapAfterRetry.get(s1Id)!.certificate_uid).toBe(aliceUidBeforeRetry);
    expect(mapAfterRetry.get(s1Id)!.signature).toBe(aliceSigBeforeRetry);
    expect(mapAfterRetry.get(s2Id)!.status).toBe("ISSUED");
    expect(mapAfterRetry.get(s2Id)!.certificate_uid).toMatch(/^EDU-[A-F0-9]{32}$/);
    expect(mapAfterRetry.get(s2Id)!.certificate_uid).not.toBe(aliceUidBeforeRetry);
    expect(mapAfterRetry.get(s2Id)!.file_size_bytes).toBeGreaterThan(500);
    expect(mapAfterRetry.get(s2Id)!.generation_error).toBeNull();
    expect(mapAfterRetry.get(sFailId)!.status).toBe("NOT_ELIGIBLE");

    // Download endpoint checks: auth, enrollment, ineligibility reasons, stored PDF checksum match
    expect((await request(app).get(`/api/student/batches/${batchId}/certificate`)).status).toBe(401);
    expect(
      (await request(app).get(`/api/student/batches/${batchId}/certificate`).set("Authorization", `Bearer ${trainerToken}`))
        .status,
    ).toBe(403);
    expect(
      (await request(app).get(`/api/student/batches/${batchId}/certificate`).set("Authorization", `Bearer ${outsiderToken}`))
        .status,
    ).toBe(403);

    const caraDl = await request(app)
      .get(`/api/student/batches/${batchId}/certificate`)
      .set("Authorization", `Bearer ${sFailToken}`);
    expect(caraDl.status).toBe(403);
    expect(caraDl.body.details.reasons).toEqual(["Attendance 0%, needed 70%", "Modules 0 of 1"]);

    const bobDl = await request(app)
      .get(`/api/student/batches/${batchId}/certificate`)
      .set("Authorization", `Bearer ${s2Token}`)
      .buffer(true)
      .parse((res, cb) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => cb(null, Buffer.concat(chunks)));
      });
    expect(bobDl.status).toBe(200);
    expect(bobDl.headers["content-type"]).toContain("application/pdf");
    const bobBuf = bobDl.body as Buffer;
    expect(bobBuf.subarray(0, 4).toString("utf8")).toBe("%PDF");
    const downloadedSha = crypto.createHash("sha256").update(bobBuf).digest("hex");
    expect(downloadedSha).toBe(mapAfterRetry.get(s2Id)!.pdf_sha256);

    // Revoked lifecycle: revoked certificate cannot be downloaded or publicly verified and is not overwritten on retry
    await db.query(
      `UPDATE certificates SET status = 'REVOKED', revoked_at = NOW(), revoked_reason = 'Misconduct'
       WHERE batch_id = $1 AND student_id = $2`,
      [batchId, s2Id],
    );
    const bobRevokedDl = await request(app)
      .get(`/api/student/batches/${batchId}/certificate`)
      .set("Authorization", `Bearer ${s2Token}`);
    expect(bobRevokedDl.status).toBe(403);

    const bobVerify = await request(app).get(`/api/public/verify/${mapAfterRetry.get(s2Id)!.certificate_uid}`);
    expect(bobVerify.status).toBe(404);

    // Repeated generation leaves REVOKED untouched
    await request(app).post(`/api/batches/${batchId}/certificates/generate`).set("Authorization", `Bearer ${adminToken}`);
    const bobStillRevoked = await db.query<{ status: string }>(
      `SELECT status FROM certificates WHERE batch_id = $1 AND student_id = $2`,
      [batchId, s2Id],
    );
    expect(bobStillRevoked.rows[0].status).toBe("REVOKED");

    // Template validation rejects missing required fields
    await expect(
      certificationService.renderCertificatePdf({
        certificate_uid: "",
        student_name: " ",
        program_name: "Test Program",
        sponsor: "",
        institution_name: "Inst",
        issued_at: new Date(),
        template_id: "cert-merit",
      }),
    ).rejects.toMatchObject({ status: 400, errorCode: "VALIDATION_ERROR" });

    // UID allocator retries past an existing colliding certificate_uid without failing or creating duplicates
    const uidSpy = vi
      .spyOn(certificationService, "generateCertificateUid")
      .mockReturnValueOnce(aliceUidBeforeRetry)
      .mockReturnValueOnce("EDU-UNIQUE000000000000000000000001");
    const allocated = await certificationService.allocateUniqueCertificateUid(db);
    expect(allocated).toBe("EDU-UNIQUE000000000000000000000001");
    uidSpy.mockRestore();

    // QR code generation returns valid PNG buffer containing verification URL & handles QR failure safely without issuing
    const qrRes = await certificationService.generateCertificateQrCode(aliceUidBeforeRetry);
    expect(qrRes.verifyUrl).toBe(`${env.APP_BASE_URL.replace(/\/+$/, "")}/verify/${aliceUidBeforeRetry}`);
    expect(qrRes.qrBuffer.subarray(0, 4).toString("hex")).toBe("89504e47");

    // Simulate QR failure on a fresh batch: eligible student remains ELIGIBLE (not ISSUED) and recovers on retry
    const bQrRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-03-01",
        end_date: "2027-08-30",
      });
    expect(bQrRes.status).toBe(201);
    const bQrId = bQrRes.body.data.id as number;
    await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [bQrId, s1Id]);
    await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
      bQrId,
      s1Id,
      modId,
    ]);
    const qrSess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-03-05', 'Day 1', $2) RETURNING id`,
      [bQrId, trainerId],
    );
    await db.query(`INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE)`, [
      qrSess.rows[0].id,
      s1Id,
    ]);

    const qrSpy = vi
      .spyOn(certificationService, "generateCertificateQrCode")
      .mockRejectedValueOnce(new Error("QR encoder failure"));
    const qrFailClose = await request(app)
      .post(`/api/batches/${bQrId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(qrFailClose.status).toBe(500);
    qrSpy.mockRestore();

    const qrFailRow = await db.query<{ status: string; issued_at: string | null; generation_error: string | null }>(
      `SELECT status, issued_at, generation_error FROM certificates WHERE batch_id = $1 AND student_id = $2`,
      [bQrId, s1Id],
    );
    expect(qrFailRow.rows[0]).toMatchObject({ status: "ELIGIBLE", issued_at: null });
    expect(qrFailRow.rows[0].generation_error).toContain("QR encoder failure");

    const qrRetry = await request(app)
      .post(`/api/batches/${bQrId}/retry-certification`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(qrRetry.status).toBe(200);
    expect(qrRetry.body.data.students[0].certificate_status).toBe("ISSUED");

    // Download error cases: malformed batch ID -> 400, missing batch -> 404, missing stored file on disk -> 500
    expect(
      (await request(app).get(`/api/student/batches/abc/certificate`).set("Authorization", `Bearer ${s1Token}`)).status,
    ).toBe(400);
    expect(
      (await request(app).get(`/api/student/batches/999999/certificate`).set("Authorization", `Bearer ${s1Token}`))
        .status,
    ).toBe(404);

    const qrCertPathRes = await db.query<{ storage_path: string }>(
      `SELECT storage_path FROM certificates WHERE batch_id = $1 AND student_id = $2`,
      [bQrId, s1Id],
    );
    fs.unlinkSync(path.join(tempCertsDir, path.basename(qrCertPathRes.rows[0].storage_path)));
    expect(
      (await request(app).get(`/api/student/batches/${bQrId}/certificate`).set("Authorization", `Bearer ${s1Token}`))
        .status,
    ).toBe(500);
  });

  it("handles PDF rendering & DB update failures cleanly without orphan files and verifies HMAC signatures & per-student download isolation", async () => {
    const bRes = await request(app)
      .post("/api/batches")
      .set("Authorization", `Bearer ${adminToken}`)
      .send({
        program_id: programId,
        institution_id: instId,
        course_id: courseId,
        trainer_id: trainerId,
        start_date: "2027-04-01",
        end_date: "2027-09-30",
      });
    expect(bRes.status).toBe(201);
    const batchId = bRes.body.data.id as number;

    for (const sid of [s1Id, s2Id]) {
      await db.query(`INSERT INTO batch_enrollments (batch_id, student_id) VALUES ($1, $2)`, [batchId, sid]);
      await db.query(`INSERT INTO module_progress (batch_id, student_id, module_id) VALUES ($1, $2, $3)`, [
        batchId,
        sid,
        modId,
      ]);
    }
    const sess = await db.query<{ id: number }>(
      `INSERT INTO attendance_sessions (batch_id, session_date, topic, created_by)
       VALUES ($1, '2027-04-05', 'Session 1', $2) RETURNING id`,
      [batchId, trainerId],
    );
    await db.query(
      `INSERT INTO attendance_records (session_id, student_id, present) VALUES ($1, $2, TRUE), ($1, $3, TRUE)`,
      [sess.rows[0].id, s1Id, s2Id],
    );

    const beforePdfFiles = new Set(fs.readdirSync(tempCertsDir));

    // 1. PDF generation failure on 1st eligible student leaves ELIGIBLE & writes no file
    const renderSpy = vi
      .spyOn(certificationService, "renderCertificatePdf")
      .mockRejectedValueOnce(new Error("Simulated PDFKit failure"));
    const pdfFailRes = await request(app)
      .post(`/api/batches/${batchId}/close`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(pdfFailRes.status).toBe(500);
    renderSpy.mockRestore();

    // Expect only s2 succeeded (1 new PDF file); s1 remains ELIGIBLE
    const afterPdfFailFiles = fs.readdirSync(tempCertsDir).filter((f) => !beforePdfFiles.has(f));
    expect(afterPdfFailFiles).toHaveLength(1);

    // 2. DB failure on final UPDATE certificates for s1 cleans up the newly written PDF file cleanly
    const origQuery = db.query.bind(db);
    const dbSpy = vi.spyOn(db, "query").mockImplementation(async (text: string, params?: unknown[]) => {
      if (typeof text === "string" && text.includes("UPDATE certificates") && text.includes("status = 'ISSUED'")) {
        throw new Error("Simulated DB commit failure");
      }
      return origQuery(text, params);
    });
    const dbFailRetry = await request(app)
      .post(`/api/batches/${batchId}/retry-certification`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(dbFailRetry.status).toBe(500);
    dbSpy.mockRestore();

    // No orphan PDF file left behind for s1 after DB failure
    const afterDbFailFiles = fs.readdirSync(tempCertsDir).filter((f) => !beforePdfFiles.has(f));
    expect(afterDbFailFiles).toHaveLength(1);

    // 3. Recovery retry completes s1 cleanly without altering s2
    const recovery = await request(app)
      .post(`/api/batches/${batchId}/retry-certification`)
      .set("Authorization", `Bearer ${adminToken}`);
    expect(recovery.status).toBe(200);
    expect(recovery.body.data.cert_generation_status).toBe("COMPLETED");

    const finalRows = await db.query<{
      student_id: number;
      certificate_uid: string;
      issued_at: Date | string;
      pdf_sha256: string;
      signature: string;
    }>(
      `SELECT student_id, certificate_uid, issued_at, pdf_sha256, signature
       FROM certificates WHERE batch_id = $1`,
      [batchId],
    );
    expect(finalRows.rows).toHaveLength(2);
    for (const row of finalRows.rows) {
      const issuedIso =
        row.issued_at instanceof Date ? row.issued_at.toISOString() : new Date(row.issued_at).toISOString();
      const expectedSig = crypto
        .createHmac("sha256", env.JWT_SECRET)
        .update([row.certificate_uid, row.student_id, programId, batchId, issuedIso, row.pdf_sha256].join("|"))
        .digest("hex");
      expect(row.signature).toBe(expectedSig);
    }

    // Both Alice and Bob download only their own distinct certificate PDFs matching their SHA-256 checksums
    const fetchPdf = async (token: string) => {
      const res = await request(app)
        .get(`/api/student/batches/${batchId}/certificate`)
        .set("Authorization", `Bearer ${token}`)
        .buffer(true)
        .parse((r, cb) => {
          const chunks: Buffer[] = [];
          r.on("data", (c: Buffer) => chunks.push(c));
          r.on("end", () => cb(null, Buffer.concat(chunks)));
        });
      expect(res.status).toBe(200);
      return res.body as Buffer;
    };

    const s1Pdf = await fetchPdf(s1Token);
    const s2Pdf = await fetchPdf(s2Token);
    const s1Row = finalRows.rows.find((r) => r.student_id === s1Id)!;
    const s2Row = finalRows.rows.find((r) => r.student_id === s2Id)!;
    expect(crypto.createHash("sha256").update(s1Pdf).digest("hex")).toBe(s1Row.pdf_sha256);
    expect(crypto.createHash("sha256").update(s2Pdf).digest("hex")).toBe(s2Row.pdf_sha256);
    expect(s1Row.pdf_sha256).not.toBe(s2Row.pdf_sha256);
  });
});
