import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getDb, type Database } from "./pool.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const runMigrations = async (db: Database = getDb()): Promise<string[]> => {
  await db.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      filename TEXT PRIMARY KEY,
      applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  const migrationsDir = path.join(__dirname, "migrations");
  const files = fs
    .readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  const appliedRes = await db.query<{ filename: string }>("SELECT filename FROM schema_migrations");
  const applied = new Set(appliedRes.rows.map((r) => r.filename));
  const executed: string[] = [];

  for (const filename of files) {
    if (applied.has(filename)) continue;
    const sql = fs.readFileSync(path.join(migrationsDir, filename), "utf8");
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (filename) VALUES ($1)", [filename]);
      await client.query("COMMIT");
      executed.push(filename);
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    } finally {
      client.release();
    }
  }

  return executed;
};

// Allow running directly via `npm run db:migrate`
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runMigrations()
    .then(async (applied) => {
      console.log(
        applied.length
          ? `Applied migrations: ${applied.join(", ")}`
          : "Database schema is already up to date.",
      );
      await getDb().end();
    })
    .catch(async (err) => {
      console.error("Migration failed:", err);
      await getDb().end();
      process.exit(1);
    });
}
