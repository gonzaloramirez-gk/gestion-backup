/**
 * Raw parameterized SQL over Supabase Postgres (Drizzle), SERVER-ONLY.
 *
 * The driver-switch facade (./query-switch) routes raw `query`/`queryOne`/
 * `mutate` calls here when DB_DRIVER=supabase, so flows that historically used
 * ad-hoc SQL keep reading/writing the ACTIVE database instead of silently
 * hitting local SQLite (split-brain).
 *
 * Dialect contract:
 * - `?` placeholders become bound `$n` parameters through Drizzle's `sql`
 *   template (values are never interpolated into the SQL text).
 * - Postgres folds UNQUOTED identifiers to lowercase, so every camelCase alias
 *   in the Supabase SQL variant must be double-quoted (e.g. `AS "personId"`).
 * - `timestamptz` is returned by the driver as `YYYY-MM-DD HH:mm:ss[.fff]+00`;
 *   it is normalized to the SQLite-compatible ISO string (`...T...Z`) so
 *   callers (and parity probes) see the same shape in both drivers.
 * - bigint/numeric aggregates (COUNT, AVG, ...) arrive as strings; the
 *   Supabase SQL variants cast them (`::int`, `::float8`) instead of this
 *   adapter guessing, so no genuine text value is ever reinterpreted.
 */
import { sql, type SQL } from "drizzle-orm";
import type { InValue } from "@libsql/client";

import { getDrizzleDb } from "./drizzle";

/** Driver timestamp shape for `timestamptz` values (UTC). */
const PG_TIMESTAMPTZ = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\+00$/;

/**
 * Postgres echoes `timestamptz` as `YYYY-MM-DD HH:mm:ss[.fff]+00`, while the
 * libsql/Turso client yields `YYYY-MM-DDTHH:mm:ss.sssZ`. Every Drizzle repo
 * returns `timestamp(..., { mode: "string" })` verbatim, so a timestamptz
 * column would leak the Postgres shape to callers and break the cross-driver
 * contract (e.g. `/api/sync-status` -> `lastSyncedAt`).
 *
 * Normalizing here — the single dialect boundary — keeps the Drizzle and
 * libsql repositories returning the EXACT same ISO string for the same instant.
 * Non-timestamp strings (wall-clock "HH:MM", date-only, free text) never match
 * the pattern and are passed through untouched.
 */
export function normalizePostgresTimestamp(value: string): string {
  if (!PG_TIMESTAMPTZ.test(value)) return value;
  const iso = `${value.replace(" ", "T").slice(0, -3)}Z`;
  return new Date(iso).toISOString();
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === "string" && PG_TIMESTAMPTZ.test(value)) {
    const iso = `${value.replace(" ", "T").slice(0, -3)}Z`;
    return new Date(iso).toISOString();
  }
  return value;
}

/**
 * Splits a raw SQL string on `?` placeholders and binds each argument through
 * Drizzle's template so the driver sends real `$1..$n` parameters.
 *
 * IMPORTANT: a literal `?` inside the SQL (none today) would be misread — the
 * placeholder count is validated against the argument count to fail loudly.
 */
function bind(text: string, args: InValue[]): SQL {
  const parts = text.split("?");
  const placeholders = parts.length - 1;
  if (placeholders !== args.length) {
    throw new Error(
      `Raw SQL placeholder mismatch: found ${placeholders} "?" but got ${args.length} argument(s).`,
    );
  }
  const segments: SQL[] = [];
  parts.forEach((part, index) => {
    if (part) segments.push(sql.raw(part));
    if (index < args.length) segments.push(sql`${args[index]}`);
  });
  return sql.join(segments);
}

/** Runs a read statement, returning rows with normalized timestamp strings. */
export async function runRaw<T>(text: string, args: InValue[]): Promise<T[]> {
  const result = await getDrizzleDb().execute(bind(text, args));
  const rows = result as unknown as Array<Record<string, unknown>>;
  return rows.map((row) => {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(row)) out[key] = normalizeValue(row[key]);
    return out;
  }) as unknown as T[];
}

/** Runs a write statement; returns the number of affected rows. */
export async function runRawMutate(text: string, args: InValue[]): Promise<number> {
  const result = (await getDrizzleDb().execute(bind(text, args))) as unknown as {
    count?: number;
  };
  return Number(result.count ?? 0);
}
