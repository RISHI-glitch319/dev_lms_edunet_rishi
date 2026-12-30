import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "./client";
import type { EntityId } from "@/types/admin";
import type {
  AttendanceRecordInput, AttendanceSession, AttendanceSessionDetail, BatchAttendanceSummary, LearningBatch,
  Question, QuestionInput, TrainerSummary,
} from "@/types/learning";

/**
 * Epic 3 trainer hooks: dashboard (ELAM-15), attendance (ELAM-21), attendance summary (ELAM-23)
 * and question bank (ELAM-189). Paths marked "assumed" aren't named in the tickets.
 * The dashboard cards and the batch list are separate queries, so each loads and fails on its own.
 */

const keys = {
  batches: ["trainer", "batches"] as const,
  summary: ["trainer", "summary"] as const,
  sessions: (batchId: EntityId) => ["trainer", "sessions", String(batchId)] as const,
  session: (id: EntityId) => ["trainer", "session", String(id)] as const,
  attendanceSummary: (batchId: EntityId) => ["trainer", "attendance-summary", String(batchId)] as const,
  questions: (batchId: EntityId) => ["trainer", "questions", String(batchId)] as const,
};

const toOptionalNumber = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return undefined;
};

function normalizeTrainerBatches(raw: unknown): LearningBatch[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object"
      ? ((raw as { batches?: unknown; items?: unknown }).batches ??
         (raw as { items?: unknown }).items)
      : [];
  if (!Array.isArray(list)) return [];
  return list.map((item) => {
    const b = item as LearningBatch;
    return {
      ...b,
      student_count: toOptionalNumber(b.student_count),
    };
  });
}

function normalizeTrainerSummary(raw: unknown): TrainerSummary {
  const obj = (raw && typeof raw === "object" ? raw : {}) as Partial<Record<keyof TrainerSummary, unknown>>;
  return {
    total_batches: toOptionalNumber(obj.total_batches) as number,
    active_batches: toOptionalNumber(obj.active_batches) as number,
    closed_batches: toOptionalNumber(obj.closed_batches) as number,
    total_students: toOptionalNumber(obj.total_students) as number,
  };
}

// ---------- Dashboard (ELAM-202) ----------
export const useTrainerBatches = () =>
  useQuery({
    queryKey: keys.batches,
    queryFn: async () => normalizeTrainerBatches(await api.get<unknown>("/trainer/batches")),
    refetchOnMount: "always",
  });

/** Field names: { total_batches, active_batches, closed_batches, total_students }. */
export const useTrainerSummary = () =>
  useQuery({
    queryKey: keys.summary,
    queryFn: async () => normalizeTrainerSummary(await api.get<unknown>("/trainer/dashboard/summary")),
    refetchOnMount: "always",
  });

// ---------- Attendance (ELAM-226) ----------
export const useSessions = (batchId: EntityId) =>
  useQuery({
    queryKey: keys.sessions(batchId),
    queryFn: async () => {
      const raw = await api.get<unknown>(`/batches/${batchId}/attendance`);
      return Array.isArray(raw) ? (raw as AttendanceSession[]) : [];
    },
    refetchOnMount: "always",
  });

export const useSession = (id: EntityId | undefined) =>
  useQuery({
    queryKey: keys.session(id ?? ""),
    queryFn: () => api.get<AttendanceSessionDetail>(`/attendance-sessions/${id}`),
    enabled: id !== undefined && id !== "",
    refetchOnMount: "always",
  });

export function useCreateSession(batchId: EntityId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { date: string; time?: string; topic: string }) =>
      api.post<AttendanceSession>(`/batches/${batchId}/attendance`, input),
    onSuccess: (created) => {
      qc.setQueryData<AttendanceSession[]>(keys.sessions(batchId), (old) =>
        old ? [created, ...old.filter((s) => String(s.id) !== String(created.id))] : [created],
      );
      return qc.invalidateQueries({ queryKey: keys.sessions(batchId) });
    },
  });
}

export function useSaveAttendance(batchId: EntityId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ sessionId, records }: { sessionId: EntityId; records: AttendanceRecordInput[] }) =>
      api.put<AttendanceSessionDetail>(`/attendance-sessions/${sessionId}`, { records }),
    onSuccess: (updated, { sessionId }) => {
      if (updated && typeof updated === "object" && "students" in updated) {
        qc.setQueryData<AttendanceSessionDetail>(keys.session(sessionId), updated);
      }
      return Promise.all([
        qc.invalidateQueries({ queryKey: keys.session(sessionId) }),
        qc.invalidateQueries({ queryKey: keys.attendanceSummary(batchId) }),
      ]);
    },
  });
}

function normalizeBatchAttendanceSummary(raw: unknown): BatchAttendanceSummary {
  const data = raw as BatchAttendanceSummary;
  return {
    ...data,
    min_attendance_pct: toOptionalNumber(data.min_attendance_pct) ?? data.min_attendance_pct,
    total_sessions: toOptionalNumber(data.total_sessions) ?? data.total_sessions,
    average_attendance_pct:
      data.average_attendance_pct == null ? data.average_attendance_pct : (toOptionalNumber(data.average_attendance_pct) ?? null),
    students: Array.isArray(data.students)
      ? data.students.map((s) => ({
          ...s,
          present: toOptionalNumber(s.present) ?? s.present,
          absent: toOptionalNumber(s.absent) ?? s.absent,
          total_recorded: toOptionalNumber(s.total_recorded) ?? s.total_recorded,
          attendance_pct: s.attendance_pct == null ? null : (toOptionalNumber(s.attendance_pct) ?? null),
        }))
      : [],
  };
}

// ---------- Attendance summary (ELAM-237) ----------
export const useBatchAttendanceSummary = (batchId: EntityId) =>
  useQuery({
    queryKey: keys.attendanceSummary(batchId),
    queryFn: async () => normalizeBatchAttendanceSummary(await api.get<unknown>(`/batches/${batchId}/attendance-summary`)),
    refetchOnMount: "always",
  });

// ---------- Question bank (ELAM-251) ----------
export const useQuestions = (batchId: EntityId) =>
  useQuery({
    queryKey: keys.questions(batchId),
    queryFn: async () => {
      const raw = await api.get<unknown>(`/batches/${batchId}/questions`);
      return Array.isArray(raw) ? (raw as Question[]) : [];
    },
    refetchOnMount: "always",
  });

export function useCreateQuestion(batchId: EntityId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: QuestionInput) => api.post<Question>(`/batches/${batchId}/questions`, input),
    // Show the new question at once, then refetch to stay in step with the server.
    onSuccess: (q) => {
      qc.setQueryData<Question[]>(keys.questions(batchId), (old) => (old ? [q, ...old.filter((x) => String(x.id) !== String(q.id))] : [q]));
      return qc.invalidateQueries({ queryKey: keys.questions(batchId) });
    },
  });
}

export function useUpdateQuestion(batchId: EntityId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ questionId, input }: { questionId: EntityId; input: QuestionInput }) =>
      api.put<Question>(`/batches/${batchId}/questions/${questionId}`, input),
    onSuccess: (updated) => {
      qc.setQueryData<Question[]>(keys.questions(batchId), (old) =>
        old ? old.map((x) => (String(x.id) === String(updated.id) ? updated : x)) : [updated],
      );
      return qc.invalidateQueries({ queryKey: keys.questions(batchId) });
    },
  });
}

export function useDeleteQuestion(batchId: EntityId) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (questionId: EntityId) =>
      api.delete<{ id: EntityId; deleted: boolean }>(`/batches/${batchId}/questions/${questionId}`),
    onSuccess: (_res, questionId) => {
      qc.setQueryData<Question[]>(keys.questions(batchId), (old) =>
        old ? old.filter((x) => String(x.id) !== String(questionId)) : [],
      );
      return qc.invalidateQueries({ queryKey: keys.questions(batchId) });
    },
  });
}
