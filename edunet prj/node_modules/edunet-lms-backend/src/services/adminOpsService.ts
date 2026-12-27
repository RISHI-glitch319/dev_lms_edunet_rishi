import { z } from "zod";
import { getDb, withTransaction } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import { buildCsv } from "../utils/csv.js";
import { emailWorker } from "../workers/emailWorker.js";

export const createAnnouncementSchema = z
  .object({
    audience: z.enum(["PROGRAM", "BATCH", "ALL"]),
    program_id: z.coerce.number().int().positive().optional().nullable(),
    batch_ids: z.array(z.coerce.number().int().positive()).optional().default([]),
    title: z.string().trim().min(1, "Announcement title is required").max(200),
    body: z.string().trim().min(1, "Announcement message is required").max(5000),
    send_email: z.boolean().default(false),
    copy_trainers: z.boolean().default(false),
  })
  .superRefine((val, ctx) => {
    if (val.audience === "PROGRAM" && !val.program_id) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["program_id"], message: "Pick a program" });
    }
    if (val.audience === "BATCH" && val.batch_ids.length === 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["batch_ids"], message: "Pick at least one batch" });
    }
  });

export const liveSessionSchema = z
  .object({
    title: z.string().trim().min(1, "Session title is required").max(200),
    meeting_url: z.string().trim().max(500).default(""),
    starts_at: z.string().datetime(),
    ends_at: z.string().datetime(),
  })
  .refine((v) => new Date(v.ends_at) > new Date(v.starts_at), {
    path: ["ends_at"],
    message: "End time must be after start time.",
  });

export interface ReportFilters {
  program_id?: number;
  institution_id?: number;
}

export const adminOpsService = {
  async getDashboardOverview() {
    const db = getDb();
    const [programStatsRes, instStatsRes, courseStatsRes, batchStatsRes, userStatsRes, recentBatchesRes, report] =
      await Promise.all([
        db.query<{ total: number; active: number; archived: number }>(
          `SELECT
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active,
             COUNT(*) FILTER (WHERE is_active = FALSE)::int AS archived
           FROM programs`,
        ),
        db.query<{ total: number; active: number; archived: number }>(
          `SELECT
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active,
             COUNT(*) FILTER (WHERE is_active = FALSE)::int AS archived
           FROM institutions`,
        ),
        db.query<{ total: number; published: number; draft: number }>(
          `SELECT
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE is_published = TRUE)::int AS published,
             COUNT(*) FILTER (WHERE is_published = FALSE)::int AS draft
           FROM courses`,
        ),
        db.query<{ total: number; active: number; closed: number }>(
          `SELECT
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE status = 'ACTIVE')::int AS active,
             COUNT(*) FILTER (WHERE status = 'CLOSED')::int AS closed
           FROM batches`,
        ),
        db.query<{
          total: number;
          active: number;
          inactive: number;
          locked: number;
          super_admins: number;
          trainers: number;
          students: number;
          failed_invites: number;
          pending_invites: number;
        }>(
          `SELECT
             COUNT(*)::int AS total,
             COUNT(*) FILTER (WHERE is_active = TRUE)::int AS active,
             COUNT(*) FILTER (WHERE is_active = FALSE)::int AS inactive,
             COUNT(*) FILTER (WHERE is_locked = TRUE)::int AS locked,
             COUNT(*) FILTER (WHERE role = 'SUPER_ADMIN')::int AS super_admins,
             COUNT(*) FILTER (WHERE role = 'TRAINER')::int AS trainers,
             COUNT(*) FILTER (WHERE role = 'STUDENT')::int AS students,
             COUNT(*) FILTER (WHERE email_status = 'FAILED')::int AS failed_invites,
             COUNT(*) FILTER (WHERE email_status = 'PENDING')::int AS pending_invites
           FROM users`,
        ),
        db.query<{
          id: number;
          batch_code: string;
          program_id: number;
          program_name: string;
          institution_id: number;
          institution_name: string;
          trainer_name: string;
          start_date: string | Date;
          end_date: string | Date;
          status: string;
          student_count: number;
        }>(
          `SELECT
             b.id,
             b.batch_code,
             b.program_id,
             p.name AS program_name,
             b.institution_id,
             i.name AS institution_name,
             u.full_name AS trainer_name,
             b.start_date,
             b.end_date,
             b.status,
             COUNT(DISTINCT be.student_id) FILTER (WHERE be.removed_at IS NULL)::int AS student_count
           FROM batches b
           JOIN programs p ON p.id = b.program_id
           JOIN institutions i ON i.id = b.institution_id
           JOIN users u ON u.id = b.trainer_id
           LEFT JOIN batch_enrollments be ON be.batch_id = b.id
           GROUP BY b.id, p.id, i.id, u.id
           ORDER BY b.start_date DESC, b.id DESC
           LIMIT 5`,
        ),
        this.getReports({}),
      ]);

    const programs = programStatsRes.rows[0] ?? { total: 0, active: 0, archived: 0 };
    const institutions = instStatsRes.rows[0] ?? { total: 0, active: 0, archived: 0 };
    const courses = courseStatsRes.rows[0] ?? { total: 0, published: 0, draft: 0 };
    const batches = batchStatsRes.rows[0] ?? { total: 0, active: 0, closed: 0 };
    const users = userStatsRes.rows[0] ?? {
      total: 0,
      active: 0,
      inactive: 0,
      locked: 0,
      super_admins: 0,
      trainers: 0,
      students: 0,
      failed_invites: 0,
      pending_invites: 0,
    };

    const recent_batches = recentBatchesRes.rows.map((r) => ({
      ...r,
      start_date: r.start_date instanceof Date ? r.start_date.toISOString().slice(0, 10) : String(r.start_date).slice(0, 10),
      end_date: r.end_date instanceof Date ? r.end_date.toISOString().slice(0, 10) : String(r.end_date).slice(0, 10),
      student_count: Number(r.student_count ?? 0),
    }));

    return {
      programs,
      institutions,
      courses,
      batches,
      users,
      total_programs: programs.total,
      total_institutions: institutions.total,
      total_courses: courses.total,
      total_batches: batches.total,
      total_users: users.total,
      total_trainers: users.trainers,
      total_students: report.total_students,
      avg_attendance_pct: report.avg_attendance_pct,
      completion_pct: report.completion_pct,
      certification_rate_pct: report.certification_rate_pct,
      recent_batches,
      generated_at: report.generated_at,
    };
  },

  // ---------------- Module H: Analytics & CSV Export ----------------
  async getReports(filters: ReportFilters) {
    const db = getDb();

    if (filters.program_id !== undefined) {
      const progExists = await db.query<{ id: number }>(
        `SELECT id FROM programs WHERE id = $1`,
        [filters.program_id],
      );
      if (!progExists.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Program not found.");
      }
    }
    if (filters.institution_id !== undefined) {
      const instExists = await db.query<{ id: number }>(
        `SELECT id FROM institutions WHERE id = $1`,
        [filters.institution_id],
      );
      if (!instExists.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Institution not found.");
      }
    }

    const conditions: string[] = [];
    const params: unknown[] = [];

    if (filters.program_id) {
      params.push(filters.program_id);
      conditions.push(`b.program_id = $${params.length}`);
    }
    if (filters.institution_id) {
      params.push(filters.institution_id);
      conditions.push(`b.institution_id = $${params.length}`);
    }
    const where = conditions.length ? `WHERE ${conditions.join(" AND ")}` : "";
    const enrollWhere = conditions.length
      ? `WHERE ${conditions.join(" AND ")} AND be.removed_at IS NULL`
      : `WHERE be.removed_at IS NULL`;

    const programParams: unknown[] = [];
    let programJoin = `LEFT JOIN batches b ON b.program_id = p.id`;
    if (filters.institution_id !== undefined) {
      programParams.push(filters.institution_id);
      programJoin = `JOIN batches b ON b.program_id = p.id AND b.institution_id = $${programParams.length}`;
    }
    let programWhere = "";
    if (filters.program_id !== undefined) {
      programParams.push(filters.program_id);
      programWhere = `WHERE p.id = $${programParams.length}`;
    }

    const [batchesRes, distinctStudentsRes, batchesByProgramRes] = await Promise.all([
      db.query<{
        batch_id: number;
        batch_code: string;
        program_id: number;
        program_name: string;
        institution_id: number;
        institution_name: string;
        trainer_name: string;
        status: string;
        course_id: number;
        students_count: number;
        eligible_count: number;
        certified_count: number;
        total_modules: number;
      }>(
        `SELECT
           b.id AS batch_id,
           b.batch_code,
           b.program_id,
           p.name AS program_name,
           b.institution_id,
           i.name AS institution_name,
           u.full_name AS trainer_name,
           b.status,
           b.course_id,
           (SELECT COUNT(*)::int FROM batch_enrollments be WHERE be.batch_id = b.id AND be.removed_at IS NULL) AS students_count,
           (SELECT COUNT(*)::int FROM certificates cert WHERE cert.batch_id = b.id AND cert.is_eligible = TRUE AND cert.status IN ('ELIGIBLE', 'ISSUED')) AS eligible_count,
           (SELECT COUNT(*)::int FROM certificates cert WHERE cert.batch_id = b.id AND cert.status = 'ISSUED' AND cert.is_eligible = TRUE AND cert.issued_at IS NOT NULL) AS certified_count,
           (SELECT COUNT(*)::int FROM course_modules m WHERE m.course_id = b.course_id) AS total_modules
         FROM batches b
         JOIN programs p ON p.id = b.program_id
         JOIN institutions i ON i.id = b.institution_id
         JOIN users u ON u.id = b.trainer_id
         ${where}
         ORDER BY b.batch_code ASC, b.id ASC`,
        params,
      ),
      db.query<{ total_students: number }>(
        `SELECT COUNT(DISTINCT be.student_id)::int AS total_students
         FROM batch_enrollments be
         JOIN batches b ON b.id = be.batch_id
         ${enrollWhere}`,
        params,
      ),
      db.query<{
        program_id: number;
        program_name: string;
        batch_count: number;
        active_batches: number;
        closed_batches: number;
        student_count: number;
      }>(
        `SELECT
           p.id AS program_id,
           p.name AS program_name,
           COUNT(DISTINCT b.id)::int AS batch_count,
           COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'ACTIVE')::int AS active_batches,
           COUNT(DISTINCT b.id) FILTER (WHERE b.status = 'CLOSED')::int AS closed_batches,
           COUNT(DISTINCT be.student_id)::int AS student_count
         FROM programs p
         ${programJoin}
         LEFT JOIN batch_enrollments be ON be.batch_id = b.id AND be.removed_at IS NULL
         ${programWhere}
         GROUP BY p.id, p.name
         ORDER BY p.name ASC, p.id ASC`,
        programParams,
      ),
    ]);

    const rows = [];
    const progCertStats = new Map<number, { students: number; eligible: number; certified: number }>();
    let totalEnrollments = 0;
    let totalEligible = 0;
    let totalCertified = 0;
    const allStudentAttPcts: number[] = [];
    let totalCompletedSlots = 0;
    let totalModuleSlots = 0;

    for (const b of batchesRes.rows) {
      const studentsCount = Number(b.students_count);
      const eligibleCount = Number(b.eligible_count);
      const certifiedCount = Number(b.certified_count);
      const totalModules = Number(b.total_modules);

      const studentAttRes = await db.query<{ present_count: number; total_recorded: number }>(
        `SELECT
           COUNT(ar.id) FILTER (WHERE ar.present = TRUE)::int AS present_count,
           COUNT(ar.id)::int AS total_recorded
         FROM attendance_records ar
         JOIN attendance_sessions s ON s.id = ar.session_id
         JOIN batch_enrollments be ON be.batch_id = s.batch_id AND be.student_id = ar.student_id AND be.removed_at IS NULL
         WHERE s.batch_id = $1
         GROUP BY ar.student_id
         HAVING COUNT(ar.id) > 0`,
        [b.batch_id],
      );

      const batchStudentPcts = studentAttRes.rows.map(
        (r) => Math.round((Number(r.present_count) / Number(r.total_recorded)) * 1000) / 10,
      );
      allStudentAttPcts.push(...batchStudentPcts);

      const batchAttPct: number | null =
        batchStudentPcts.length === 0
          ? null
          : Math.round(
              (batchStudentPcts.reduce((sum, p) => sum + p, 0) / batchStudentPcts.length) * 10,
            ) / 10;

      let batchCompPct: number | null = null;
      if (studentsCount > 0 && totalModules > 0) {
        const compRes = await db.query<{ comp_count: number }>(
          `SELECT COUNT(DISTINCT mp.id)::int AS comp_count
           FROM module_progress mp
           JOIN course_modules cm ON cm.id = mp.module_id
           JOIN batch_enrollments be ON be.batch_id = mp.batch_id AND be.student_id = mp.student_id AND be.removed_at IS NULL
           WHERE mp.batch_id = $1 AND cm.course_id = $2`,
          [b.batch_id, b.course_id],
        );
        const compCount = Number(compRes.rows[0]?.comp_count ?? 0);
        const slotCount = studentsCount * totalModules;
        batchCompPct = Math.round((compCount / slotCount) * 1000) / 10;
        totalCompletedSlots += compCount;
        totalModuleSlots += slotCount;
      }

      const batchCertPct: number | null =
        studentsCount === 0 ? null : Math.round((certifiedCount / studentsCount) * 1000) / 10;
      const batchEligibleCertPct: number | null =
        eligibleCount === 0 ? null : Math.round((certifiedCount / eligibleCount) * 1000) / 10;

      const curProg = progCertStats.get(b.program_id) ?? { students: 0, eligible: 0, certified: 0 };
      curProg.students += studentsCount;
      curProg.eligible += eligibleCount;
      curProg.certified += certifiedCount;
      progCertStats.set(b.program_id, curProg);

      totalEnrollments += studentsCount;
      totalEligible += eligibleCount;
      totalCertified += certifiedCount;

      rows.push({
        batch_id: b.batch_id,
        batch_code: b.batch_code,
        program_id: b.program_id,
        program_name: b.program_name,
        institution_id: b.institution_id,
        institution_name: b.institution_name,
        trainer_name: b.trainer_name,
        students: studentsCount,
        students_count: studentsCount,
        attendance_pct: batchAttPct,
        completion_pct: batchCompPct,
        certification_pct: batchCertPct,
        eligible_certification_pct: batchEligibleCertPct,
        eligible_count: eligibleCount,
        certified_count: certifiedCount,
        status: b.status,
      });
    }

    const batchesByProgram = batchesByProgramRes.rows.map((p) => {
      const stats = progCertStats.get(p.program_id) ?? { students: 0, eligible: 0, certified: 0 };
      return {
        program_id: p.program_id,
        program_name: p.program_name,
        batch_count: Number(p.batch_count),
        active_batches: Number(p.active_batches),
        closed_batches: Number(p.closed_batches),
        student_count: Number(p.student_count),
        eligible_count: stats.eligible,
        certified_count: stats.certified,
        certification_pct:
          stats.students === 0 ? null : Math.round((stats.certified / stats.students) * 1000) / 10,
        eligible_certification_pct:
          stats.eligible === 0 ? null : Math.round((stats.certified / stats.eligible) * 1000) / 10,
      };
    });
    const totalPrograms = batchesByProgram.length;
    const totalStudents = Number(distinctStudentsRes.rows[0]?.total_students ?? 0);
    const avgAttendancePct =
      allStudentAttPcts.length === 0
        ? null
        : Math.round(
            (allStudentAttPcts.reduce((sum, p) => sum + p, 0) / allStudentAttPcts.length) * 10,
          ) / 10;
    const completionPct =
      totalModuleSlots === 0 ? null : Math.round((totalCompletedSlots / totalModuleSlots) * 1000) / 10;
    const certificationRatePct =
      totalEnrollments === 0 ? null : Math.round((totalCertified / totalEnrollments) * 1000) / 10;
    const eligibleCertificationRatePct =
      totalEligible === 0 ? null : Math.round((totalCertified / totalEligible) * 1000) / 10;

    const activeBatches = rows.filter((r) => r.status === "ACTIVE").length;
    const closedBatches = rows.filter((r) => r.status === "CLOSED").length;
    const generatedAt = new Date().toISOString();

    return {
      filters: {
        program_id: filters.program_id ?? null,
        institution_id: filters.institution_id ?? null,
      },
      total_programs: totalPrograms,
      total_batches: rows.length,
      total_students: totalStudents,
      avg_attendance_pct: avgAttendancePct,
      completion_pct: completionPct,
      certification_rate_pct: certificationRatePct,
      eligible_certification_rate_pct: eligibleCertificationRatePct,
      batches_by_program: batchesByProgram,
      rows,
      generated_at: generatedAt,
      // Preserved structured envelope for existing admin API consumers/tests
      totals: {
        total_programs: totalPrograms,
        total_batches: rows.length,
        active_batches: activeBatches,
        closed_batches: closedBatches,
        total_students: totalStudents,
        eligible_students: totalEligible,
        certified_students: totalCertified,
        avg_attendance_pct: avgAttendancePct,
        avg_completion_pct: completionPct,
        certification_rate_pct: certificationRatePct,
        eligible_certification_rate_pct: eligibleCertificationRatePct,
      },
      batches: rows,
    };
  },

  async exportReportsCsv(filters: ReportFilters): Promise<string> {
    const report = await this.getReports(filters);
    const batchTable = buildCsv(
      [
        "batch_code",
        "program",
        "institution",
        "students",
        "attendance_pct",
        "completion_pct",
        "certification_pct",
        "trainer",
        "status",
      ],
      report.rows.map((b) => [
        b.batch_code,
        b.program_name,
        b.institution_name,
        b.students,
        b.attendance_pct,
        b.completion_pct,
        b.certification_pct,
        b.trainer_name,
        b.status,
      ]),
    );
    const summaryTable = buildCsv(
      ["metric", "value"],
      [
        ["total_programs", report.total_programs],
        ["total_batches", report.total_batches],
        ["total_students", report.total_students],
        ["avg_attendance_pct", report.avg_attendance_pct],
        ["completion_pct", report.completion_pct],
        ["certification_rate_pct", report.certification_rate_pct],
      ],
    );
    return "\uFEFF" + batchTable + "\r\n" + summaryTable;
  },

  // ---------------- Module I: Requests, Announcements, Messages, Live Classes ----------------
  async listRequests(status?: string) {
    const filter =
      status === "OPEN" || status === "APPROVED" || status === "REJECTED"
        ? `WHERE ar.status = $1`
        : "";
    const params = filter ? [status] : [];
    const res = await getDb().query(
      `SELECT ar.*,
              req_user.full_name AS requester_name,
              req_user.role AS requester_role,
              stu.full_name AS student_name,
              stu.email AS student_email,
              b.batch_code,
              tb.batch_code AS target_batch_code
       FROM admin_requests ar
       JOIN users req_user ON req_user.id = ar.requested_by
       JOIN users stu ON stu.id = ar.student_id
       LEFT JOIN batches b ON b.id = ar.batch_id
       LEFT JOIN batches tb ON tb.id = ar.target_batch_id
       ${filter}
       ORDER BY ar.created_at DESC, ar.id DESC`,
      params,
    );
    return res.rows;
  },

  async decideRequest(
    requestId: number,
    decision: "APPROVED" | "REJECTED",
    adminId: number,
    decisionNote?: string,
  ) {
    return withTransaction(async (client) => {
      const reqRes = await client.query<{
        id: number;
        type: "REMOVE" | "MOVE" | "FIX_DETAILS" | "PROFILE_CORRECTION";
        requested_by: number;
        student_id: number;
        batch_id: number | null;
        target_batch_id: number | null;
        payload_json: Record<string, unknown>;
        status: string;
      }>(`SELECT * FROM admin_requests WHERE id = $1 FOR UPDATE`, [requestId]);
      const reqRow = reqRes.rows[0];
      if (!reqRow) throw new ApiError(404, ErrorCode.NOT_FOUND, "Admin request not found.");
      if (reqRow.status !== "OPEN") {
        throw new ApiError(409, ErrorCode.CONFLICT, "This request has already been decided.");
      }

      if (decision === "APPROVED") {
        if (reqRow.type === "REMOVE") {
          if (!reqRow.batch_id) {
            throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Remove request is missing batch_id.");
          }
          await client.query(
            `UPDATE batch_enrollments SET removed_at = NOW()
             WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
            [reqRow.batch_id, reqRow.student_id],
          );
        } else if (reqRow.type === "MOVE") {
          if (!reqRow.batch_id || !reqRow.target_batch_id) {
            throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Move request requires batch_id and target_batch_id.");
          }
          const batchesRes = await client.query<{ id: number; program_id: number }>(
            `SELECT id, program_id FROM batches WHERE id = ANY($1::int[])`,
            [[reqRow.batch_id, reqRow.target_batch_id]],
          );
          const src = batchesRes.rows.find((b) => b.id === reqRow.batch_id);
          const dst = batchesRes.rows.find((b) => b.id === reqRow.target_batch_id);
          if (!src || !dst || src.program_id !== dst.program_id) {
            throw new ApiError(
              400,
              ErrorCode.VALIDATION_ERROR,
              "Target batch must belong to the same program.",
            );
          }

          await client.query(
            `UPDATE batch_enrollments SET removed_at = NOW()
             WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
            [reqRow.batch_id, reqRow.student_id],
          );
          await client.query(
            `INSERT INTO batch_enrollments (batch_id, student_id, removed_at)
             VALUES ($1, $2, NULL)
             ON CONFLICT (batch_id, student_id)
             DO UPDATE SET removed_at = NULL, enrolled_at = NOW()`,
            [reqRow.target_batch_id, reqRow.student_id],
          );
        } else if (reqRow.type === "FIX_DETAILS" || reqRow.type === "PROFILE_CORRECTION") {
          const p = reqRow.payload_json ?? {};
          const userRes = await client.query<{
            full_name: string;
            phone: string | null;
            year: number | null;
            branch: string | null;
            gender: string | null;
          }>(`SELECT full_name, phone, year, branch, gender FROM users WHERE id = $1`, [reqRow.student_id]);
          const u = userRes.rows[0];
          if (!u) throw new ApiError(404, ErrorCode.NOT_FOUND, "Student not found.");

          await client.query(
            `UPDATE users
             SET full_name = $1,
                 phone = $2,
                 year = $3,
                 branch = $4,
                 gender = $5,
                 updated_at = NOW()
             WHERE id = $6`,
            [
              typeof p.full_name === "string" && p.full_name.trim() ? p.full_name.trim() : u.full_name,
              typeof p.phone === "string" ? p.phone.trim() : u.phone,
              p.year !== undefined && p.year !== null ? Number(p.year) : u.year,
              typeof p.branch === "string" ? p.branch.trim() : u.branch,
              typeof p.gender === "string" ? p.gender.trim().toUpperCase() : u.gender,
              reqRow.student_id,
            ],
          );
        }
      }

      const updated = await client.query(
        `UPDATE admin_requests
         SET status = $1,
             decided_by = $2,
             decision_note = $3,
             decided_at = NOW()
         WHERE id = $4
         RETURNING *`,
        [decision, adminId, decisionNote?.trim() ?? null, requestId],
      );

      await client.query(
        `INSERT INTO notifications (user_id, title, body)
         VALUES ($1, $2, $3)`,
        [
          reqRow.requested_by,
          `Request ${decision === "APPROVED" ? "Approved" : "Rejected"}`,
          decisionNote?.trim()
            ? `Your ${reqRow.type} request was ${decision.toLowerCase()}: ${decisionNote.trim()}`
            : `Your ${reqRow.type} request was ${decision.toLowerCase()}.`,
        ],
      );

      return updated.rows[0];
    });
  },

  async createAnnouncement(authorId: number, input: z.infer<typeof createAnnouncementSchema>) {
    const { announcement, recipients } = await withTransaction(async (client) => {
      let targetBatchIds: number[] = [];
      if (input.audience === "PROGRAM" && input.program_id) {
        const res = await client.query<{ id: number }>(
          `SELECT id FROM batches WHERE program_id = $1`,
          [input.program_id],
        );
        targetBatchIds = res.rows.map((r) => r.id);
      } else if (input.audience === "BATCH") {
        targetBatchIds = input.batch_ids;
      }

      const annRes = await client.query(
        `INSERT INTO announcements (author_id, audience, program_id, batch_ids, title, body, send_email, copy_trainers)
         VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)
         RETURNING *`,
        [
          authorId,
          input.audience,
          input.program_id ?? null,
          JSON.stringify(targetBatchIds),
          input.title,
          input.body,
          input.send_email,
          input.copy_trainers,
        ],
      );

      let recipientUsers: Array<{ id: number; email: string; full_name: string }> = [];
      if (input.audience === "ALL") {
        const res = await client.query<{ id: number; email: string; full_name: string }>(
          `SELECT id, email, full_name FROM users
           WHERE is_active = TRUE AND (role = 'STUDENT' OR ($1 = TRUE AND role = 'TRAINER'))`,
          [input.copy_trainers],
        );
        recipientUsers = res.rows;
      } else if (targetBatchIds.length > 0) {
        const res = await client.query<{ id: number; email: string; full_name: string }>(
          `SELECT DISTINCT u.id, u.email, u.full_name
           FROM users u
           WHERE u.is_active = TRUE AND (
             u.id IN (
               SELECT be.student_id FROM batch_enrollments be
               WHERE be.batch_id = ANY($1::int[]) AND be.removed_at IS NULL
             )
             OR ($2 = TRUE AND u.id IN (
               SELECT b.trainer_id FROM batches b WHERE b.id = ANY($1::int[])
             ))
           )`,
          [targetBatchIds, input.copy_trainers],
        );
        recipientUsers = res.rows;
      }

      for (const rec of recipientUsers) {
        await client.query(
          `INSERT INTO notifications (user_id, title, body) VALUES ($1, $2, $3)`,
          [rec.id, input.title, input.body],
        );
      }

      return { announcement: annRes.rows[0], recipients: recipientUsers };
    });

    if (input.send_email && recipients.length > 0) {
      for (const rec of recipients) {
        emailWorker.enqueuePasswordReset({
          userId: rec.id,
          email: rec.email,
          fullName: rec.full_name,
          resetUrl: `${input.title}: ${input.body}`,
        });
      }
    }

    return { announcement, recipient_count: recipients.length };
  },

  async listMessages() {
    const res = await getDb().query(
      `SELECT m.*,
              b.batch_code,
              s.full_name AS sender_name,
              s.role AS sender_role,
              r.full_name AS recipient_name,
              r.role AS recipient_role
       FROM messages m
       JOIN batches b ON b.id = m.batch_id
       JOIN users s ON s.id = m.sender_id
       JOIN users r ON r.id = m.recipient_id
       ORDER BY m.created_at DESC, m.id DESC`,
    );
    return res.rows;
  },

  async listLiveSessions(batchId: number, user: { id: number; role: string }) {
    const db = getDb();
    const batchRes = await db.query<{ id: number; trainer_id: number }>(
      `SELECT id, trainer_id FROM batches WHERE id = $1`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    if (user.role === "TRAINER" && batch.trainer_id !== user.id) {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to this batch.");
    }
    if (user.role === "STUDENT") {
      const enr = await db.query<{ id: number }>(
        `SELECT id FROM batch_enrollments WHERE batch_id = $1 AND student_id = $2 AND removed_at IS NULL`,
        [batchId, user.id],
      );
      if (!enr.rows[0]) throw new ApiError(403, ErrorCode.FORBIDDEN, "You are not enrolled in this batch.");
    }

    const res = await db.query(
      `SELECT * FROM live_sessions WHERE batch_id = $1 ORDER BY starts_at ASC`,
      [batchId],
    );
    return res.rows;
  },

  async createLiveSession(
    batchId: number,
    input: z.infer<typeof liveSessionSchema>,
    user: { id: number; role: string },
  ) {
    const db = getDb();
    const batchRes = await db.query<{ id: number; trainer_id: number }>(
      `SELECT id, trainer_id FROM batches WHERE id = $1`,
      [batchId],
    );
    const batch = batchRes.rows[0];
    if (!batch) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
    if (user.role === "TRAINER" && batch.trainer_id !== user.id) {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "Trainers may only schedule classes for their own batches.");
    }

    const res = await db.query(
      `INSERT INTO live_sessions (batch_id, title, meeting_url, starts_at, ends_at, created_by)
       VALUES ($1,$2,$3,$4,$5,$6)
       RETURNING *`,
      [batchId, input.title, input.meeting_url, input.starts_at, input.ends_at, user.id],
    );
    return res.rows[0];
  },

  async deleteLiveSession(sessionId: number, user: { id: number; role: string }) {
    const db = getDb();
    const res = await db.query<{ id: number; trainer_id: number }>(
      `SELECT ls.id, b.trainer_id
       FROM live_sessions ls
       JOIN batches b ON b.id = ls.batch_id
       WHERE ls.id = $1`,
      [sessionId],
    );
    const row = res.rows[0];
    if (!row) throw new ApiError(404, ErrorCode.NOT_FOUND, "Live session not found.");
    if (user.role === "TRAINER" && row.trainer_id !== user.id) {
      throw new ApiError(403, ErrorCode.FORBIDDEN, "Trainers may only delete sessions in their own batches.");
    }
    await db.query(`DELETE FROM live_sessions WHERE id = $1`, [sessionId]);
  },
};
