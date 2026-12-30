import fs from "node:fs";
import { parse } from "csv-parse";
import { z } from "zod";
import { getDb, withTransaction } from "../db/pool.js";
import { addDuplicateOptionIssues, findDuplicateMcqOptions } from "../middleware/validate.js";
import { ApiError, ErrorCode } from "../types/api.js";

const questionBaseSchema = z.object({
  module_id: z.coerce.number().int().positive().nullable().optional().default(null),
  question_text: z.string().trim().min(1, "Question text is required").max(2000),
  option_a: z.string().trim().min(1, "Option A is required").max(500),
  option_b: z.string().trim().min(1, "Option B is required").max(500),
  option_c: z.string().trim().min(1, "Option C is required").max(500),
  option_d: z.string().trim().min(1, "Option D is required").max(500),
  correct_option: z.enum(["A", "B", "C", "D"]),
});

export const questionInputSchema = questionBaseSchema.superRefine((v, ctx) =>
  addDuplicateOptionIssues(v, ctx),
);

export const updateQuestionSchema = questionBaseSchema
  .partial()
  .extend({
    is_retired: z.boolean().optional(),
  })
  .superRefine((v, ctx) => addDuplicateOptionIssues(v, ctx));

export const testInputSchema = z.object({
  title: z.string().trim().min(1, "Test title is required").max(200),
  module_ids: z.array(z.coerce.number().int().positive()).default([]),
  question_count: z.coerce.number().int().min(1).max(200),
  duration_min: z.coerce.number().int().min(1).max(300),
  shuffle: z.boolean().default(true),
});

export const updateTestSchema = testInputSchema.partial();

export interface QuestionRow {
  id: number;
  course_id: number;
  module_id: number | null;
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_option: "A" | "B" | "C" | "D";
  is_retired: boolean;
  created_at: string;
  updated_at: string;
}

export interface TestRow {
  id: number;
  course_id: number;
  title: string;
  module_ids: number[];
  question_count: number;
  duration_min: number;
  shuffle: boolean;
  status: "DRAFT" | "READY";
  created_at: string;
  updated_at: string;
}

async function ensureCourseExists(courseId: number) {
  const res = await getDb().query<{ id: number }>(`SELECT id FROM courses WHERE id = $1`, [courseId]);
  if (!res.rows[0]) throw new ApiError(404, ErrorCode.NOT_FOUND, "Course not found.");
}

async function ensureModulesBelongToCourse(courseId: number, moduleIds: number[]) {
  if (moduleIds.length === 0) return;
  const res = await getDb().query<{ id: number }>(
    `SELECT id FROM course_modules WHERE course_id = $1 AND id = ANY($2::int[])`,
    [courseId, moduleIds],
  );
  if (res.rows.length !== new Set(moduleIds).size) {
    throw new ApiError(
      400,
      ErrorCode.VALIDATION_ERROR,
      "One or more selected modules do not belong to this course.",
    );
  }
}

async function countEligibleQuestions(courseId: number, moduleIds: number[]): Promise<number> {
  const db = getDb();
  if (moduleIds.length === 0) {
    const res = await db.query<{ count: number }>(
      `SELECT COUNT(*)::int AS count FROM question_bank
       WHERE course_id = $1 AND is_retired = FALSE`,
      [courseId],
    );
    return Number(res.rows[0]?.count ?? 0);
  }
  const res = await db.query<{ count: number }>(
    `SELECT COUNT(*)::int AS count FROM question_bank
     WHERE course_id = $1 AND is_retired = FALSE AND module_id = ANY($2::int[])`,
    [courseId, moduleIds],
  );
  return Number(res.rows[0]?.count ?? 0);
}

export const assessmentService = {
  async listQuestions(courseId: number, moduleId?: number): Promise<QuestionRow[]> {
    await ensureCourseExists(courseId);
    const params: unknown[] = [courseId];
    let moduleClause = "";
    if (moduleId !== undefined) {
      params.push(moduleId);
      moduleClause = `AND module_id = $${params.length}`;
    }
    const res = await getDb().query<QuestionRow>(
      `SELECT * FROM question_bank
       WHERE course_id = $1 ${moduleClause}
       ORDER BY id ASC`,
      params,
    );
    return res.rows;
  },

  async createQuestion(
    courseId: number,
    input: z.infer<typeof questionInputSchema>,
  ): Promise<QuestionRow> {
    await ensureCourseExists(courseId);
    if (input.module_id !== null) {
      await ensureModulesBelongToCourse(courseId, [input.module_id]);
    }
    const res = await getDb().query<QuestionRow>(
      `INSERT INTO question_bank (
         course_id, module_id, question_text, option_a, option_b, option_c, option_d, correct_option
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       RETURNING *`,
      [
        courseId,
        input.module_id,
        input.question_text,
        input.option_a,
        input.option_b,
        input.option_c,
        input.option_d,
        input.correct_option,
      ],
    );
    return res.rows[0];
  },

  async updateQuestion(
    courseId: number,
    questionId: number,
    input: z.infer<typeof updateQuestionSchema>,
  ): Promise<QuestionRow> {
    const db = getDb();
    const existingRes = await db.query<QuestionRow>(
      `SELECT * FROM question_bank WHERE id = $1 AND course_id = $2`,
      [questionId, courseId],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Question not found.");
    }

    const editsContent =
      input.question_text !== undefined ||
      input.option_a !== undefined ||
      input.option_b !== undefined ||
      input.option_c !== undefined ||
      input.option_d !== undefined ||
      input.correct_option !== undefined ||
      input.module_id !== undefined;

    if (editsContent) {
      // Editing is blocked if any open test schedule draws from this question's course/module
      const openSchedules = await db.query<{ id: number }>(
        `SELECT ts.id
         FROM test_schedules ts
         JOIN tests t ON t.id = ts.test_id
         WHERE t.course_id = $1
           AND ts.open_at <= NOW()
           AND ts.close_at >= NOW()
           AND (
             jsonb_array_length(t.module_ids) = 0
             OR ($2::int IS NOT NULL AND t.module_ids @> to_jsonb(ARRAY[$2::int]))
           )
         LIMIT 1`,
        [courseId, existing.module_id],
      );
      if (openSchedules.rows[0]) {
        throw new ApiError(
          409,
          ErrorCode.QUESTION_IN_USE,
          "This question is used in an open test. Retire this question instead.",
        );
      }
    }

    const nextModuleId = input.module_id !== undefined ? input.module_id : existing.module_id;
    if (nextModuleId !== null) {
      await ensureModulesBelongToCourse(courseId, [nextModuleId]);
    }

    const nextOptions = {
      option_a: input.option_a ?? existing.option_a,
      option_b: input.option_b ?? existing.option_b,
      option_c: input.option_c ?? existing.option_c,
      option_d: input.option_d ?? existing.option_d,
    };
    const dups = findDuplicateMcqOptions(nextOptions);
    if (dups.length > 0) {
      const fields: Record<string, string[]> = {};
      for (const d of dups) {
        fields[d.key] = [`Duplicate of Option ${d.duplicateOf}. All options must be different.`];
      }
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Options must all be different.", { fields });
    }

    const updated = await db.query<QuestionRow>(
      `UPDATE question_bank
       SET module_id = $1,
           question_text = $2,
           option_a = $3,
           option_b = $4,
           option_c = $5,
           option_d = $6,
           correct_option = $7,
           is_retired = $8,
           updated_at = NOW()
       WHERE id = $9 AND course_id = $10
       RETURNING *`,
      [
        nextModuleId,
        input.question_text ?? existing.question_text,
        nextOptions.option_a,
        nextOptions.option_b,
        nextOptions.option_c,
        nextOptions.option_d,
        input.correct_option ?? existing.correct_option,
        input.is_retired ?? existing.is_retired,
        questionId,
        courseId,
      ],
    );
    return updated.rows[0];
  },

  async importQuestionsCsv(courseId: number, filePath: string) {
    try {
      await ensureCourseExists(courseId);
      const rows: Array<Record<string, string>> = [];
      const parser = fs.createReadStream(filePath).pipe(
        parse({
          columns: (headers: string[]) => headers.map((h) => h.trim().toLowerCase()),
          skip_empty_lines: true,
          trim: true,
        }),
      );
      for await (const rec of parser) {
        rows.push(rec as Record<string, string>);
      }

      let createdCount = 0;
      const errors: Array<{ row: number; reason: string }> = [];

      for (let i = 0; i < rows.length; i++) {
        const r = rows[i];
        const parsed = questionInputSchema.safeParse({
          module_id: r.module_id ? Number(r.module_id) : null,
          question_text: r.question_text ?? "",
          option_a: r.option_a ?? "",
          option_b: r.option_b ?? "",
          option_c: r.option_c ?? "",
          option_d: r.option_d ?? "",
          correct_option: (r.correct_option ?? "").toUpperCase(),
        });
        if (!parsed.success) {
          errors.push({ row: i + 2, reason: parsed.error.issues[0]?.message ?? "Invalid MCQ row" });
          continue;
        }
        try {
          await this.createQuestion(courseId, parsed.data);
          createdCount++;
        } catch (err) {
          errors.push({ row: i + 2, reason: err instanceof Error ? err.message : "Insert failed" });
        }
      }

      return { total_rows: rows.length, created_count: createdCount, rejected_count: errors.length, errors };
    } finally {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // ignore cleanup error
      }
    }
  },

  async listQuestionFlags(status?: string) {
    const db = getDb();
    const filter = status === "OPEN" || status === "RESOLVED" ? `WHERE qf.status = $1` : "";
    const params = filter ? [status] : [];
    const res = await db.query(
      `SELECT qf.*,
              qb.course_id,
              qb.module_id,
              qb.question_text,
              u.full_name AS flagged_by_name,
              b.batch_code
       FROM question_flags qf
       JOIN question_bank qb ON qb.id = qf.question_id
       JOIN users u ON u.id = qf.flagged_by
       LEFT JOIN batches b ON b.id = qf.batch_id
       ${filter}
       ORDER BY qf.created_at DESC, qf.id DESC`,
      params,
    );
    return res.rows;
  },

  async resolveQuestionFlag(flagId: number, adminId: number, resolutionNote?: string) {
    const res = await getDb().query(
      `UPDATE question_flags
       SET status = 'RESOLVED',
           resolved_by = $1,
           resolution_note = $2,
           resolved_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [adminId, resolutionNote?.trim() ?? null, flagId],
    );
    if (!res.rows[0]) throw new ApiError(404, ErrorCode.NOT_FOUND, "Question flag not found.");
    return res.rows[0];
  },

  async listTests(courseId: number): Promise<TestRow[]> {
    await ensureCourseExists(courseId);
    const res = await getDb().query<TestRow>(
      `SELECT * FROM tests WHERE course_id = $1 ORDER BY id ASC`,
      [courseId],
    );
    return res.rows;
  },

  async createTest(courseId: number, input: z.infer<typeof testInputSchema>): Promise<TestRow> {
    await ensureCourseExists(courseId);
    const moduleIds = Array.from(new Set(input.module_ids));
    await ensureModulesBelongToCourse(courseId, moduleIds);

    const res = await getDb().query<TestRow>(
      `INSERT INTO tests (course_id, title, module_ids, question_count, duration_min, shuffle, status)
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,'DRAFT')
       RETURNING *`,
      [
        courseId,
        input.title,
        JSON.stringify(moduleIds),
        input.question_count,
        input.duration_min,
        input.shuffle,
      ],
    );
    return res.rows[0];
  },

  async updateTest(
    courseId: number,
    testId: number,
    input: z.infer<typeof updateTestSchema>,
  ): Promise<TestRow> {
    const db = getDb();
    const existingRes = await db.query<TestRow>(
      `SELECT * FROM tests WHERE id = $1 AND course_id = $2`,
      [testId, courseId],
    );
    const existing = existingRes.rows[0];
    if (!existing) throw new ApiError(404, ErrorCode.NOT_FOUND, "Test not found.");

    const moduleIds = input.module_ids !== undefined ? Array.from(new Set(input.module_ids)) : existing.module_ids;
    await ensureModulesBelongToCourse(courseId, moduleIds);
    const nextCount = input.question_count ?? existing.question_count;

    if (existing.status === "READY") {
      const available = await countEligibleQuestions(courseId, moduleIds);
      if (available < nextCount) {
        throw new ApiError(
          400,
          ErrorCode.INSUFFICIENT_BANK_QUESTIONS,
          `The selected modules have ${available} questions and this test needs ${nextCount}.`,
          { available, required: nextCount },
        );
      }
    }

    const res = await db.query<TestRow>(
      `UPDATE tests
       SET title = $1,
           module_ids = $2::jsonb,
           question_count = $3,
           duration_min = $4,
           shuffle = $5,
           updated_at = NOW()
       WHERE id = $6 AND course_id = $7
       RETURNING *`,
      [
        input.title ?? existing.title,
        JSON.stringify(moduleIds),
        nextCount,
        input.duration_min ?? existing.duration_min,
        input.shuffle ?? existing.shuffle,
        testId,
        courseId,
      ],
    );
    return res.rows[0];
  },

  async setTestStatus(testId: number, status: "DRAFT" | "READY"): Promise<TestRow> {
    const db = getDb();
    const existingRes = await db.query<TestRow>(`SELECT * FROM tests WHERE id = $1`, [testId]);
    const existing = existingRes.rows[0];
    if (!existing) throw new ApiError(404, ErrorCode.NOT_FOUND, "Test not found.");

    if (status === "READY") {
      const available = await countEligibleQuestions(existing.course_id, existing.module_ids ?? []);
      if (available < existing.question_count) {
        throw new ApiError(
          400,
          ErrorCode.INSUFFICIENT_BANK_QUESTIONS,
          `The selected modules have ${available} questions and this test needs ${existing.question_count}.`,
          { available, required: existing.question_count },
        );
      }
    }

    const updated = await db.query<TestRow>(
      `UPDATE tests SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [status, testId],
    );
    return updated.rows[0];
  },

  async scheduleTestForBatch(
    batchId: number,
    testId: number,
    openAt: string,
    closeAt: string,
    user: { id: number; role: string },
  ) {
    return withTransaction(async (client) => {
      const batchRes = await client.query<{ id: number; course_id: number; trainer_id: number }>(
        `SELECT id, course_id, trainer_id FROM batches WHERE id = $1`,
        [batchId],
      );
      const batch = batchRes.rows[0];
      if (!batch) throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
      if (user.role === "TRAINER" && batch.trainer_id !== user.id) {
        throw new ApiError(403, ErrorCode.FORBIDDEN, "You do not have access to this batch.");
      }

      const testRes = await client.query<TestRow>(`SELECT * FROM tests WHERE id = $1`, [testId]);
      const test = testRes.rows[0];
      if (!test || test.course_id !== batch.course_id) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Test not found for this batch's course.");
      }
      if (test.status !== "READY") {
        throw new ApiError(
          400,
          ErrorCode.TEST_NOT_READY,
          "Test must be marked READY by Super Admin before publishing to a batch.",
        );
      }

      const inserted = await client.query(
        `INSERT INTO test_schedules (batch_id, test_id, open_at, close_at, published_by)
         VALUES ($1,$2,$3,$4,$5)
         RETURNING *`,
        [batchId, testId, openAt, closeAt, user.id],
      );
      return inserted.rows[0];
    });
  },
};
