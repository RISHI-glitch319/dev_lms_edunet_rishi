export type Role = "SUPER_ADMIN" | "TRAINER" | "STUDENT";
export type EmailStatus = "PENDING" | "SENT" | "FAILED";
export type EligibilityGender = "ANY" | "FEMALE" | "MALE";
export type ProjectMode = "SOLO" | "TEAM" | "BOTH";
export type MaterialType = "PDF" | "VIDEO_LINK";
export type BatchStatus = "ACTIVE" | "CLOSED";

export interface AuthUser {
  id: number;
  full_name: string;
  email: string;
  role: Role;
  is_first_login: boolean;
}

export interface JwtPayload {
  sub: string;
  role: Role;
  email: string;
  tv: number;
  iat?: number;
  exp?: number;
}

export type LifecycleStatus = "ACTIVE" | "ARCHIVED";

export interface ProgramRow {
  id: number;
  name: string;
  code_prefix: string;
  sponsor: string;
  eligibility_years: number[];
  eligibility_branches: string[];
  eligibility_gender: EligibilityGender;
  min_attendance_pct: number;
  pass_pct: number;
  max_retakes: number;
  project_mode: ProjectMode;
  max_team_size: number | null;
  project_required: boolean;
  cert_template_id: string | null;
  trainer_messaging_enabled: boolean;
  is_active: boolean;
  status?: LifecycleStatus;
  archived_at: string | null;
  archived_by?: string | null;
  created_at: string;
  updated_at: string;
  batch_count?: number;
  program_id?: number | null;
  institution_count?: number;
  active_batch_count?: number;
  closed_batch_count?: number;
}

export interface InstitutionRow {
  id: number;
  name: string;
  code: string;
  state: string;
  district: string;
  contact_person: string;
  contact_phone: string;
  contact_email: string;
  is_active: boolean;
  status?: LifecycleStatus;
  archived_at: string | null;
  archived_by?: string | null;
  created_at: string;
  updated_at: string;
  batch_count?: number;
  program_id?: number | null;
  institution_count?: number;
  active_batch_count?: number;
  closed_batch_count?: number;
}

export interface CourseRow {
  id: number;
  course_code?: string;
  title: string;
  description: string;
  is_published: boolean;
  created_at: string;
  updated_at: string;
  module_count?: number;
}

export interface ModuleMaterialItem {
  type: MaterialType;
  url: string;
  title: string;
}

export interface CourseModuleRow {
  id: number;
  course_id: number;
  title: string;
  sequence_order: number;
  material_type: MaterialType;
  material_url: string;
  video_url?: string | null;
  materials?: ModuleMaterialItem[];
  original_filename: string | null;
  file_size_bytes: number | null;
  created_at: string;
  updated_at: string;
}

export interface BatchRow {
  id: number;
  batch_code: string;
  program_id: number;
  institution_id: number;
  course_id: number;
  trainer_id: number;
  start_date: string;
  end_date: string;
  status: BatchStatus;
  created_at: string;
  updated_at: string;
}

export interface UserRow {
  id: number;
  full_name: string;
  email: string;
  phone: string | null;
  password_hash: string;
  role: Role;
  year: number | null;
  branch: string | null;
  gender: string | null;
  is_first_login: boolean;
  failed_attempts: number;
  is_locked: boolean;
  is_active: boolean;
  email_status: EmailStatus;
  token_version: number;
  last_login_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicUserSummary {
  id: number;
  full_name: string;
  email: string;
  phone: string | null;
  role: Role;
  year: number | null;
  branch: string | null;
  gender: string | null;
  is_first_login: boolean;
  is_locked: boolean;
  is_active: boolean;
  email_status: EmailStatus;
  last_login_at: string | null;
  created_at: string;
  batch_summary?: string | null;
  batch_count?: number;
  batch_ids?: number[];
}
