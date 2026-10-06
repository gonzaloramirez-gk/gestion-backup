/**
 * Driver-switched raw-SQL access (migration: libsql/Turso -> Supabase).
 *
 * Same pattern as lib/db/driver.ts + the `X-switch.ts` repo facades, but for
 * the services/actions that still issue ad-hoc SQL instead of going through a
 * repo:
 * - DB_DRIVER=libsql (default): delegates byte-for-byte to ./query, i.e. the
 *   original libsql client. Zero behavior change.
 * - DB_DRIVER=supabase: binds the Supabase SQL variant through Drizzle against
 *   Postgres (./postgres-raw). No flow keeps writing local SQLite.
 *
 * `SqlInput` lets a call site supply a dialect-adapted SQL variant when the
 * original SQLite SQL is not valid Postgres (quoted camelCase aliases,
 * `date(x,'-11 hours')`, `COLLATE NOCASE`, aggregate casts, subquery aliases,
 * GROUP BY completeness). Dialect-neutral queries keep a single string.
 *
 * Why raw SQL variants instead of Drizzle builders: every migrated call site
 * consumes snake_case rows and aggregates with exact numeric types. Rebinding
 * them to builders would force a camelCase remap at each call site and risk
 * silent shape drift; Drizzle's parameterized `sql` template executes the same
 * SQL through the same driver while keeping the row shape byte-identical.
 *
 * SERVER-SAFE: reads the driver flag only; no secrets, no import-time I/O.
 */
import type { InValue } from "@libsql/client";

import { getDbDriver } from "./driver";
import * as libsql from "./query";

export type SqlInput = string | { libsql: string; supabase: string };

function libsqlSql(input: SqlInput): string {
  return typeof input === "string" ? input : input.libsql;
}

function supabaseSql(input: SqlInput): string {
  return typeof input === "string" ? input : input.supabase;
}

export async function query<T>(input: SqlInput, args: InValue[] = []): Promise<T[]> {
  if (getDbDriver() === "supabase") {
    const { runRaw } = await import("./postgres-raw");
    return runRaw<T>(supabaseSql(input), args);
  }
  return libsql.query<T>(libsqlSql(input), args);
}

export async function queryOne<T>(input: SqlInput, args: InValue[] = []): Promise<T | undefined> {
  if (getDbDriver() === "supabase") {
    const { runRaw } = await import("./postgres-raw");
    return (await runRaw<T>(supabaseSql(input), args))[0];
  }
  return libsql.queryOne<T>(libsqlSql(input), args);
}

/** Runs a write statement; returns the number of affected rows. */
export async function mutate(input: SqlInput, args: InValue[] = []): Promise<number> {
  if (getDbDriver() === "supabase") {
    const { runRawMutate } = await import("./postgres-raw");
    return runRawMutate(supabaseSql(input), args);
  }
  return libsql.mutate(libsqlSql(input), args);
}

/**
 * In-process write counter shared by the read caches. It is a global counter,
 * not a database read, so it is driver-independent: the switch layer owns it
 * precisely so read-cache/read-request never reach ./query directly.
 */
export { getWriteVersion, bumpWriteVersion } from "./query";
