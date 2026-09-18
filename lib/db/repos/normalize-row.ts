/**
 * Drizzle repo row-shape normalization — the dialect boundary for the
 * `X-drizzle.ts` repositories over Supabase Postgres.
 *
 * The libsql/Turso client returns `timestamptz` as ISO `YYYY-MM-DDTHH:mm:ssZ`,
 * but postgres-js echoes it as `YYYY-MM-DD HH:mm:ss[.fff]+00`. Every Drizzle
 * column declared `timestamp(..., { mode: "string" })` returns that raw string,
 * so a Drizzle repo would leak the Postgres shape to callers and drift from the
 * libsql contract (e.g. `/api/sync-status` -> `lastSyncedAt`).
 *
 * `normalizeRowTimestamps` walks a freshly-built plain row and rewrites every
 * string that matches the Postgres timestamptz shape to the exact ISO form the
 * libsql client emits. Values that are not timestamps (wall-clock "HH:MM",
 * date-only "YYYY-MM-DD", JSON blobs, free text) never match and pass through
 * unchanged, so this is safe to apply to whole rows.
 *
 * Repos MUST call it once per row inside their row-mapper (`toX`), which is the
 * single place where driver rows become domain objects.
 */
import { normalizePostgresTimestamp } from "../postgres-raw";

/** Postgres timestamptz echo: `YYYY-MM-DD HH:mm:ss[.fff]+00` (UTC). */
const PG_TIMESTAMPTZ = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?\+00$/;

/** True when `value` is the raw Postgres timestamptz string shape. */
export function isPostgresTimestamp(value: unknown): value is string {
  return typeof value === "string" && PG_TIMESTAMPTZ.test(value);
}

/**
 * Returns a shallow copy of `row` with every timestamptz-shaped string
 * normalized to the libsql ISO form. Nested plain objects are normalized
 * recursively (mappers sometimes embed a sub-row), arrays are preserved.
 */
export function normalizeRowTimestamps<T extends Record<string, unknown>>(row: T): T {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(row)) {
    const value = row[key];
    if (isPostgresTimestamp(value)) {
      out[key] = normalizePostgresTimestamp(value);
    } else if (Array.isArray(value)) {
      out[key] = value.map((item) =>
        item !== null && typeof item === "object" && !Array.isArray(item)
          ? normalizeRowTimestamps(item as Record<string, unknown>)
          : item,
      );
    } else if (value !== null && typeof value === "object") {
      out[key] = normalizeRowTimestamps(value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}
