import pg from "pg";
import { env } from "../config/env.js";

const { Pool, types } = pg;

// Return PostgreSQL DATE columns as plain "YYYY-MM-DD" strings instead of JS Date objects (avoids timezone shifts)
types.setTypeParser(1082, (val: string) => val);
// Return NUMERIC columns as JS numbers
types.setTypeParser(1700, (val: string) => Number(val));
// Return INT8 (COUNT(*)) as JS number
types.setTypeParser(20, (val: string) => Number(val));

export interface QueryResultLike<T = Record<string, unknown>> {
  rows: T[];
  rowCount: number | null;
}

export interface Queryable {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResultLike<T>>;
}

export interface DatabaseClient extends Queryable {
  release(): void;
}

export interface Database {
  query<T = Record<string, unknown>>(text: string, params?: unknown[]): Promise<QueryResultLike<T>>;
  connect(): Promise<DatabaseClient>;
  end(): Promise<void>;
}

let activeDb: Database | null = null;

export const getDb = (): Database => {
  if (!activeDb) {
    activeDb = new Pool({
      connectionString: env.DATABASE_URL,
      max: 20,
      idleTimeoutMillis: 30_000,
    }) as unknown as Database;
  }
  return activeDb;
};

/** Used by integration tests to plug in an isolated PostgreSQL (PGlite) instance. */
export const setDb = (db: Database | null): void => {
  activeDb = db;
};

/** Runs `fn` inside a PostgreSQL transaction (BEGIN / COMMIT / ROLLBACK). */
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
      // ignore rollback error when connection is already aborted
    }
    throw err;
  } finally {
    client.release();
  }
};
