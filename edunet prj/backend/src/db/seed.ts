import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDb, type Database } from "./pool.js";
import { hashPassword } from "../utils/password.js";
import { runMigrations } from "./migrate.js";

/**
 * Seeds realistic sample data matching:
 *  - Frontend MSW demo accounts (dev_lms_yash/src/mocks/handlers.ts)
 *  - Edunet 2026 programs from the Super Admin PDF (page 2)
 *  - Partner institutions, sample courses (draft + published), batches & enrollments
 * Idempotent: safe to run multiple times without creating duplicates.
 */
export const seedDatabase = async (db: Database = getDb()): Promise<void> => {
  await runMigrations(db);

  // 1. Users (matches frontend demo accounts + screenshot users)
  const demoUsers = [
    {
      full_name: "Asha Admin",
      email: "admin@edunet.org",
      phone: "9800000001",
      password: await hashPassword("Admin@123"),
      role: "SUPER_ADMIN",
      year: null,
      branch: null,
      gender: null,
      is_first_login: false,
      is_active: true,
      email_status: "SENT",
    },
    {
      full_name: "Ravi Trainer",
      email: "trainer@edunet.org",
      phone: "9800000002",
      password: await hashPassword("Temp@123"),
      role: "TRAINER",
      year: null,
      branch: null,
      gender: null,
      is_first_login: true, // Matches frontend README demo account
      is_active: true,
      email_status: "SENT",
    },
    {
      full_name: "Meena Iyer",
      email: "meena.iyer@edunet.org",
      phone: "9800000003",
      password: await hashPassword("Trainer@123"),
      role: "TRAINER",
      year: null,
      branch: null,
      gender: null,
      is_first_login: false,
      is_active: true,
      email_status: "SENT",
    },
    {
      full_name: "Arun Das",
      email: "arun.das@edunet.org",
      phone: "9800000004",
      password: await hashPassword("Trainer@123"),
      role: "TRAINER",
      year: null,
      branch: null,
      gender: null,
      is_first_login: false,
      is_active: false, // Demonstrates deactivated user
      email_status: "SENT",
    },
    {
      full_name: "Priya Student",
      email: "student@edunet.org",
      phone: "9822045512",
      password: await hashPassword("Student@123"),
      role: "STUDENT",
      year: 3,
      branch: "Computer Science",
      gender: "FEMALE",
      is_first_login: false,
      is_active: true,
      email_status: "SENT",
    },
    {
      full_name: "Rahul Deshmukh",
      email: "rahul.d@gecn.ac.in",
      phone: "9822011112",
      password: await hashPassword("Temp@1234"),
      role: "STUDENT",
      year: 3,
      branch: "Computer Science",
      gender: "MALE",
      is_first_login: true,
      is_active: true,
      email_status: "FAILED", // Demonstrates "Not sent" state for Resend testing
    },
    {
      full_name: "Ananya R",
      email: "ananya@psg.ac.in",
      phone: "9443011113",
      password: await hashPassword("Temp@1234"),
      role: "STUDENT",
      year: 2,
      branch: "Computer Science",
      gender: "FEMALE",
      is_first_login: true,
      is_active: true,
      email_status: "SENT",
    },
    {
      full_name: "Kiran P",
      email: "kiran.fail@psg.ac.in",
      phone: "9443011114",
      password: await hashPassword("Temp@1234"),
      role: "STUDENT",
      year: 3,
      branch: "BCA",
      gender: "MALE",
      is_first_login: true,
      is_active: true,
      email_status: "FAILED",
    },
  ];

  for (const u of demoUsers) {
    await db.query(
      `INSERT INTO users (full_name, email, phone, password_hash, role, year, branch, gender, is_first_login, is_active, email_status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (LOWER(email)) DO NOTHING`,
      [u.full_name, u.email, u.phone, u.password, u.role, u.year, u.branch, u.gender, u.is_first_login, u.is_active, u.email_status],
    );
  }

  // 2. Programs (from Super Admin PDF p.2 + screenshot)
  const programs = [
    {
      name: "Skills4Future — Foundation Course",
      code_prefix: "S4F",
      sponsor: "Shell India",
      eligibility_years: [2, 3, 4],
      eligibility_branches: [
        "Computer Science",
        "Information Technology",
        "Electronics & Communication",
        "Electrical Engineering",
        "Mechatronics",
        "Data Science",
      ],
      eligibility_gender: "ANY",
      min_attendance_pct: 70,
      pass_pct: 60,
      max_retakes: 1,
      project_mode: "SOLO",
      max_team_size: 1,
      project_required: false,
      cert_template_id: "shell-s4f-foundation",
      trainer_messaging_enabled: true,
    },
    {
      name: "Skills4Future — Advanced Course",
      code_prefix: "S4F",
      sponsor: "Shell India",
      eligibility_years: [3, 4],
      eligibility_branches: ["Computer Science", "Information Technology", "Data Science"],
      eligibility_gender: "ANY",
      min_attendance_pct: 70,
      pass_pct: 60,
      max_retakes: 1,
      project_mode: "TEAM",
      max_team_size: 4,
      project_required: true,
      cert_template_id: "shell-s4f-advanced",
      trainer_messaging_enabled: true,
    },
    {
      name: "AICTE Virtual Internship",
      code_prefix: "AICTE",
      sponsor: "Shell India & AICTE",
      eligibility_years: [2, 3],
      eligibility_branches: ["Computer Science", "BCA"],
      eligibility_gender: "ANY",
      min_attendance_pct: 75,
      pass_pct: 60,
      max_retakes: 1,
      project_mode: "TEAM",
      max_team_size: 3,
      project_required: true,
      cert_template_id: "aicte-virtual-internship",
      trainer_messaging_enabled: true,
    },
    {
      name: "Skills4Future — Faculty Development (FDP)",
      code_prefix: "FDP",
      sponsor: "Shell India & AICTE",
      eligibility_years: [1, 2, 3, 4],
      eligibility_branches: ["Computer Science", "Information Technology", "Electronics & Communication", "Electrical Engineering", "Mechanical"],
      eligibility_gender: "ANY",
      min_attendance_pct: 60,
      pass_pct: 60,
      max_retakes: 1,
      project_mode: "SOLO",
      max_team_size: 1,
      project_required: false,
      cert_template_id: "shell-s4f-fdp",
      trainer_messaging_enabled: true,
    },
  ];

  for (const p of programs) {
    await db.query(
      `INSERT INTO programs (
        name, code_prefix, sponsor, eligibility_years, eligibility_branches,
        eligibility_gender, min_attendance_pct, pass_pct, max_retakes,
        project_mode, max_team_size, project_required, cert_template_id,
        trainer_messaging_enabled
      ) VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8,$9,$10,$11,$12,$13,$14)
      ON CONFLICT (LOWER(name)) DO NOTHING`,
      [
        p.name,
        p.code_prefix,
        p.sponsor,
        JSON.stringify(p.eligibility_years),
        JSON.stringify(p.eligibility_branches),
        p.eligibility_gender,
        p.min_attendance_pct,
        p.pass_pct,
        p.max_retakes,
        p.project_mode,
        p.max_team_size,
        p.project_required,
        p.cert_template_id,
        p.trainer_messaging_enabled,
      ],
    );
  }

  // 3. Partner Institutions (from Super Admin PDF p.11)
  const institutions = [
    {
      name: "Govt. Engineering College, Nagpur",
      code: "GECN-MH-014",
      state: "Maharashtra",
      district: "Nagpur",
      contact_person: "Dr. S. Patil",
      contact_phone: "9822011223",
      contact_email: "tpo@gecn.ac.in",
    },
    {
      name: "PSG College of Technology",
      code: "PSGCT-TN-002",
      state: "Tamil Nadu",
      district: "Coimbatore",
      contact_person: "Prof. R. Kannan",
      contact_phone: "9443055120",
      contact_email: "tpo@psgtech.ac.in",
    },
    {
      name: "ITI Pusa",
      code: "ITIP-DL-007",
      state: "Delhi",
      district: "New Delhi",
      contact_person: "Mr. A. Verma",
      contact_phone: "9811044210",
      contact_email: "principal@itipusa.edu.in",
    },
    {
      name: "LD College of Engineering",
      code: "LDCE-GJ-021",
      state: "Gujarat",
      district: "Ahmedabad",
      contact_person: "Dr. M. Shah",
      contact_phone: "9925030311",
      contact_email: "tpo@ldce.ac.in",
    },
    {
      name: "RV College of Engineering",
      code: "RVCE-KA-005",
      state: "Karnataka",
      district: "Bengaluru",
      contact_person: "Dr. K. Rao",
      contact_phone: "9845066710",
      contact_email: "tpo@rvce.edu.in",
    },
  ];

  for (const inst of institutions) {
    await db.query(
      `INSERT INTO institutions (name, code, state, district, contact_person, contact_phone, contact_email)
       VALUES ($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (code) DO NOTHING`,
      [inst.name, inst.code, inst.state, inst.district, inst.contact_person, inst.contact_phone, inst.contact_email],
    );
  }

  // 4. Courses & modules (one published, one draft matching screenshot)
  const existingCourses = await db.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM courses");
  if ((existingCourses.rows[0]?.count ?? 0) === 0) {
    const s4fCourse = await db.query<{ id: number }>(
      `INSERT INTO courses (course_code, title, description, is_published)
       VALUES ($1, $2, $3, TRUE) RETURNING id`,
      [
        "S4F-101",
        "Skills4Future Foundation Course",
        "Core green technology, Python programming, data visualisation, ML for environmental monitoring, and AI ethics.",
      ],
    );
    const s4fCourseId = s4fCourse.rows[0].id;
    const s4fModules = [
      { title: "Introduction to Green Technology", type: "VIDEO_LINK", url: "https://www.youtube.com/watch?v=green-tech-intro" },
      { title: "Python Programming Basics", type: "VIDEO_LINK", url: "https://www.youtube.com/watch?v=python-basics" },
      { title: "Data Visualisation with Matplotlib", type: "VIDEO_LINK", url: "https://www.youtube.com/watch?v=matplotlib-viz" },
      { title: "ML for Environmental Monitoring", type: "VIDEO_LINK", url: "https://www.youtube.com/watch?v=ml-env" },
      { title: "AI Ethics", type: "VIDEO_LINK", url: "https://www.youtube.com/watch?v=ai-ethics" },
    ];
    for (let i = 0; i < s4fModules.length; i++) {
      await db.query(
        `INSERT INTO course_modules (course_id, title, sequence_order, material_type, material_url)
         VALUES ($1,$2,$3,$4,$5)`,
        [s4fCourseId, s4fModules[i].title, i + 1, s4fModules[i].type, s4fModules[i].url],
      );
    }

    const aiEthics = await db.query<{ id: number }>(
      `INSERT INTO courses (course_code, title, description, is_published)
       VALUES ($1, $2, $3, FALSE) RETURNING id`,
      ["AI-101", "AI Ethics Primer", "Practical case studies on responsible AI and bias mitigation."],
    );
    const aiEthicsId = aiEthics.rows[0].id;
    await db.query(
      `INSERT INTO course_modules (course_id, title, sequence_order, material_type, material_url)
       VALUES
         ($1, 'Case study', 1, 'VIDEO_LINK', 'https://vimeo.com/123'),
         ($1, 'Responsible AI talk', 2, 'VIDEO_LINK', 'https://www.youtube.com/watch?v=abc')`,
      [aiEthicsId],
    );
  }

  // 5. Sample Batch & Enrollments
  const existingBatches = await db.query<{ count: number }>("SELECT COUNT(*)::int AS count FROM batches");
  if ((existingBatches.rows[0]?.count ?? 0) === 0) {
    const progRes = await db.query<{ id: number }>("SELECT id FROM programs WHERE name = $1", [
      "Skills4Future — Foundation Course",
    ]);
    const instRes = await db.query<{ id: number }>("SELECT id FROM institutions WHERE code = $1", ["GECN-MH-014"]);
    const courseRes = await db.query<{ id: number }>("SELECT id FROM courses WHERE is_published = TRUE ORDER BY id LIMIT 1");
    const trainerRes = await db.query<{ id: number }>("SELECT id FROM users WHERE LOWER(email) = 'trainer@edunet.org'");
    const studentsRes = await db.query<{ id: number }>(
      "SELECT id FROM users WHERE LOWER(email) IN ('student@edunet.org', 'rahul.d@gecn.ac.in')",
    );

    if (progRes.rows[0] && instRes.rows[0] && courseRes.rows[0] && trainerRes.rows[0]) {
      const batchRes = await db.query<{ id: number }>(
        `INSERT INTO batches (batch_code, program_id, institution_id, course_id, trainer_id, start_date, end_date, status)
         VALUES ('S4F-2026-001', $1, $2, $3, $4, '2027-01-05', '2027-02-28', 'ACTIVE')
         RETURNING id`,
        [progRes.rows[0].id, instRes.rows[0].id, courseRes.rows[0].id, trainerRes.rows[0].id],
      );
      for (const s of studentsRes.rows) {
        await db.query(
          `INSERT INTO batch_enrollments (batch_id, student_id)
           VALUES ($1, $2)
           ON CONFLICT (batch_id, student_id) DO NOTHING`,
          [batchRes.rows[0].id, s.id],
        );
      }
    }
  }
};

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  seedDatabase()
    .then(async () => {
      console.log("Seed completed successfully.");
      console.log("Demo accounts:");
      console.log("  admin@edunet.org   / Admin@123   (SUPER_ADMIN)");
      console.log("  trainer@edunet.org / Temp@123    (TRAINER, is_first_login=true)");
      console.log("  student@edunet.org / Student@123 (STUDENT)");
      await getDb().end();
    })
    .catch(async (err) => {
      console.error("Seed failed:", err);
      await getDb().end();
      process.exit(1);
    });
}
