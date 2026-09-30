/**
 * Central database driver selector (migration: libsql/Turso -> Supabase).
 *
 * - `DB_DRIVER` unset, empty, or `libsql` (default): current behavior,
 *   byte-for-byte intact. Every service keeps importing from the current
 *   repos (raw libsql SQL).
 * - `DB_DRIVER=supabase`: flows that have been switched import from the
 *   parallel Drizzle repos (X-drizzle.ts modules over Supabase Postgres,
 *   TEST instance). Only env var NAMES are read here.
 * - Any OTHER value throws (see getDbDriver): an unknown driver must never
 *   fall back silently to libsql. Values are trimmed + lowercased first, so
 *   casing/spacing typos resolve to the intended driver.
 *
 * Cutover status: every repo call site in app/, lib/, components/ and hooks/
 * imports its domain's *-switch facade. Each facade re-exports the exact
 * public API of the libsql repo and branches per call:
 *   - libsql (default): calls the original ./X repo (the behavioral source of
 *     truth). Byte-for-byte identical to the pre-cutover path.
 *   - supabase: calls ./X-drizzle, normalizing the documented shape deltas
 *     (initiatives/peopleforce/users camelCase rows, task_sheet_derived row)
 *     so callers see the same domain shape either way.
 *
 * Raw-SQL services and actions are switched by the SAME selector, through
 * lib/db/query-switch.ts — they import "@/lib/db/query-switch", NOT
 * "@/lib/db/query". That covers lib/services/analytics.ts, pm-dashboard.ts,
 * seguimiento.ts, timeoff.ts, lib/actions/daily-tasks.ts, guardias.ts,
 * gap-justifications-core.ts and the rest: under DB_DRIVER=supabase the same
 * SQL runs on Postgres via Drizzle, with a per-call-site dialect variant only
 * where SQLite syntax is not valid Postgres. There is no longer a class of
 * "unswitched raw-SQL" callers.
 *
 * The boundary is machine-enforced, not a convention: tests/db-driver-boundaries.test.ts
 * fails the build if any module outside the switch layer reaches the libsql
 * engine (lib/db/query.ts, lib/db/connection.ts, or a raw lib/db/repos/X.ts),
 * and it carries the explicit inventory of the crossings that remain. Read that
 * list before adding an import: if the entry you need is not on it, the import
 * has to be a *-switch or @/lib/db/query-switch import.
 *
 * SERVER-SAFE: reads env only, never secrets, no side effects at import.
 */
export type DbDriver = "libsql" | "supabase";

/**
 * Active driver, resolved from DB_DRIVER.
 *
 * The value is trimmed and lowercased before comparison so operator typos in
 * casing or spacing (" Supabase", "SUPABASE ") resolve to the intended driver
 * instead of a silent fallback.
 *
 * Fail-safe rules:
 * - unset, empty/whitespace, or "libsql"  -> libsql (safe default).
 * - "supabase"                            -> supabase.
 * - ANY other value -> throw. A typo such as "postgres" or "1" must NEVER
 *   silently leave the app writing to local SQLite while the operator believes
 *   it is on Supabase (split-brain). Unknown values are configuration errors.
 */
export function getDbDriver(): DbDriver {
  const raw = (process.env.DB_DRIVER ?? "").trim().toLowerCase();
  if (raw === "" || raw === "libsql") return "libsql";
  if (raw === "supabase") return "supabase";
  throw new Error(
    `Invalid DB_DRIVER "${process.env.DB_DRIVER}". Expected "libsql" or "supabase". ` +
      `Refusing to fall back silently: an unknown value would turn this process into a ` +
      `split-brain writer against the wrong database.`,
  );
}

/** True only when DB_DRIVER=supabase. */
export function isSupabaseDriver(): boolean {
  return getDbDriver() === "supabase";
}
