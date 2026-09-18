/**
 * Drizzle client over Supabase Postgres (TEST) — SERVER-ONLY.
 *
 * Never import this module from client components: the connection string
 * authenticates the server to the database and must never reach the browser.
 *
 * libsql (lib/db/connection.ts + lib/db/repos/*) stays the live path.
 * Nothing here is wired into production code yet — parallel-only access
 * for the migration spikes (see lib/db/repos/holidays-drizzle.ts).
 */
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";

import * as schema from "./drizzle-schema";

export type DrizzleDb = PostgresJsDatabase<typeof schema>;

const globalForDrizzle = globalThis as typeof globalThis & {
  __trackerDrizzleDb?: DrizzleDb;
  __trackerDrizzleClient?: ReturnType<typeof postgres>;
};

function connectionString(): string {
  // Only env var NAMES appear here; values are never logged or committed.
  const url = process.env.SUPABASE_DB_URL || process.env.DATABASE_URL;
  if (!url) {
    throw new Error("Missing SUPABASE_DB_URL or DATABASE_URL.");
  }
  return url;
}

/**
 * Shared Drizzle database for the current process (one postgres-js client,
 * guarded through globalThis like the libsql singleton). Uses
 * prepare: false so it works through the Supabase pooler in transaction
 * mode; sessions stay short (one query per call from the repos).
 */
export function getDrizzleDb(): DrizzleDb {
  if (!globalForDrizzle.__trackerDrizzleDb) {
    globalForDrizzle.__trackerDrizzleClient = postgres(connectionString(), {
      prepare: false,
    });
    globalForDrizzle.__trackerDrizzleDb = drizzle(globalForDrizzle.__trackerDrizzleClient, {
      schema,
    });
  }
  return globalForDrizzle.__trackerDrizzleDb;
}

/** Closes the underlying client (used by one-off scripts, not the app). */
export async function closeDrizzle(): Promise<void> {
  const client = globalForDrizzle.__trackerDrizzleClient;
  globalForDrizzle.__trackerDrizzleDb = undefined;
  globalForDrizzle.__trackerDrizzleClient = undefined;
  if (client) await client.end();
}
