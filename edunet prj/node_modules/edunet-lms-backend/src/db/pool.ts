
import pg from "pg";
import { env } from "../config/env.js";

const { Pool, types } = pg;

// Return PostgreSQL DATE columns as plain YYYY-MM-DD strings.
types.setTypeParser(1082, (val: string) => val);

// Return NUMERIC columns as JavaScript numbers.
types.setTypeParser(1700, (val: string) => Number(val));

// Return INT8 (COUNT(*)) as JavaScript numbers.
types.setTypeParser(20, (val: string) => Number(val));

export interface QueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface Queryable {
  query<T = Record<string, unknown>>(
    text: string,
    params?: unknown[]
  ): Promise<QueryResultLike<T>>;
}

export interface DatabaseClient extends Queryable {
  release(): void;
}

export interface Database extends Queryable {
  connect(): Promise<DatabaseClient>;
  end(): Promise<void>;
}

let activeDb: Database | null = null;

export const getDb = (): Database => {
  if (!activeDb) {
    const usesSupabase = /supabase\.(co|com)/i.test(env.DATABASE_URL);
    const pool = new Pool({
      connectionString: env.DATABASE_URL,

      // Supabase and production hosts require SSL (pooler uses a proxy cert).
      ssl:
        env.NODE_ENV === "production" || usesSupabase
          ? { rejectUnauthorized: false }
          : undefined,

      max: 10,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
    });

    pool.on("error", (err) => {
      console.error("Unexpected PostgreSQL pool error:", err);
    });

    activeDb = pool as unknown as Database;
  }

  return activeDb;
};

/** Used by integration tests to plug in an isolated PostgreSQL instance. */
export const setDb = (db: Database | null): void => {
  activeDb = db;
};

/** Runs fn inside a PostgreSQL transaction. */
export const withTransaction = async <T>(
  fn: (client: Queryable) => Promise<T>,
  db: Database = getDb(),
): Promise<T> => {
  const client = await db.connect();

  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // Ignore rollback errors.
    }

    throw err;
  } finally {
    client.release();
  }
};
