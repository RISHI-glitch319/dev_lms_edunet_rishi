import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { env } from "../config/env.js";
import { getDb, withTransaction, type Queryable } from "../db/pool.js";
import { verifyPdfMagicBytes } from "../middleware/upload.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { CourseModuleRow, CourseRow, Role } from "../types/domain.js";
import { isSafeHttpUrl } from "../utils/url.js";
import {
  deleteFromSupabaseStorage,
  downloadFromSupabaseStorage,
  fromSupabaseRef,
  isSupabaseRef,
  isSupabaseStorageEnabled,
  toSupabaseRef,
  uploadToSupabaseStorage,
} from "./storageService.js";

const parseSequenceOrder = (raw: number | string | undefined): number | undefined => {
  if (raw === undefined || raw === null || String(raw).trim() === "") return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "sequence_order must be a positive integer.", {
      fields: { sequence_order: ["Must be an integer greater than or equal to 1."] },
    });
  }
  return parsed;
};

const moveModuleToPosition = async (
  client: Queryable,
  courseId: number,
  targetModuleId: number,
  desiredOrder: number,
): Promise<void> => {
  const res = await client.query<{ id: number }>(
    `SELECT id FROM course_modules WHERE course_id = $1 ORDER BY sequence_order ASC, id ASC`,
    [courseId],
  );
  const ordered = res.rows.map((r) => r.id).filter((id) => id !== targetModuleId);
  const clampedIdx = Math.max(0, Math.min(desiredOrder - 1, ordered.length));
  ordered.splice(clampedIdx, 0, targetModuleId);

  for (let i = 0; i < ordered.length; i++) {
    await client.query(
      `UPDATE course_modules SET sequence_order = $1, updated_at = NOW() WHERE id = $2 AND course_id = $3`,
      [i + 1, ordered[i], courseId],
    );
  }
};

const courseCodeSchema = z
  .string()
  .trim()
  .min(1, "Course code is required")
  .max(50, "Course code must be 50 characters or fewer")
  .regex(/^[A-Za-z0-9-]+$/, "Course code can only contain letters, numbers, and hyphens")
  .transform((v) => v.toUpperCase());

export const createCourseSchema = z.object({
  course_code: z
    .union([courseCodeSchema, z.literal("")])
    .optional()
    .transform((v) => (v ? v : undefined)),
  title: z.string().trim().min(1, "Course title is required").max(200),
  description: z.string().trim().max(2000).default(""),
});

export const updateCourseSchema = z.object({
  course_code: courseCodeSchema.optional(),
  title: z.string().trim().min(1, "Course title is required").max(200).optional(),
  description: z.string().trim().max(2000).optional(),
});

async function generateNextCourseCode(client: Queryable): Promise<string> {
  const res = await client.query<{ max_id: number }>(`SELECT COALESCE(MAX(id), 0)::int AS max_id FROM courses`);
  let seq = Number(res.rows[0]?.max_id ?? 0) + 1;
  for (let attempt = 0; attempt < 100; attempt++) {
    const candidate = `CRS-${String(seq).padStart(3, "0")}`;
    const exists = await client.query<{ id: number }>(
      `SELECT id FROM courses WHERE UPPER(course_code) = UPPER($1)`,
      [candidate],
    );
    if (!exists.rows[0]) return candidate;
    seq += 1;
  }
  return `CRS-${Date.now()}`;
}

export const reorderModulesSchema = z.object({
  module_ids: z.array(z.coerce.number().int().positive()).min(1, "Provide module_ids to reorder"),
});

const safeUnlink = (filePath: string) => {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    // ignore cleanup error
  }
};

const isLocalPdfRef = (materialUrl: string) => materialUrl.startsWith("local:");
const isStoredPdfRef = (materialUrl: string) => isLocalPdfRef(materialUrl) || isSupabaseRef(materialUrl);
const localPdfFilename = (materialUrl: string) => path.basename(materialUrl.slice("local:".length));

const deleteStoredPdfRef = async (ref: string): Promise<void> => {
  if (isSupabaseRef(ref)) {
    await deleteFromSupabaseStorage([fromSupabaseRef(ref)]);
  } else if (isLocalPdfRef(ref)) {
    safeUnlink(path.join(env.MODULES_DIR, localPdfFilename(ref)));
  }
};

const persistUploadedModulePdf = async (file: Express.Multer.File): Promise<string> => {
  if (!isSupabaseStorageEnabled()) {
    return `local:${file.filename}`;
  }
  const objectKey = await uploadToSupabaseStorage(
    `modules/${file.filename}`,
    file.path,
    "application/pdf",
  );
  safeUnlink(file.path);
  return toSupabaseRef(objectKey);
};

const serializeModule = (
  m: CourseModuleRow,
): CourseModuleRow & {
  file_name: string | null;
  file_size: number | null;
  video_url: string | null;
  materials: Array<{ type: "PDF" | "VIDEO_LINK"; url: string; title: string }>;
} => {
  const size = m.file_size_bytes === null ? null : Number(m.file_size_bytes);
  const materialUrl = isStoredPdfRef(m.material_url)
    ? `/api/courses/${m.course_id}/modules/${m.id}/material`
    : m.material_url;
  const videoUrl = m.video_url?.trim() || null;
  const materials: Array<{ type: "PDF" | "VIDEO_LINK"; url: string; title: string }> = [];
  if (m.material_type === "PDF" && materialUrl) {
    materials.push({ type: "PDF", url: materialUrl, title: m.original_filename ?? m.title });
    if (videoUrl) {
      materials.push({ type: "VIDEO_LINK", url: videoUrl, title: m.title });
    }
  } else if (m.material_type === "VIDEO_LINK" && materialUrl) {
    materials.push({ type: "VIDEO_LINK", url: materialUrl, title: m.title });
  } else if (videoUrl) {
    materials.push({ type: "VIDEO_LINK", url: videoUrl, title: m.title });
  }
  return {
    ...m,
    file_size_bytes: size,
    file_name: m.original_filename,
    file_size: size,
    material_url: materialUrl,
    video_url: videoUrl,
    materials,
  };
};

export const courseService = {
  async list(role: Role, publishedOnly = false): Promise<CourseRow[]> {
    const filterPublished = role !== "SUPER_ADMIN" || publishedOnly;
    const whereClause = filterPublished ? "WHERE c.is_published = TRUE" : "";
    const res = await getDb().query<CourseRow>(
      `SELECT c.*,
              COALESCE(COUNT(m.id), 0)::int AS module_count
       FROM courses c
       LEFT JOIN course_modules m ON m.course_id = c.id
       ${whereClause}
       GROUP BY c.id
       ORDER BY c.created_at DESC, c.id DESC`,
    );
    return res.rows;
  },

  async getById(id: number, role: Role): Promise<CourseRow & { modules: CourseModuleRow[] }> {
    const db = getDb();
    const courseRes = await db.query<CourseRow>(`SELECT * FROM courses WHERE id = $1`, [id]);
    const course = courseRes.rows[0];
    if (!course) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Course not found.");
    }
    // Unpublished courses return 404 to students and trainers (Super Admin PDF p.12)
    if (!course.is_published && role !== "SUPER_ADMIN") {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Course not found.");
    }

    const modulesRes = await db.query<CourseModuleRow>(
      `SELECT * FROM course_modules
       WHERE course_id = $1
       ORDER BY sequence_order ASC, id ASC`,
      [id],
    );
    return {
      ...course,
      module_count: modulesRes.rows.length,
      modules: modulesRes.rows.map(serializeModule),
    };
  },

  async create(input: z.infer<typeof createCourseSchema>): Promise<CourseRow> {
    const db = getDb();
    let courseCode = input.course_code;
    if (courseCode) {
      const dup = await db.query<{ id: number }>(
        `SELECT id FROM courses WHERE UPPER(course_code) = UPPER($1)`,
        [courseCode],
      );
      if (dup.rows[0]) {
        throw new ApiError(
          409,
          ErrorCode.DUPLICATE_COURSE_CODE,
          `A course with code "${courseCode}" already exists.`,
          { field: "course_code" },
        );
      }
    } else {
      courseCode = await generateNextCourseCode(db);
    }
    const res = await db.query<CourseRow>(
      `INSERT INTO courses (course_code, title, description, is_published)
       VALUES ($1, $2, $3, FALSE)
       RETURNING *`,
      [courseCode, input.title, input.description],
    );
    return { ...res.rows[0], module_count: 0 };
  },

  async update(id: number, input: z.infer<typeof updateCourseSchema>): Promise<CourseRow> {
    const existing = await this.getById(id, "SUPER_ADMIN");
    const nextCode = input.course_code ?? existing.course_code;
    if (nextCode && nextCode.toUpperCase() !== String(existing.course_code ?? "").toUpperCase()) {
      const dup = await getDb().query<{ id: number }>(
        `SELECT id FROM courses WHERE UPPER(course_code) = UPPER($1) AND id <> $2`,
        [nextCode, id],
      );
      if (dup.rows[0]) {
        throw new ApiError(
          409,
          ErrorCode.DUPLICATE_COURSE_CODE,
          `A course with code "${nextCode}" already exists.`,
          { field: "course_code" },
        );
      }
    }
    const res = await getDb().query<CourseRow>(
      `UPDATE courses
       SET course_code = $1, title = $2, description = $3, updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [nextCode, input.title ?? existing.title, input.description ?? existing.description, id],
    );
    return { ...res.rows[0], module_count: existing.module_count };
  },

  async addModule(
    courseId: number,
    payload: {
      title?: string;
      material_type?: string;
      material_url?: string;
      video_url?: string;
      sequence_order?: number | string;
    },
    file?: Express.Multer.File,
  ): Promise<CourseModuleRow> {
    // Verify course exists first (clean up file if invalid)
    try {
      await this.getById(courseId, "SUPER_ADMIN");
    } catch (err) {
      if (file) safeUnlink(file.path);
      throw err;
    }

    const title = typeof payload.title === "string" ? payload.title.trim() : "";
    if (!title) {
      if (file) safeUnlink(file.path);
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Module title is required.", {
        fields: { title: ["Module title is required."] },
      });
    }

    const rawUrl = typeof payload.material_url === "string" ? payload.material_url.trim() : "";
    const explicitVideoUrl = typeof payload.video_url === "string" ? payload.video_url.trim() : "";
    const rawType = typeof payload.material_type === "string" ? payload.material_type.trim().toUpperCase() : undefined;

    if (rawType !== undefined && rawType !== "PDF" && rawType !== "VIDEO_LINK") {
      if (file) safeUnlink(file.path);
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "material_type must be PDF or VIDEO_LINK.",
      );
    }

    if (explicitVideoUrl && !isSafeHttpUrl(explicitVideoUrl)) {
      if (file) safeUnlink(file.path);
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "Enter a valid http:// or https:// video link.",
        { fields: { video_url: ["Must be a valid http:// or https:// URL."] } },
      );
    }

    let materialType: "PDF" | "VIDEO_LINK";
    let storedUrl: string;
    let storedVideoUrl: string | null = null;
    let originalFilename: string | null = null;
    let fileSizeBytes: number | null = null;

    if (file) {
      if (rawType === "VIDEO_LINK" && !explicitVideoUrl) {
        safeUnlink(file.path);
        throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "PDF upload requires material_type=PDF.");
      }
      if (!verifyPdfMagicBytes(file.path)) {
        safeUnlink(file.path);
        throw new ApiError(
          400,
          ErrorCode.INVALID_FILE_TYPE,
          "Uploaded file is not a valid PDF document.",
        );
      }
      try {
        storedUrl = await persistUploadedModulePdf(file);
      } catch (err) {
        safeUnlink(file.path);
        throw err;
      }
      materialType = "PDF";
      storedVideoUrl = explicitVideoUrl || null;
      originalFilename = file.originalname;
      fileSizeBytes = file.size;
    } else if (rawType === "PDF") {
      if (rawUrl && isSafeHttpUrl(rawUrl)) {
        materialType = "PDF";
        storedUrl = rawUrl;
        storedVideoUrl = explicitVideoUrl || null;
      } else {
        throw new ApiError(
          400,
          ErrorCode.VALIDATION_ERROR,
          "Upload a PDF file or provide a valid http:// or https:// PDF URL.",
        );
      }
    } else {
      const candidateVideo = explicitVideoUrl || rawUrl;
      if (!candidateVideo || !isSafeHttpUrl(candidateVideo)) {
        throw new ApiError(
          400,
          ErrorCode.VALIDATION_ERROR,
          "Upload a PDF file, provide a valid http:// or https:// video link, or both.",
          { fields: { material_url: ["Must be a valid http:// or https:// URL."] } },
        );
      }
      materialType = "VIDEO_LINK";
      storedUrl = candidateVideo;
      storedVideoUrl = null;
    }

    let desiredOrder: number | undefined;
    try {
      desiredOrder = parseSequenceOrder(payload.sequence_order);
    } catch (err) {
      if (file) safeUnlink(file.path);
      if (isSupabaseRef(storedUrl)) await deleteStoredPdfRef(storedUrl);
      throw err;
    }

    let created: CourseModuleRow;
    try {
      created = await withTransaction(async (client) => {
        const maxRes = await client.query<{ max_order: number }>(
          `SELECT COALESCE(MAX(sequence_order), 0)::int AS max_order
           FROM course_modules WHERE course_id = $1`,
          [courseId],
        );
        const nextOrder = Number(maxRes.rows[0]?.max_order ?? 0) + 1;
        const inserted = await client.query<CourseModuleRow>(
          `INSERT INTO course_modules (
             course_id, title, sequence_order, material_type, material_url, video_url,
             original_filename, file_size_bytes
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
           RETURNING *`,
          [courseId, title, nextOrder, materialType, storedUrl, storedVideoUrl, originalFilename, fileSizeBytes],
        );
        const row = inserted.rows[0];
        if (desiredOrder !== undefined && desiredOrder < nextOrder) {
          await moveModuleToPosition(client, courseId, row.id, desiredOrder);
          const refreshed = await client.query<CourseModuleRow>(
            `SELECT * FROM course_modules WHERE id = $1`,
            [row.id],
          );
          return refreshed.rows[0];
        }
        return row;
      });
    } catch (err) {
      if (file) safeUnlink(file.path);
      if (isSupabaseRef(storedUrl)) await deleteStoredPdfRef(storedUrl);
      throw err;
    }

    return serializeModule(created);
  },

  async updateModule(
    courseId: number,
    moduleId: number,
    payload: {
      title?: string;
      material_type?: string;
      material_url?: string;
      video_url?: string;
      remove_pdf?: string | boolean;
      sequence_order?: number | string;
    },
    file?: Express.Multer.File,
  ): Promise<CourseModuleRow> {
    const db = getDb();
    const res = await db.query<CourseModuleRow>(
      `SELECT * FROM course_modules WHERE id = $1 AND course_id = $2`,
      [moduleId, courseId],
    );
    const existing = res.rows[0];
    if (!existing) {
      if (file) safeUnlink(file.path);
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Module not found.");
    }

    let desiredOrder: number | undefined;
    try {
      desiredOrder = parseSequenceOrder(payload.sequence_order);
    } catch (err) {
      if (file) safeUnlink(file.path);
      throw err;
    }

    if (payload.title !== undefined && (typeof payload.title !== "string" || !payload.title.trim())) {
      if (file) safeUnlink(file.path);
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Module title is required.", {
        fields: { title: ["Module title is required."] },
      });
    }

    const nextTitle =
      typeof payload.title === "string" ? payload.title.trim() : existing.title;
    if (payload.material_type !== undefined && typeof payload.material_type !== "string") {
      if (file) safeUnlink(file.path);
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "material_type must be PDF or VIDEO_LINK.");
    }

    const hasVideoUrlField = payload.video_url !== undefined;
    const explicitVideoUrl = typeof payload.video_url === "string" ? payload.video_url.trim() : undefined;
    if (explicitVideoUrl && !isSafeHttpUrl(explicitVideoUrl)) {
      if (file) safeUnlink(file.path);
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "Enter a valid http:// or https:// video link.",
        { fields: { video_url: ["Must be a valid http:// or https:// URL."] } },
      );
    }

    const removePdf = payload.remove_pdf === true || payload.remove_pdf === "true";
    const rawUrl = typeof payload.material_url === "string" ? payload.material_url.trim() : undefined;
    const rawType = payload.material_type?.trim().toUpperCase();
    if (rawType !== undefined && rawType !== "PDF" && rawType !== "VIDEO_LINK") {
      if (file) safeUnlink(file.path);
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "material_type must be PDF or VIDEO_LINK.");
    }

    let nextType: "PDF" | "VIDEO_LINK" = existing.material_type;
    let nextUrl = existing.material_url;
    let nextVideoUrl: string | null = existing.video_url?.trim() || null;
    let nextFilename = existing.original_filename;
    let nextSize = existing.file_size_bytes;
    let oldRefToDelete: string | null = null;
    let newUploadedRef: string | null = null;

    if (file) {
      if (rawType === "VIDEO_LINK" && !hasVideoUrlField) {
        safeUnlink(file.path);
        throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "PDF upload requires material_type=PDF.");
      }
      if (!verifyPdfMagicBytes(file.path)) {
        safeUnlink(file.path);
        throw new ApiError(400, ErrorCode.INVALID_FILE_TYPE, "Uploaded file is not a valid PDF document.");
      }
      if (isStoredPdfRef(existing.material_url)) {
        oldRefToDelete = existing.material_url;
      }
      try {
        nextUrl = await persistUploadedModulePdf(file);
        if (isSupabaseRef(nextUrl)) newUploadedRef = nextUrl;
      } catch (err) {
        safeUnlink(file.path);
        throw err;
      }
      nextType = "PDF";
      nextFilename = file.originalname;
      nextSize = file.size;
      if (hasVideoUrlField) {
        nextVideoUrl = explicitVideoUrl || null;
      } else if (existing.material_type === "VIDEO_LINK" && existing.material_url) {
        nextVideoUrl = existing.material_url;
      }
    } else if (hasVideoUrlField || removePdf) {
      const effectiveVideo = hasVideoUrlField
        ? (explicitVideoUrl || null)
        : existing.material_type === "VIDEO_LINK"
          ? existing.material_url
          : nextVideoUrl;
      const keepingPdf = existing.material_type === "PDF" && !removePdf;
      if (keepingPdf) {
        nextType = "PDF";
        nextVideoUrl = effectiveVideo;
      } else if (effectiveVideo) {
        if (isStoredPdfRef(existing.material_url)) {
          oldRefToDelete = existing.material_url;
        }
        nextType = "VIDEO_LINK";
        nextUrl = effectiveVideo;
        nextVideoUrl = null;
        nextFilename = null;
        nextSize = null;
      } else {
        throw new ApiError(
          400,
          ErrorCode.VALIDATION_ERROR,
          "Keep at least one material (a PDF file or a valid video link).",
        );
      }
    } else {
      nextType = (rawType ?? existing.material_type) as "PDF" | "VIDEO_LINK";
      if (nextType === "VIDEO_LINK" && rawUrl !== undefined) {
        if (!isSafeHttpUrl(rawUrl)) {
          throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Enter a valid http:// or https:// video link.");
        }
        if (isStoredPdfRef(existing.material_url)) {
          oldRefToDelete = existing.material_url;
        }
        nextUrl = rawUrl;
        nextVideoUrl = null;
        nextFilename = null;
        nextSize = null;
      } else if (nextType === "VIDEO_LINK" && existing.material_type === "PDF") {
        throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "Enter a valid http:// or https:// video link.");
      } else if (nextType === "PDF" && rawUrl !== undefined) {
        const localExpectedUrl = `/api/courses/${courseId}/modules/${moduleId}/material`;
        if (isStoredPdfRef(existing.material_url) && rawUrl === localExpectedUrl) {
          // Keeping existing uploaded stored PDF reference untouched
        } else if (isSafeHttpUrl(rawUrl)) {
          if (isStoredPdfRef(existing.material_url)) {
            oldRefToDelete = existing.material_url;
          }
          nextUrl = rawUrl;
          nextFilename = null;
          nextSize = null;
        } else {
          throw new ApiError(
            400,
            ErrorCode.VALIDATION_ERROR,
            "Upload a PDF file or provide a valid http:// or https:// PDF URL.",
          );
        }
      } else if (nextType === "PDF" && existing.material_type !== "PDF") {
        throw new ApiError(
          400,
          ErrorCode.VALIDATION_ERROR,
          "Upload a PDF file or provide a valid http:// or https:// PDF URL when switching to PDF.",
        );
      }
    }

    let updated: CourseModuleRow;
    try {
      updated = await withTransaction(async (client) => {
        const rowRes = await client.query<CourseModuleRow>(
          `UPDATE course_modules
           SET title = $1,
               material_type = $2,
               material_url = $3,
               video_url = $4,
               original_filename = $5,
               file_size_bytes = $6,
               updated_at = NOW()
           WHERE id = $7 AND course_id = $8
           RETURNING *`,
          [nextTitle, nextType, nextUrl, nextVideoUrl, nextFilename, nextSize, moduleId, courseId],
        );
        if (desiredOrder !== undefined) {
          await moveModuleToPosition(client, courseId, moduleId, desiredOrder);
          const refreshed = await client.query<CourseModuleRow>(
            `SELECT * FROM course_modules WHERE id = $1`,
            [moduleId],
          );
          return refreshed.rows[0];
        }
        return rowRes.rows[0];
      });
    } catch (err) {
      if (file) safeUnlink(file.path);
      if (newUploadedRef) await deleteStoredPdfRef(newUploadedRef);
      throw err;
    }

    if (oldRefToDelete) await deleteStoredPdfRef(oldRefToDelete);
    return serializeModule(updated);
  },

  async uploadModulePdf(
    courseId: number,
    moduleId: number,
    file?: Express.Multer.File,
  ): Promise<CourseModuleRow> {
    if (!file) {
      throw new ApiError(
        400,
        ErrorCode.VALIDATION_ERROR,
        "Upload a PDF file using form field 'file'.",
      );
    }
    return this.updateModule(courseId, moduleId, { material_type: "PDF" }, file);
  },

  async reorderModules(courseId: number, moduleIds: number[]): Promise<CourseModuleRow[]> {
    const uniqueIds = Array.from(new Set(moduleIds));
    if (uniqueIds.length !== moduleIds.length) {
      throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "module_ids must not contain duplicates.");
    }

    const rows = await withTransaction(async (client) => {
      const currentRes = await client.query<{ id: number }>(
        `SELECT id FROM course_modules WHERE course_id = $1`,
        [courseId],
      );
      if (currentRes.rows.length === 0) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "No modules found for this course.");
      }
      const existingIds = new Set(currentRes.rows.map((r) => r.id));
      if (
        existingIds.size !== uniqueIds.length ||
        uniqueIds.some((id) => !existingIds.has(id))
      ) {
        throw new ApiError(
          400,
          ErrorCode.VALIDATION_ERROR,
          "module_ids must include every module belonging to this course exactly once.",
        );
      }

      for (let i = 0; i < uniqueIds.length; i++) {
        await client.query(
          `UPDATE course_modules
           SET sequence_order = $1, updated_at = NOW()
           WHERE id = $2 AND course_id = $3`,
          [i + 1, uniqueIds[i], courseId],
        );
      }

      const sortedRes = await client.query<CourseModuleRow>(
        `SELECT * FROM course_modules
         WHERE course_id = $1
         ORDER BY sequence_order ASC, id ASC`,
        [courseId],
      );
      return sortedRes.rows;
    });

    return rows.map(serializeModule);
  },

  async deleteModule(courseId: number, moduleId: number): Promise<void> {
    const deleted = await withTransaction(async (client) => {
      const courseRes = await client.query<{ is_published: boolean }>(
        `SELECT is_published FROM courses WHERE id = $1 FOR UPDATE`,
        [courseId],
      );
      if (!courseRes.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Course not found.");
      }

      const targetRes = await client.query<CourseModuleRow>(
        `SELECT * FROM course_modules WHERE id = $1 AND course_id = $2 FOR UPDATE`,
        [moduleId, courseId],
      );
      const target = targetRes.rows[0];
      if (!target) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Module not found.");
      }

      const countRes = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM course_modules WHERE course_id = $1`,
        [courseId],
      );
      if (courseRes.rows[0].is_published && Number(countRes.rows[0].count) <= 1) {
        throw new ApiError(
          400,
          ErrorCode.COURSE_HAS_NO_MODULES,
          "A published course must have at least 1 module.",
        );
      }

      const progressRes = await client.query<{ count: number }>(
        `SELECT COUNT(*)::int AS count FROM module_progress WHERE module_id = $1`,
        [moduleId],
      );
      if (Number(progressRes.rows[0]?.count ?? 0) > 0) {
        throw new ApiError(
          409,
          ErrorCode.MODULE_HAS_PROGRESS,
          "Modules with student progress can't be deleted.",
        );
      }

      await client.query(`DELETE FROM course_modules WHERE id = $1 AND course_id = $2`, [
        moduleId,
        courseId,
      ]);

      // Re-compact sequence_order cleanly
      const remaining = await client.query<{ id: number }>(
        `SELECT id FROM course_modules WHERE course_id = $1 ORDER BY sequence_order ASC, id ASC`,
        [courseId],
      );
      for (let i = 0; i < remaining.rows.length; i++) {
        await client.query(
          `UPDATE course_modules SET sequence_order = $1 WHERE id = $2`,
          [i + 1, remaining.rows[i].id],
        );
      }
      return target;
    });

    if (isStoredPdfRef(deleted.material_url)) {
      await deleteStoredPdfRef(deleted.material_url);
    }
  },

  async deleteCourse(courseId: number): Promise<void> {
    const pdfRefsToDelete = await withTransaction(async (client) => {
      const courseRes = await client.query<{ id: number }>(
        `SELECT id FROM courses WHERE id = $1 FOR UPDATE`,
        [courseId],
      );
      if (!courseRes.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Course not found.");
      }

      const batchesRes = await client.query<{ id: number; code: string; status: string }>(
        `SELECT id, batch_code AS code, status FROM batches WHERE course_id = $1 ORDER BY id DESC`,
        [courseId],
      );
      if (batchesRes.rows.length > 0) {
        throw new ApiError(
          409,
          ErrorCode.COURSE_IN_USE,
          "Courses that batches use can't be deleted.",
          { batches: batchesRes.rows.slice(0, 5), count: batchesRes.rows.length },
        );
      }

      const modulesRes = await client.query<{ material_url: string }>(
        `SELECT material_url FROM course_modules WHERE course_id = $1`,
        [courseId],
      );
      await client.query(`DELETE FROM courses WHERE id = $1`, [courseId]);
      return modulesRes.rows
        .map((m) => m.material_url)
        .filter(isStoredPdfRef);
    });

    for (const ref of pdfRefsToDelete) await deleteStoredPdfRef(ref);
  },

  async publish(courseId: number): Promise<CourseRow> {
    const course = await this.getById(courseId, "SUPER_ADMIN");
    if (course.modules.length === 0) {
      throw new ApiError(
        400,
        ErrorCode.COURSE_HAS_NO_MODULES,
        "A course needs at least 1 module before it can be published.",
      );
    }

    const res = await getDb().query<CourseRow>(
      `UPDATE courses
       SET is_published = TRUE, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [courseId],
    );
    return { ...res.rows[0], module_count: course.modules.length };
  },

  async getModulePdfFile(
    courseId: number,
    moduleId: number,
    role: Role,
  ): Promise<{ filePath?: string; buffer?: Buffer; downloadName: string }> {
    const course = await this.getById(courseId, role);
    const db = getDb();
    const res = await db.query<CourseModuleRow>(
      `SELECT * FROM course_modules WHERE id = $1 AND course_id = $2`,
      [moduleId, course.id],
    );
    const mod = res.rows[0];
    if (!mod || !isStoredPdfRef(mod.material_url)) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Module PDF not found.");
    }

    const downloadName = mod.original_filename ?? `${mod.title}.pdf`;
    if (isSupabaseRef(mod.material_url)) {
      const buffer = await downloadFromSupabaseStorage(fromSupabaseRef(mod.material_url));
      if (!buffer) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Stored PDF file is missing.");
      }
      return { buffer, downloadName };
    }

    const filePath = path.join(env.MODULES_DIR, localPdfFilename(mod.material_url));
    if (!fs.existsSync(filePath)) {
      throw new ApiError(404, ErrorCode.NOT_FOUND, "Stored PDF file is missing.");
    }
    return {
      filePath,
      downloadName,
    };
  },
};
