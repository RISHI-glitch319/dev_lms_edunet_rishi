import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";
import type { EntityId } from "@/types/admin";
import type { CompleteModuleResult, Enrollment, MyAttendanceSummary, StudentCourse, StudentSummary } from "@/types/learning";

/**
 * Epic 3 student hooks: dashboard (ELAM-17), course learning (ELAM-19) and own attendance (ELAM-23).
 * Every shape is assumed until the backend confirms it. Each dashboard section is its own query,
 * so one failing section never hides the others.
 */

const keys = {
  enrollments: ["student", "enrollments"] as const,
  summary: ["student", "summary"] as const,
  course: (batchId: EntityId) => ["student", "course", String(batchId)] as const,
  attendance: (batchId: EntityId) => ["student", "attendance", String(batchId)] as const,
};

const toNullableNumber = (value: unknown): number | null => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
};

const toOptionalNumber = (value: unknown): number | undefined => {
  const n = toNullableNumber(value);
  return n === null ? undefined : n;
};

function normalizeEnrollments(raw: unknown): Enrollment[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? ((raw as { enrollments?: unknown; items?: unknown }).enrollments ??
         (raw as { items?: unknown }).items)
      : [];
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const e = item as Enrollment;
    return {
      ...e,
      progress_pct: e.progress_pct === undefined ? undefined : toNullableNumber(e.progress_pct),
      attendance_pct: e.attendance_pct === undefined ? undefined : toNullableNumber(e.attendance_pct),
      min_attendance_pct: toOptionalNumber(e.min_attendance_pct),
    };
  });
}

function normalizeStudentSummary(raw: unknown): StudentSummary {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof StudentSummary, unknown>>;
  return {
    total_programs: toOptionalNumber(obj.total_programs) as number,
    total_batches: toOptionalNumber(obj.total_batches) as number,
    active_batches: toOptionalNumber(obj.active_batches) as number,
    closed_batches: toOptionalNumber(obj.closed_batches) as number,
  };
}

// ---------- Dashboard (ELAM-210) ----------
export const useEnrollments = () =>
  useQuery({
    queryKey: keys.enrollments,
    queryFn: async () => normalizeEnrollments(await api.get<unknown>("/student/enrollments")),
    refetchOnMount: "always",
  });

export const useStudentSummary = () =>
  useQuery({
    queryKey: keys.summary,
    queryFn: async () => normalizeStudentSummary(await api.get<unknown>("/student/dashboard/summary")),
    refetchOnMount: "always",
  });

// ---------- Course learning (ELAM-218) ----------
export const useStudentCourse = (batchId: EntityId) =>
  useQuery({ queryKey: keys.course(batchId), queryFn: () => api.get<StudentCourse>(`/student/batches/${batchId}/course`) });

/**
 * POST /api/student/modules/:id/complete (idempotent). The server's progress_pct replaces the cached one;
 * nothing is recalculated here.
 */
export function useCompleteModule(batchId: EntityId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (moduleId: EntityId) => api.post<CompleteModuleResult>(`/student/modules/${moduleId}/complete`),
    onSuccess: (res, moduleId) => {
      qc.setQueryData<StudentCourse>(keys.course(batchId), (old) =>
        old
          ? {
              ...old,
              progress_pct: res.progress_pct,
              completed_count: res.completed_count ?? old.completed_count,
              total_modules: res.total_modules ?? old.total_modules,
              modules: old.modules.map((m) => (String(m.id) === String(res.module_id ?? moduleId) ? { ...m, completed: true } : m)),
            }
          : old,
      );
      return Promise.all([
        qc.invalidateQueries({ queryKey: keys.course(batchId) }),
        qc.invalidateQueries({ queryKey: keys.enrollments }),
      ]);
    },
  });
}

function normalizeMyAttendance(raw: unknown): MyAttendanceSummary {
  const data = raw as MyAttendanceSummary;
  return {
    ...data,
    min_attendance_pct: toOptionalNumber(data.min_attendance_pct) ?? data.min_attendance_pct,
    present: toOptionalNumber(data.present) ?? data.present,
    absent: toOptionalNumber(data.absent) ?? data.absent,
    total_recorded: toOptionalNumber(data.total_recorded) ?? data.total_recorded,
    attendance_pct: data.attendance_pct == null ? null : (toOptionalNumber(data.attendance_pct) ?? null),
  };
}

// ---------- Own attendance (ELAM-237 / ELAM-241) ----------
export const useMyAttendance = (batchId: EntityId) =>
  useQuery({
    queryKey: keys.attendance(batchId),
    queryFn: async () => normalizeMyAttendance(await api.get<unknown>(`/student/batches/${batchId}/attendance-summary`)),
    refetchOnMount: "always",
  });
