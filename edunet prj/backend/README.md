# Edunet Unified LMS — Backend API

REST API backend for the **Edunet Unified LMS**, built with **Node.js, Express, TypeScript, and PostgreSQL**, aligned strictly with the current frontend implementation (`dev_lms_yash`) and the architecture specifications.

---

## 1. Scope Implemented (Matches Current Frontend)

This backend implements **only the modules developed in the frontend so far** (Day 1 Auth + Sprint 1 / Course Builder Super Admin screens), with all rules, validations, security guardrails, and error envelopes specified in the architecture PDFs:

| Module | Features | Frontend Screen(s) | Status |
|---|---|---|---|
| **Module A — Auth & Account Security** | F1 Login & 5-attempt lockout, F1b Forgot/Reset password, F8 Forced first-login password change, JWT auth, RBAC, `/api/auth/me` | `/login`, `/change-password`, `/forgot-password`, `/reset-password` | Built |
| **Module B — Programs & Rules Engine** | F2, P1 — Programs stored as data (`eligibility_years`, `eligibility_branches`, `eligibility_gender`, `min_attendance_pct`, `pass_pct`, `max_retakes`, `project_mode`, `max_team_size`, `project_required`, `cert_template_id`, `trainer_messaging_enabled`) | `/admin/programs` | Built |
| **Module C — Institutions** | F3 — Searchable partner college/ITI directory with unique code (`409 Conflict`), valid email & 10-digit phone | `/admin/institutions` | Built |
| **Module D — Courses & Course Builder** | F4 — Draft/Published courses, ordered modules, PDF upload (`%PDF-` verified, max 20 MB, role-checked serving) or `VIDEO_LINK` URL, reorder, edit, delete, publish guard (≥ 1 module), unpublished courses return `404` to non-admins | `/admin/courses`, `/admin/courses/:id` | Built |
| **Module E — Batches & CSV Student Import** | F5 Auto-generated unique `batch_code` (`S4F-2026-004`, `AICTE-2026-001`), published-course-only validation, `end_date > start_date`; F6 Streamed CSV import (max 5 MB), template download, per-row atomic transactions, eligibility check against program rules, duplicate email/phone detection, downloadable error CSV, async email queue | `/admin/batches`, `/admin/batches/:id` | Built |
| **Module F — User Directory & Account Emails** | F7 — Search by name/email, filter by role & email status (`SENT` / `FAILED` / `PENDING`), failed email counter, Active/Inactive soft toggle (prevents self-deactivation), `Resend` invite generating a fresh temporary password (invalidates old one, sets `is_first_login = true`) | `/admin/users` | Built |

### Intentionally Deferred (Frontend Screens Not Built Yet)

The following features from the PDFs are **not** built yet because their frontend screens are still placeholders:
- **Super Admin (Sprint 2):** Question bank & tests (`AssessmentsPage`), Requests & announcements inbox (`AdminInbox`), Batch closure & certificate generation (`CloseBatchConfirmModal`), Analytics & CSV export (`AdminAnalyticsDashboard`), Public verify page (`PublicVerifyPage`).
- **Trainer (Sprint 2):** Trainer dashboard, Live classes / recurring series, Manual & Teams CSV attendance import, Question bank viewer/flagging, Test publishing & results, Project brief & review drawer, Student roster/detail, Announcements/messages/auto-reminders.
- **Student (Sprint 2):** Student dashboard & upcoming list, Notifications page, Course player completion tracking, Live classes view, Attendance view, Timed test runner & autosave, Capstone team builder & upload, Certificate download, Student profile.

---

## 2. Architecture & Folder Structure

```
backend/
├── .env.example                    # Environment variable template
├── package.json
├── tsconfig.json
├── src/
│   ├── config/env.ts               # Zod-validated configuration
│   ├── db/
│   │   ├── migrations/001_init.sql # PostgreSQL schema, constraints & indexes
│   │   ├── pool.ts                 # pg Pool + transaction helper
│   │   ├── migrate.ts              # Idempotent migration runner
│   │   └── seed.ts                 # Demo accounts, Edunet programs, institutions, courses, batch
│   ├── middleware/
│   │   ├── auth.ts                 # JWT verification, DB status check, FORCE_PASSWORD_CHANGE guard, RBAC
│   │   ├── errorHandler.ts         # Standard error envelope + Postgres/Multer/Zod mapping
│   │   ├── rateLimit.ts            # Rate limiting (stricter on auth routes)
│   │   ├── upload.ts               # Multer configs (PDF max 20 MB + magic-byte check, CSV max 5 MB)
│   │   └── validate.ts             # ID, 10-digit phone, and ISO date validators
│   ├── workers/
│   │   └── emailWorker.ts          # Async email queue (SMTP via Nodemailer or safe mock mode)
│   ├── services/                   # Business logic (rules read from PostgreSQL, never hard-coded)
│   ├── routes/                     # Express routers mounted under /api
│   ├── utils/                      # Password policy/hashing, JWT/reset tokens, batch codes, CSV, URL check
│   ├── app.ts                      # Express app factory (Helmet, CORS, JSON, routes, errors)
│   └── server.ts                   # HTTP server + graceful shutdown
└── tests/
    └── api.test.ts                 # End-to-end integration tests running on real PostgreSQL 16 (PGlite)
```

### Standard Response Envelopes (Matches `dev_lms_yash`)

**Success:**
```json
{
  "success": true,
  "data": { ... }
}
```

**Error:**
```json
{
  "success": false,
  "error_code": "AUTH_ACCOUNT_LOCKED",
  "message": "Account locked after 5 failed attempts.",
  "details": {}
}
```

### Security Guardrails
- **RBAC everywhere:** All admin endpoints enforce `SUPER_ADMIN` (`403 FORBIDDEN` otherwise). Trainer queries are scoped by `trainer_id = current_user.id`.
- **Force password change:** While `is_first_login = true`, every protected endpoint except `/api/auth/me` and `/api/auth/change-password` returns `403 FORCE_PASSWORD_CHANGE`.
- **Account lockout:** 5 consecutive wrong passwords lock the account (`423 AUTH_ACCOUNT_LOCKED`); only a valid password reset link or admin resend-invite unlocks it.
- **Passwords:** Hashed with `bcrypt`; temporary passwords are generated with CSPRNG (`crypto.randomInt`) and **never stored, logged, or returned in plain text**.
- **Reset tokens:** 256-bit random tokens stored strictly as SHA-256 hashes, single-use, and time-limited (`PASSWORD_RESET_TTL_MINUTES`).
- **Uploads:** Module PDFs validate extension, MIME type, size (`≤ 20 MB`), AND `%PDF-` magic bytes, and are served through an authenticated role-checked route. Student CSV imports validate extension/type, size (`≤ 5 MB`), required headers, and sanitize output cells against spreadsheet formula injection.
- **Atomic CSV imports:** Each row executes inside its own PostgreSQL transaction (`BEGIN` / `COMMIT` / `ROLLBACK`), so valid rows succeed while invalid or ineligible rows land in the downloadable error CSV.
- **Password policy (matches frontend `src/lib/passwordPolicy.ts`):** Minimum 8 characters, at least 1 uppercase letter, 1 lowercase letter, and 1 number.

---

## 3. Quick Start

### Prerequisites
- **Node.js 20+**
- **PostgreSQL 16+** (e.g. Supabase or local PostgreSQL installation)

### Step 1: Configure Environment

```bash
cd backend
cp .env.example .env
```

Update `DATABASE_URL` in `.env` to point to your PostgreSQL / Supabase connection string.

### Step 2: Install Dependencies, Migrate & Seed

```bash
npm install
npm run db:setup        # runs migrations + seeds demo data (idempotent)
```

### Step 3: Run the Backend Server

```bash
npm run dev             # starts on http://localhost:4000
```

Verify it's running:
```bash
curl http://localhost:4000/api/health
```

### Step 4: Connect the Frontend (`dev_lms_yash`)

In `dev_lms_yash/.env`:
```env
VITE_API_BASE_URL=http://localhost:4000
VITE_USE_MOCKS=false
```

Then run `npm run dev` in `dev_lms_yash` (`http://localhost:5173`).

---

## 4. Seeded Demo Accounts

These match the existing frontend README accounts plus sample records from the architecture docs:

| Email | Password | Role | Notes |
|---|---|---|---|
| `admin@edunet.org` | `Admin@123` | `SUPER_ADMIN` | Full access to all admin APIs |
| `trainer@edunet.org` | `Temp@123` | `TRAINER` | `is_first_login = true` (forced password change on first login) |
| `meena.iyer@edunet.org` | `Trainer@123` | `TRAINER` | Active trainer |
| `arun.das@edunet.org` | `Trainer@123` | `TRAINER` | `is_active = false` (deactivated account example) |
| `student@edunet.org` | `Student@123` | `STUDENT` | Enrolled in sample batch `S4F-2026-001` |
| `rahul.d@gecn.ac.in` | *(temp)* | `STUDENT` | `email_status = FAILED` ("Not sent") |
| `kiran.fail@psg.ac.in` | *(temp)* | `STUDENT` | `email_status = FAILED` ("Not sent") |

---

## 5. API Reference

All routes are prefixed with `/api`. Protected routes require `Authorization: Bearer <token>`.

### Health
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/health` | Public | Server and PostgreSQL health check |

### Auth (F1, F1b, F8)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `POST` | `/auth/login` | Public | `{ email, password }` → `{ token, user }`. 5 failures → `423 AUTH_ACCOUNT_LOCKED`; deactivated → `403 AUTH_ACCOUNT_INACTIVE` |
| `GET` | `/auth/me` | JWT* | Refresh current user session on reload |
| `POST` | `/auth/change-password` | JWT* | `{ current_password, new_password }` → `{ user }`; clears `is_first_login` |
| `POST` | `/auth/forgot-password` | Public | `{ email }` → always returns success; sends time-limited reset link if account exists |
| `POST` | `/auth/reset-password` | Public | `{ token, new_password }` → updates password and unlocks locked account |

*\*Allowed while `is_first_login = true`. Every other authenticated endpoint returns `403 FORCE_PASSWORD_CHANGE`.*

### Programs (F2, P1) — `SUPER_ADMIN`
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/programs` | List all programs with `batch_count` |
| `GET` | `/programs/:id` | Get a single program |
| `POST` | `/programs` | Create program and its rules (validates percentages 0–100, `max_team_size ≥ 2` for `TEAM`/`BOTH`, ≥ 1 year & branch) |
| `PATCH` | `/programs/:id` | Update program rules |

### Institutions (F3) — `SUPER_ADMIN`
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/institutions?q=` | Search partner institutions by name, code, state, or district |
| `GET` | `/institutions/:id` | Get a single institution |
| `POST` | `/institutions` | Add institution (valid email, 10-digit phone; duplicate code → `409 DUPLICATE_INSTITUTION_CODE`) |
| `PATCH` | `/institutions/:id` | Update institution (duplicate code → `409 DUPLICATE_INSTITUTION_CODE`) |

### Courses & Course Builder (F4)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/courses?published=true` | Any JWT | Admins see draft & published; others see published only |
| `GET` | `/courses/:id` | Any JWT | Course with ordered `modules` (`404` for unpublished course if non-admin) |
| `POST` | `/courses` | `SUPER_ADMIN` | Create draft course (`is_published = false`) |
| `PATCH` | `/courses/:id` | `SUPER_ADMIN` | Update course title/description |
| `POST` | `/courses/:id/modules` | `SUPER_ADMIN` | Add module: JSON for `VIDEO_LINK` or `multipart/form-data` (`file`) for `PDF` |
| `PATCH` | `/courses/:id/modules/reorder` | `SUPER_ADMIN` | `{ module_ids: number[] }` — atomically updates `sequence_order` |
| `PATCH` | `/courses/:id/modules/:moduleId` | `SUPER_ADMIN` | Edit module title or replace material |
| `DELETE` | `/courses/:id/modules/:moduleId` | `SUPER_ADMIN` | Delete module and compact order (blocks removing last module of a published course) |
| `GET` | `/courses/:id/modules/:moduleId/material` | Any JWT | Role-checked streaming download of module PDF |
| `PATCH` | `/courses/:id/publish` | `SUPER_ADMIN` | Publish course (requires ≥ 1 module, else `400 COURSE_EMPTY`) |

### Batches & CSV Student Import (F5, F6)
| Method | Endpoint | Auth | Description |
|---|---|---|---|
| `GET` | `/batches/import-template` | `SUPER_ADMIN` | Download CSV template (`full_name,email,phone,year,branch,gender`) |
| `GET` | `/batches?program_id=&institution_id=&status=` | `SUPER_ADMIN`, `TRAINER` | List batches (trainers see only their own) |
| `GET` | `/batches/:id` | `SUPER_ADMIN`, `TRAINER` | Batch detail, inherited program rules & `latest_import` summary |
| `POST` | `/batches` | `SUPER_ADMIN` | Create batch (published course only, `end_date > start_date`, auto-generated unique `batch_code`) |
| `PATCH` | `/batches/:id` | `SUPER_ADMIN` | Update trainer or dates |
| `GET` | `/batches/:id/students` | `SUPER_ADMIN`, `TRAINER` | List enrolled students (phone hidden from trainers) |
| `POST` | `/batches/:id/import-students` | `SUPER_ADMIN` | Upload CSV (`file`, max 5 MB) for streamed import with per-row eligibility check & async welcome emails |
| `GET` | `/batches/:id/import-errors/:jobId.csv` | `SUPER_ADMIN` | Download error CSV (`Row,Email,Reason`) |

### Users & Account Emails (F7) — `SUPER_ADMIN`
| Method | Endpoint | Description |
|---|---|---|
| `GET` | `/users?q=&role=&email_status=&is_active=` | Returns `{ users, summary: { total, failed_emails } }` |
| `GET` | `/users/:id` | Get single user with batch summary |
| `POST` | `/users` | Create user with generated temp password (`is_first_login = true`) and email delivery |
| `PATCH` | `/users/:id` | Update `full_name`, `phone`, or `is_active` toggle (blocks self-deactivation) |
| `POST` | `/users/:id/resend-invite` | Generates a fresh temp password (old stops working), resets lockout, sets `is_first_login = true`, emails via `EmailWorker` |

---

## 6. How CSV Import Eligibility Works

1. Required CSV header columns: `full_name,email,phone,year,branch,gender` (case-insensitive, BOM-safe).
2. Each row runs inside its own database transaction:
   - Rejects missing fields, invalid email, non-10-digit phone, invalid year (1–4), or invalid gender.
   - Rejects duplicate email (`users.email` case-insensitive) or duplicate phone (`users.phone`).
   - Checks `year`, `branch` (supports common aliases like `CS`/`CSE` ↔ `Computer Science`, `IT` ↔ `Information Technology`, `ECE`, `EE`), and `gender` against the batch's **program** rules.
3. Valid rows create a `STUDENT` user (`is_first_login = true`) + `batch_enrollments` row and enqueue a welcome email with a random temporary password via `EmailWorker`.
4. Rejected rows are written to `import-errors-<batch_code>.csv` with `Row,Email,Reason`.

---

## 7. Email Transport Configuration

Set in `.env`:
- **`EMAIL_TRANSPORT=mock`** (default for local dev): marks deliveries `SENT` without printing any plain-text password. Domains listed in `SIMULATE_EMAIL_FAIL_DOMAINS` (default `fail.example`) mark `FAILED` so you can test the `"Not sent"` / `"Resend"` UI workflow.
- **`EMAIL_TRANSPORT=brevo`** (recommended on Render Free Tier, uses HTTPS port 443): sends real emails using `BREVO_API_KEY` and `EMAIL_FROM`.
- **`EMAIL_TRANSPORT=smtp`**: sends real emails using `SMTP_HOST`, `SMTP_PORT`, `SMTP_SECURE`, `SMTP_USER`, `SMTP_PASS`, and `EMAIL_FROM`.

---

## 8. Error Codes

| Error Code | HTTP | Meaning |
|---|---|---|
| `AUTH_INVALID_CREDENTIALS` | 401 | Wrong email or password (`details.attempts_left` included) |
| `AUTH_ACCOUNT_INACTIVE` | 403 | Deactivated account attempted login or access |
| `AUTH_ACCOUNT_LOCKED` | 423 | Account locked after 5 failed attempts |
| `FORCE_PASSWORD_CHANGE` | 403 | Temporary password must be changed before accessing other routes |
| `INVALID_CURRENT_PASSWORD` | 400 | Wrong current password on change-password |
| `RESET_TOKEN_INVALID` | 400 | Missing, expired, or already-used password reset token |
| `UNAUTHORIZED` | 401 | Missing or invalid Bearer JWT |
| `FORBIDDEN` | 403 | Insufficient role or batch ownership |
| `VALIDATION_ERROR` | 400 | Request schema/field validation failure |
| `DUPLICATE_INSTITUTION_CODE` | 409 | Institution code already exists |
| `COURSE_EMPTY` | 400 | Cannot publish empty course (or remove last module of published course) |
| `COURSE_NOT_PUBLISHED` | 400 | Cannot assign a draft course to a batch |
| `INVALID_FILE_TYPE` | 400 | Disallowed file extension, MIME type, or invalid PDF magic bytes |
| `FILE_TOO_LARGE` | 413 | Upload exceeds configured limit (20 MB PDF / 5 MB CSV) |
| `INVALID_BATCH_DATES` | 400 | `end_date` must be after `start_date` |
| `INVALID_CSV_HEADERS` | 400 | Missing required CSV columns |
| `DUPLICATE_EMAIL` / `DUPLICATE_PHONE` | 409 | Email or phone already registered |
| `CANNOT_DEACTIVATE_SELF` | 400 | Admin cannot deactivate their own account |
| `RATE_LIMITED` | 429 | Too many requests |

---

## 9. Scripts & Testing

```bash
npm run typecheck   # TypeScript strict check
npm run build       # Compile to dist/ + copy SQL migrations
npm start           # Run compiled production server (node dist/server.js)
npm run db:migrate  # Apply pending SQL migrations
npm run db:seed     # Seed demo data (idempotent)
npm run db:setup    # Migrate + seed
npm test            # Run integration tests on embedded PostgreSQL 16 (PGlite)
```

> **Note:** `npm test` uses `@electric-sql/pglite` (genuine PostgreSQL 16 compiled to WASM) so every `CHECK`, `UNIQUE`, `JSONB`, `FOREIGN KEY`, and transaction is verified without needing a separate database process.
