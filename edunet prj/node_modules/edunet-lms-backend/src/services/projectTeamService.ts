import crypto from "node:crypto";
import { z } from "zod";
import { getDb, withTransaction, type Queryable } from "../db/pool.js";
import { ApiError, ErrorCode } from "../types/api.js";
import type { BatchStatus, ProjectMode } from "../types/domain.js";

export const createTeamSchema = z.preprocess(
  (raw) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return raw;
    const obj = raw as Record<string, unknown>;
    return {
      ...obj,
      member_ids: obj.member_ids ?? obj.student_ids ?? obj.members,
    };
  },
  z.object({
    name: z
      .string()
      .trim()
      .min(1, "Team name is required.")
      .max(120, "Team name must be under 120 characters.")
      .optional(),
    member_ids: z.array(z.coerce.number().int().positive()).optional().default([]),
    is_solo: z.boolean().optional(),
  }),
);

interface BatchProjectRulesRow {
  id: number;
  batch_code: string;
  status: BatchStatus;
  project_mode: ProjectMode;
  max_team_size: number;
  project_required: boolean;
  allow_solo: boolean | null;
}

export interface AvailableStudentDto {
  id: number;
  student_id: number;
  full_name: string;
  name: string;
  email: string;
  year: number | null;
  branch: string | null;
  gender: string | null;
}

export interface TeamMemberDto {
  id: number;
  student_id: number;
  full_name: string;
  name: string;
  email: string;
  role: "LEADER" | "MEMBER";
  is_leader: boolean;
  team_role?: "TEAM_LEADER" | "MEMBER";
}

export interface ProjectTeamDto {
  id: number;
  batch_id: number;
  team_code: string;
  name: string;
  leader_id: number;
  is_solo: boolean;
  created_at: string;
  members: TeamMemberDto[];
}

export interface SoloRegistrationDto {
  id: number;
  batch_id: number;
  student_id: number;
  participation_mode: "SOLO";
  mode?: "SOLO";
  team?: null;
  is_solo: true;
  created_at: string;
}

export interface TeamParticipationDetailDto extends ProjectTeamDto {
  team_id: number;
  participation_mode: "TEAM";
  student_role: "TEAM_LEADER" | "MEMBER";
}

export type MyProjectParticipationDto = (
  | {
      batch_id: number;
      mode: "TEAM";
      team: ProjectTeamDto;
      participation_mode: "TEAM";
      participation: TeamParticipationDetailDto;
    }
  | {
      batch_id: number;
      mode: "SOLO";
      team: null;
      participation_mode: "SOLO";
      participation: SoloRegistrationDto;
    }
  | {
      batch_id: number;
      mode: null;
      team: null;
      participation_mode: null;
      participation: null;
    }
) & {
  project_mode: ProjectMode;
  allow_solo: boolean | null;
  solo_allowed: boolean;
  team_allowed: boolean;
};

const participationFlags = (batch: BatchProjectRulesRow) => {
  const soloAllowed =
    batch.project_mode === "SOLO" ||
    (batch.project_mode === "BOTH" && batch.allow_solo === true);
  const teamAllowed = batch.project_mode === "TEAM" || batch.project_mode === "BOTH";
  return {
    project_mode: batch.project_mode,
    allow_solo: batch.project_mode === "BOTH" ? Boolean(batch.allow_solo) : null,
    solo_allowed: soloAllowed,
    team_allowed: teamAllowed,
  };
};

async function getBatchRules(db: Queryable, batchId: number): Promise<BatchProjectRulesRow> {
  const res = await db.query<BatchProjectRulesRow>(
    `SELECT b.id, b.batch_code, b.status, b.allow_solo,
            p.project_mode, p.max_team_size, p.project_required
     FROM batches b
     JOIN programs p ON p.id = b.program_id
     WHERE b.id = $1`,
    [batchId],
  );
  if (!res.rows[0]) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Batch not found.");
  }
  return res.rows[0];
}

async function ensureStudentEnrolledInBatch(db: Queryable, batchId: number, studentId: number): Promise<void> {
  const res = await db.query<{ id: number }>(
    `SELECT be.id
     FROM batch_enrollments be
     JOIN users u ON u.id = be.student_id
     WHERE be.batch_id = $1
       AND be.student_id = $2
       AND be.removed_at IS NULL
       AND u.role = 'STUDENT'
       AND u.is_active = TRUE`,
    [batchId, studentId],
  );
  if (!res.rows[0]) {
    throw new ApiError(403, ErrorCode.BATCH_ACCESS_DENIED, "You do not have access to this batch.");
  }
}

async function hydrateTeam(db: Queryable, teamId: number): Promise<ProjectTeamDto> {
  const teamRes = await db.query<{
    id: number;
    batch_id: number;
    team_code: string;
    name: string;
    leader_id: number;
    is_solo: boolean;
    created_at: Date | string;
  }>(
    `SELECT id, batch_id, team_code, name, leader_id, is_solo, created_at
     FROM project_teams
     WHERE id = $1`,
    [teamId],
  );
  const team = teamRes.rows[0];
  if (!team) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Project team not found.");
  }

  const membersRes = await db.query<{
    id: number;
    full_name: string;
    email: string;
  }>(
    `SELECT u.id, u.full_name, u.email
     FROM project_team_members ptm
     JOIN users u ON u.id = ptm.student_id
     WHERE ptm.team_id = $1
     ORDER BY CASE WHEN u.id = $2 THEN 0 ELSE 1 END, u.full_name ASC, u.id ASC`,
    [teamId, team.leader_id],
  );

  return {
    id: team.id,
    batch_id: team.batch_id,
    team_code: team.team_code,
    name: team.name,
    leader_id: team.leader_id,
    is_solo: Boolean(team.is_solo),
    created_at:
      team.created_at instanceof Date ? team.created_at.toISOString() : new Date(team.created_at).toISOString(),
    members: membersRes.rows.map((m) => {
      const isLeader = m.id === team.leader_id;
      return {
        id: m.id,
        student_id: m.id,
        full_name: m.full_name,
        name: m.full_name,
        email: m.email,
        role: isLeader ? "LEADER" : "MEMBER",
        is_leader: isLeader,
      };
    }),
  };
}

export interface ValidatedTeamPlan {
  batch: BatchProjectRulesRow;
  allMemberIds: number[];
  isSolo: boolean;
}

/**
 * Validates program participation mode, team size cap (including creator),
 * duplicate selection, same-batch active enrollment, and single-team membership.
 */
/**
 * Verifies every candidate student is an active student enrolled in the batch and
 * is not already participating in another team or solo project in the same batch.
 */
export async function assertStudentsEligibleForBatchTeam(
  db: Queryable,
  batchId: number,
  studentIds: number[],
): Promise<void> {
  if (studentIds.length === 0) return;

  const validMembersRes = await db.query<{ id: number }>(
    `SELECT DISTINCT u.id
     FROM batch_enrollments be
     JOIN users u ON u.id = be.student_id
     WHERE be.batch_id = $1
       AND be.removed_at IS NULL
       AND u.role = 'STUDENT'
       AND u.is_active = TRUE
       AND u.id = ANY($2::int[])`,
    [batchId, studentIds],
  );
  const enrolledSet = new Set(validMembersRes.rows.map((r) => r.id));
  const invalidIds = studentIds.filter((id) => !enrolledSet.has(id));
  if (invalidIds.length > 0) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "All team members must be active students enrolled in this batch.",
      { batch_id: batchId, invalid_student_ids: invalidIds },
    );
  }

  // Prevent joining multiple teams or registering for a team after solo registration in the same batch
  const existingParticipationRes = await db.query<{ student_id: number; is_solo: boolean }>(
    `SELECT ptm.student_id, pt.is_solo
     FROM project_team_members ptm
     JOIN project_teams pt ON pt.id = ptm.team_id
     WHERE ptm.batch_id = $1 AND ptm.student_id = ANY($2::int[])
     UNION
     SELECT pt.leader_id AS student_id, pt.is_solo
     FROM project_teams pt
     WHERE pt.batch_id = $1 AND pt.leader_id = ANY($2::int[])
     UNION
     SELECT psr.student_id, TRUE AS is_solo
     FROM project_solo_registrations psr
     WHERE psr.batch_id = $1 AND psr.student_id = ANY($2::int[])`,
    [batchId, studentIds],
  );
  if (existingParticipationRes.rows.length > 0) {
    const conflicts = existingParticipationRes.rows;
    const allSolo = conflicts.every((r) => Boolean(r.is_solo));
    const hasSolo = conflicts.some((r) => Boolean(r.is_solo));
    const message = allSolo
      ? "One or more selected students have already registered for solo participation in this batch."
      : hasSolo
        ? "One or more selected students are already registered in another team or solo project in this batch."
        : "One or more selected students already belong to a team in this batch.";

    throw new ApiError(409, ErrorCode.TEAM_CONSTRAINT_VIOLATION, message, {
      student_ids: Array.from(new Set(conflicts.map((r) => r.student_id))),
    });
  }
}

export async function validateTeamMembershipRules(
  db: Queryable,
  params: {
    batchId: number;
    leaderId: number;
    memberIds: number[];
    isSoloRequested?: boolean;
  },
): Promise<ValidatedTeamPlan> {
  const { batchId, leaderId, memberIds: rawMemberIds, isSoloRequested } = params;
  const batch = await getBatchRules(db, batchId);
  await ensureStudentEnrolledInBatch(db, batchId, leaderId);

  if (batch.status === "CLOSED") {
    throw new ApiError(409, ErrorCode.BATCH_CLOSED, "This batch is closed, so teams cannot be created.");
  }

  if (new Set(rawMemberIds).size !== rawMemberIds.length || rawMemberIds.includes(leaderId)) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Duplicate student IDs are not allowed in team member selection.",
      { member_ids: rawMemberIds },
    );
  }

  const allMemberIds = [leaderId, ...rawMemberIds];
  const mode = batch.project_mode;
  const maxSize = Number(batch.max_team_size);

  if (mode === "SOLO") {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Team creation is only permitted when the program allows TEAM or BOTH participation.",
      { project_mode: mode, max_team_size: 1 },
    );
  }

  if (mode === "TEAM") {
    if (isSoloRequested === true) {
      throw new ApiError(
        400,
        ErrorCode.TEAM_CONSTRAINT_VIOLATION,
        "Solo teams are not permitted for a TEAM-only program.",
        { project_mode: mode, max_team_size: maxSize },
      );
    }
    if (allMemberIds.length < 2) {
      throw new ApiError(
        400,
        ErrorCode.TEAM_CONSTRAINT_VIOLATION,
        "A team must include at least 2 members in this program.",
        { project_mode: mode, min_team_size: 2, max_team_size: maxSize },
      );
    }
  } else if (mode === "BOTH") {
    if (isSoloRequested === true && allMemberIds.length > 1) {
      throw new ApiError(
        400,
        ErrorCode.TEAM_CONSTRAINT_VIOLATION,
        "A solo project cannot include additional team members.",
        { project_mode: mode, max_team_size: 1 },
      );
    }
    if (isSoloRequested === false && allMemberIds.length < 2) {
      throw new ApiError(
        400,
        ErrorCode.TEAM_CONSTRAINT_VIOLATION,
        "A team requires at least 2 members.",
        { project_mode: mode, min_team_size: 2, max_team_size: maxSize },
      );
    }
  }

  if (allMemberIds.length > maxSize) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      `Team size (${allMemberIds.length}) exceeds the maximum allowed size (${maxSize}).`,
      { project_mode: mode, max_team_size: maxSize, requested_size: allMemberIds.length },
    );
  }

  await assertStudentsEligibleForBatchTeam(db, batchId, allMemberIds);

  return {
    batch,
    allMemberIds,
    isSolo: allMemberIds.length === 1,
  };
}

export interface ValidatedTeamAdditionPlan {
  teamId: number;
  batchId: number;
  leaderId: number;
  maxTeamSize: number;
  currentMemberCount: number;
  studentIds: number[];
}

/**
 * Reusable validation for adding one or more students to an existing project team.
 * Must be called inside a transaction (`withTransaction`) so row locks prevent concurrent over-capacity adds.
 */
export async function validateTeamAdditionRules(
  client: Queryable,
  params: {
    teamId: number;
    studentIds: number[];
  },
): Promise<ValidatedTeamAdditionPlan> {
  const { teamId, studentIds } = params;
  if (studentIds.length === 0) {
    throw new ApiError(400, ErrorCode.VALIDATION_ERROR, "At least one student ID must be provided.");
  }
  if (new Set(studentIds).size !== studentIds.length) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Duplicate student IDs are not allowed in team member selection.",
      { student_ids: studentIds },
    );
  }

  const teamRes = await client.query<{
    id: number;
    batch_id: number;
    leader_id: number;
    is_solo: boolean;
    batch_status: BatchStatus;
    project_mode: ProjectMode;
    max_team_size: number;
  }>(
    `SELECT pt.id, pt.batch_id, pt.leader_id, pt.is_solo,
            b.status AS batch_status, p.project_mode, p.max_team_size
     FROM project_teams pt
     JOIN batches b ON b.id = pt.batch_id
     JOIN programs p ON p.id = b.program_id
     WHERE pt.id = $1
     FOR UPDATE OF pt`,
    [teamId],
  );
  const team = teamRes.rows[0];
  if (!team) {
    throw new ApiError(404, ErrorCode.NOT_FOUND, "Project team not found.");
  }
  if (team.batch_status === "CLOSED") {
    throw new ApiError(
      409,
      ErrorCode.BATCH_CLOSED,
      "This batch is closed, so team membership cannot be modified.",
    );
  }
  if (team.project_mode === "SOLO" || Boolean(team.is_solo)) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Additional members cannot be added to a solo project or SOLO-only program.",
      { project_mode: team.project_mode, is_solo: Boolean(team.is_solo) },
    );
  }

  // Acquire batch-level advisory lock too so concurrent team-creates and member-adds in the batch serialize
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`team:${team.batch_id}`]);

  const currentMembersRes = await client.query<{ student_id: number }>(
    `SELECT student_id
     FROM project_team_members
     WHERE team_id = $1
     ORDER BY id ASC
     FOR UPDATE`,
    [teamId],
  );
  const currentSet = new Set(currentMembersRes.rows.map((r) => r.student_id));
  const duplicateInTeam = studentIds.filter((id) => id === team.leader_id || currentSet.has(id));
  if (duplicateInTeam.length > 0) {
    throw new ApiError(
      409,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      "Duplicate membership: one or more selected students are already members of this team.",
      { student_ids: duplicateInTeam },
    );
  }

  // Include leader when calculating total team size even if legacy/manual rows omit leader from member table
  const currentMemberCount = new Set([...currentSet, team.leader_id]).size;
  const maxTeamSize = Number(team.max_team_size);
  const resultingSize = currentMemberCount + studentIds.length;
  if (resultingSize > maxTeamSize) {
    throw new ApiError(
      400,
      ErrorCode.TEAM_CONSTRAINT_VIOLATION,
      `Team size (${resultingSize}) exceeds the maximum allowed size (${maxTeamSize}).`,
      {
        project_mode: team.project_mode,
        max_team_size: maxTeamSize,
        current_size: currentMemberCount,
        requested_size: resultingSize,
      },
    );
  }

  await assertStudentsEligibleForBatchTeam(client, team.batch_id, studentIds);

  return {
    teamId: team.id,
    batchId: team.batch_id,
    leaderId: team.leader_id,
    maxTeamSize,
    currentMemberCount,
    studentIds,
  };
}

function isTeamCodeUniqueViolation(err: unknown): boolean {
  const pgErr = err as { code?: string; constraint?: string; detail?: string; message?: string };
  if (pgErr.code !== "23505") return false;
  if (pgErr.constraint === "project_teams_team_code_key") return true;
  const hay = `${pgErr.constraint ?? ""} ${pgErr.detail ?? ""} ${pgErr.message ?? ""}`.toLowerCase();
  return hay.includes("team_code");
}

/**
 * Generates a concurrency-safe unique team code for the given batch inside an active transaction,
 * verifying global uniqueness against existing `project_teams.team_code` records.
 */
export async function generateUniqueTeamCode(
  client: Queryable,
  batchId: number,
  batchCode: string,
  excludedCodes: ReadonlySet<string> = new Set(),
): Promise<string> {
  await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`team:${batchId}`]);
  const existingCodesRes = await client.query<{ team_code: string }>(
    `SELECT team_code
     FROM project_teams
     WHERE batch_id = $1 OR UPPER(team_code) LIKE UPPER($2)`,
    [batchId, `${batchCode}-T%`],
  );
  const usedUpper = new Set<string>();
  for (const c of excludedCodes) usedUpper.add(c.toUpperCase());

  let maxSeq = 0;
  for (const row of existingCodesRes.rows) {
    usedUpper.add(row.team_code.toUpperCase());
    const match = /-T(\d+)$/i.exec(row.team_code);
    if (match) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > maxSeq) maxSeq = n;
    }
  }

  let seq = maxSeq + 1;
  for (let i = 0; i < 50; i++) {
    const candidate = `${batchCode}-T${String(seq).padStart(2, "0")}`;
    if (!usedUpper.has(candidate.toUpperCase())) {
      const collisionRes = await client.query<{ id: number }>(
        `SELECT id FROM project_teams WHERE UPPER(team_code) = UPPER($1) LIMIT 1`,
        [candidate],
      );
      if (collisionRes.rows.length === 0) {
        return candidate;
      }
      usedUpper.add(candidate.toUpperCase());
    }
    seq += 1;
  }

  return `${batchCode}-T${String(seq).padStart(2, "0")}-${crypto.randomBytes(2).toString("hex").toUpperCase()}`;
}

async function persistTeamWithMembers(
  client: Queryable,
  params: {
    batchId: number;
    batchCode: string;
    name: string;
    leaderId: number;
    allMemberIds: number[];
    isSolo: boolean;
    initialCodeOverride?: string;
  },
): Promise<ProjectTeamDto> {
  const { batchId, batchCode, name, leaderId, allMemberIds, isSolo, initialCodeOverride } = params;
  const attemptedCodes = new Set<string>();
  let teamId: number | null = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const teamCode =
      attempt === 0 && initialCodeOverride
        ? initialCodeOverride
        : await generateUniqueTeamCode(client, batchId, batchCode, attemptedCodes);
    attemptedCodes.add(teamCode);

    await client.query(`SAVEPOINT sp_insert_project_team`);
    try {
      const teamInsert = await client.query<{ id: number }>(
        `INSERT INTO project_teams (batch_id, team_code, name, leader_id, is_solo)
         VALUES ($1, $2, $3, $4, $5)
         RETURNING id`,
        [batchId, teamCode, name.trim() || `Team ${teamCode}`, leaderId, isSolo],
      );
      await client.query(`RELEASE SAVEPOINT sp_insert_project_team`);
      teamId = teamInsert.rows[0].id;
      break;
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT sp_insert_project_team`);
      if (isTeamCodeUniqueViolation(err) && attempt < 4) {
        continue;
      }
      if (isTeamCodeUniqueViolation(err)) {
        throw new ApiError(409, ErrorCode.CONFLICT, "Unable to allocate a unique team code; please retry.");
      }
      throw err;
    }
  }

  if (teamId === null) {
    throw new ApiError(409, ErrorCode.CONFLICT, "Unable to allocate a unique team code; please retry.");
  }

  try {
    for (const sid of allMemberIds) {
      await client.query(
        `INSERT INTO project_team_members (team_id, batch_id, student_id)
         VALUES ($1, $2, $3)`,
        [teamId, batchId, sid],
      );
    }

    return hydrateTeam(client, teamId);
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new ApiError(
        409,
        ErrorCode.TEAM_CONSTRAINT_VIOLATION,
        "One or more selected students already belong to a team in this batch.",
      );
    }
    throw err;
  }
}

/** Test/internal hook allowing deterministic simulation of initial team_code collision recovery inside `persistTeamWithMembers`. */
export { persistTeamWithMembers };

export const projectTeamService = {
  async getTeamById(teamId: number): Promise<ProjectTeamDto> {
    return hydrateTeam(getDb(), teamId);
  },

  async getMyParticipation(batchId: number, studentId: number): Promise<MyProjectParticipationDto> {
    const db = getDb();
    const batch = await getBatchRules(db, batchId);
    const flags = participationFlags(batch);
    await ensureStudentEnrolledInBatch(db, batchId, studentId);

    const soloRes = await db.query<{
      id: number;
      batch_id: number;
      student_id: number;
      created_at: Date | string;
    }>(
      `SELECT id, batch_id, student_id, created_at
       FROM project_solo_registrations
       WHERE batch_id = $1 AND student_id = $2
       LIMIT 1`,
      [batchId, studentId],
    );
    if (soloRes.rows[0]) {
      const solo = soloRes.rows[0];
      return {
        ...flags,
        batch_id: batchId,
        mode: "SOLO",
        team: null,
        participation_mode: "SOLO",
        participation: {
          id: solo.id,
          batch_id: solo.batch_id,
          student_id: solo.student_id,
          participation_mode: "SOLO",
          is_solo: true,
          created_at:
            solo.created_at instanceof Date ? solo.created_at.toISOString() : new Date(solo.created_at).toISOString(),
        },
      };
    }

    const teamRes = await db.query<{
      id: number;
      leader_id: number;
      is_solo: boolean;
      created_at: Date | string;
    }>(
      `SELECT pt.id, pt.leader_id, pt.is_solo, pt.created_at
       FROM project_teams pt
       LEFT JOIN project_team_members ptm ON ptm.team_id = pt.id
       WHERE pt.batch_id = $1
         AND (ptm.student_id = $2 OR pt.leader_id = $2)
       LIMIT 1`,
      [batchId, studentId],
    );
    const teamRow = teamRes.rows[0];
    if (!teamRow) {
      return {
        ...flags,
        batch_id: batchId,
        mode: null,
        team: null,
        participation_mode: null,
        participation: null,
      };
    }

    if (teamRow.is_solo) {
      return {
        ...flags,
        batch_id: batchId,
        mode: "SOLO",
        team: null,
        participation_mode: "SOLO",
        participation: {
          id: teamRow.id,
          batch_id: batchId,
          student_id: studentId,
          participation_mode: "SOLO",
          is_solo: true,
          created_at:
            teamRow.created_at instanceof Date
              ? teamRow.created_at.toISOString()
              : new Date(teamRow.created_at).toISOString(),
        },
      };
    }

    const hydrated = await hydrateTeam(db, teamRow.id);
    const studentRole: "TEAM_LEADER" | "MEMBER" = hydrated.leader_id === studentId ? "TEAM_LEADER" : "MEMBER";
    return {
      ...flags,
      batch_id: batchId,
      mode: "TEAM",
      team: hydrated,
      participation_mode: "TEAM",
      participation: {
        ...hydrated,
        team_id: hydrated.id,
        participation_mode: "TEAM",
        student_role: studentRole,
        members: hydrated.members.map((m) => ({
          ...m,
          team_role: m.is_leader ? "TEAM_LEADER" : "MEMBER",
        })),
      },
    };
  },

  async listAvailableStudents(
    batchId: number,
    studentId: number,
    search?: string,
  ): Promise<AvailableStudentDto[]> {
    const db = getDb();
    const batch = await getBatchRules(db, batchId);
    await ensureStudentEnrolledInBatch(db, batchId, studentId);

    // SOLO-only programs do not allow adding teammates
    if (batch.project_mode === "SOLO") {
      return [];
    }

    const q = search?.trim();
    const params: unknown[] = [batchId, studentId];
    let searchSql = "";
    if (q) {
      params.push(`%${q}%`);
      searchSql = `AND (u.full_name ILIKE $${params.length} OR u.email ILIKE $${params.length})`;
    }

    const res = await db.query<{
      id: number;
      full_name: string;
      email: string;
      year: number | null;
      branch: string | null;
      gender: string | null;
    }>(
      `SELECT u.id, u.full_name, u.email, u.year, u.branch, u.gender
       FROM batch_enrollments be
       JOIN users u ON u.id = be.student_id
       WHERE be.batch_id = $1
         AND be.removed_at IS NULL
         AND u.role = 'STUDENT'
         AND u.is_active = TRUE
         AND u.id <> $2
         AND NOT EXISTS (
           SELECT 1 FROM project_team_members ptm
           WHERE ptm.batch_id = $1 AND ptm.student_id = u.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM project_teams pt
           WHERE pt.batch_id = $1 AND pt.leader_id = u.id
         )
         AND NOT EXISTS (
           SELECT 1 FROM project_solo_registrations psr
           WHERE psr.batch_id = $1 AND psr.student_id = u.id
         )
         ${searchSql}
       ORDER BY u.full_name ASC, u.id ASC`,
      params,
    );

    return res.rows.map((r) => ({
      id: r.id,
      student_id: r.id,
      full_name: r.full_name,
      name: r.full_name,
      email: r.email,
      year: r.year,
      branch: r.branch,
      gender: r.gender,
    }));
  },

  async registerSolo(batchId: number, studentId: number): Promise<SoloRegistrationDto> {
    return withTransaction(async (client) => {
      // Share the same batch advisory lock with team creation/updates so Solo vs Team requests serialize
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`team:${batchId}`]);

      const batch = await getBatchRules(client, batchId);
      await ensureStudentEnrolledInBatch(client, batchId, studentId);

      if (batch.status === "CLOSED") {
        throw new ApiError(
          409,
          ErrorCode.BATCH_CLOSED,
          "This batch is closed, so solo registration is not permitted.",
        );
      }

      if (batch.project_mode === "TEAM") {
        throw new ApiError(
          400,
          ErrorCode.TEAM_CONSTRAINT_VIOLATION,
          "Solo registration is only permitted when the program allows SOLO or BOTH participation.",
          { project_mode: batch.project_mode },
        );
      }
      if (batch.project_mode === "BOTH" && batch.allow_solo === false) {
        throw new ApiError(
          403,
          ErrorCode.SOLO_NOT_ALLOWED,
          "Your trainer has turned off Solo participation for this batch.",
          { project_mode: batch.project_mode, allow_solo: false },
        );
      }

      await assertStudentsEligibleForBatchTeam(client, batchId, [studentId]);

      try {
        const res = await client.query<{
          id: number;
          batch_id: number;
          student_id: number;
          created_at: Date | string;
        }>(
          `INSERT INTO project_solo_registrations (batch_id, student_id)
           VALUES ($1, $2)
           RETURNING id, batch_id, student_id, created_at`,
          [batchId, studentId],
        );
        const row = res.rows[0];
        return {
          id: row.id,
          batch_id: row.batch_id,
          student_id: row.student_id,
          participation_mode: "SOLO",
          mode: "SOLO",
          team: null,
          is_solo: true,
          created_at:
            row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
        };
      } catch (err) {
        if ((err as { code?: string }).code === "23505") {
          throw new ApiError(
            409,
            ErrorCode.TEAM_CONSTRAINT_VIOLATION,
            "Student is already registered for solo participation in this batch.",
          );
        }
        throw err;
      }
    });
  },

  async createTeam(
    batchId: number,
    leaderId: number,
    input: z.infer<typeof createTeamSchema>,
  ): Promise<ProjectTeamDto> {
    return withTransaction(async (client) => {
      // Lock batch team mutations up front so concurrent validations serialize cleanly
      await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [`team:${batchId}`]);

      const validated = await validateTeamMembershipRules(client, {
        batchId,
        leaderId,
        memberIds: input.member_ids,
        isSoloRequested: input.is_solo,
      });

      return persistTeamWithMembers(client, {
        batchId,
        batchCode: validated.batch.batch_code,
        name: input.name ?? "",
        leaderId,
        allMemberIds: validated.allMemberIds,
        isSolo: validated.isSolo,
      });
    });
  },

  async removeMember(teamId: number, targetStudentId: number, actorId: number): Promise<ProjectTeamDto> {
    return withTransaction(async (client) => {
      const teamRes = await client.query<{
        id: number;
        batch_id: number;
        leader_id: number;
        batch_status: BatchStatus;
      }>(
        `SELECT pt.id, pt.batch_id, pt.leader_id, b.status AS batch_status
         FROM project_teams pt
         JOIN batches b ON b.id = pt.batch_id
         WHERE pt.id = $1
         FOR UPDATE OF pt`,
        [teamId],
      );
      const team = teamRes.rows[0];
      if (!team) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Project team not found.");
      }

      if (team.batch_status === "CLOSED") {
        throw new ApiError(
          409,
          ErrorCode.BATCH_CLOSED,
          "This batch is closed, so team membership cannot be modified.",
        );
      }

      await ensureStudentEnrolledInBatch(client, team.batch_id, actorId);

      // Only the Team Leader may remove a member from the team
      if (actorId !== team.leader_id) {
        throw new ApiError(
          403,
          ErrorCode.FORBIDDEN,
          "Only the team leader can remove members from this team.",
        );
      }

      if (targetStudentId === team.leader_id) {
        throw new ApiError(
          400,
          ErrorCode.TEAM_CONSTRAINT_VIOLATION,
          "The team leader cannot be removed from the team.",
        );
      }

      const subRes = await client.query<{ id: number }>(
        `SELECT id FROM project_submissions WHERE team_id = $1 LIMIT 1`,
        [teamId],
      );
      if (subRes.rows[0]) {
        throw new ApiError(
          409,
          ErrorCode.TEAM_CONSTRAINT_VIOLATION,
          "Team membership cannot be changed after a project has been submitted.",
        );
      }

      const delRes = await client.query<{ id: number }>(
        `DELETE FROM project_team_members
         WHERE team_id = $1 AND student_id = $2
         RETURNING id`,
        [teamId, targetStudentId],
      );
      if (!delRes.rows[0]) {
        throw new ApiError(404, ErrorCode.NOT_FOUND, "Student is not a member of this team.");
      }

      return hydrateTeam(client, teamId);
    });
  },
};
