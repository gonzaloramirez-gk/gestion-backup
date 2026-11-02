/**
 * User-day-time repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/user-day-time.ts (migration 106): the
 * merged daily-interval aggregate `initiative_user_time_days` that /analytics
 * reads instead of scanning raw rows. The libsql functions stay the live path —
 * the Drizzle counterparts are reached only through ./user-day-time-switch.
 *
 * EQUIVALENCE NOTES (explicit dialect decisions):
 * - TRANSACTIONS. The libsql original issues `client.batch(statements, "write")`
 *   — DELETE + INSERTs must be indivisible or a reader catches the window where
 *   a task's day has NO union row (the day reads as zero time). `client.batch()`
 *   has no Postgres equivalent, so the same atomic unit comes from
 *   `db.transaction()`. It ALSO takes a transaction-scoped advisory lock on the
 *   scope (see SHEET_SCOPE_LOCK_SEED) as its first statement: libsql serializes
 *   writers, so its DELETE+INSERT can never interleave, but Postgres does not,
 *   and when the partition is EMPTY the DELETE locks no row — a competing
 *   INSERT of the same key slips past it and fails on the PK where libsql would
 *   have produced last-writer-wins. The lock restores that serialized outcome
 *   for one scope; different scopes touch disjoint rows and hold disjoint locks.
 * - JSON. `intervals_json` is a plain TEXT column on both engines: the domain
 *   (`foldSheetUserDayUnion`) already hands over a `JSON.stringify` payload, so
 *   the value is stored and read back byte-for-byte with no parse/stringify
 *   round trip on either side. Nothing here re-serializes it.
 * - AFFECTED ROWS. `replaceSheetUserDayTime` returns `void` on libsql and reads
 *   no `rowsAffected`, so no `.returning()` / row-count shim is needed.
 * - NUMBERS. libsql coerces `union_seconds` with `Number(...)` on read and
 *   `Math.max(0, Math.trunc(...))` on write; the Drizzle mapper applies the same
 *   read coercion (`integer()` normally returns a number already) and the same
 *   write truncation, so a fractional/negative input cannot reach Postgres's
 *   strict `integer` type where SQLite would have accepted a float.
 * - ORDERING. Both reads keep the libsql `ORDER BY` (art_date, user_key) and
 *   (art_date, scope_id); the pairs query keeps `SELECT DISTINCT ... ORDER BY
 *   source, scope_id, user_key` — all three ORDER BY expressions are in the
 *   select list, so Postgres does not raise 42P10. The columns are ordered with
 *   plain `asc()` as on libsql, with the documented caveat that the Unicode
 *   collation of `text` can differ from SQLite's BINARY for mixed-case/accents.
 * - INPUT DEDUPE. `listUserDayTimeForUser` trims/dedupes `userKeys` and returns
 *   `[]` for an empty set, exactly like the original (an empty `IN ()` is not
 *   valid SQL on either engine).
 */
import { and, asc, eq, gte, inArray, lte, sql } from "drizzle-orm";

import type { UserDayTimeRow } from "@/lib/domain/user-day-time";

import { getDrizzleDb } from "../drizzle";
import { initiativeUserTimeDays } from "../drizzle-schema";
import type { UserDayTimeDbRow, UserDayTimePairRow, UserDayTimeRangeRow } from "./user-day-time";
import { normalizeRowTimestamps } from "./normalize-row";

export type { UserDayTimeDbRow, UserDayTimePairRow, UserDayTimeRangeRow } from "./user-day-time";

type UserDayTimeRawRow = typeof initiativeUserTimeDays.$inferSelect;

/** Write chunk size — matches the other Drizzle repos; efficiency only. */
const INSERT_CHUNK = 500;

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the sheet day-time replace. Its own seed keeps this
 * family disjoint from the other advisory-lock domains (vacations 8101,
 * supervisor-vacations 8202, ingest-jobs 8301). A `hashtextextended` collision
 * between two scopes would only make them serialize against each other — never
 * let both write at once — so the worst case is contention, not corruption.
 */
const SHEET_SCOPE_LOCK_SEED = 8501;

/**
 * Serializes sheet replacements of ONE scope.
 *
 * WHY: libsql/SQLite serializes writes, so `DELETE + INSERT` in one batch is
 * indivisible; Postgres at READ COMMITTED is not. The DELETE keys on
 * (source='sheet', scope_id, art_date) and therefore locks NO row when that
 * partition is empty, so a competing INSERT for the same key is not blocked and
 * one of the two transactions fails with a duplicate-key error where libsql
 * would have produced a clean last-writer-wins. The granularity is the scope_id
 * alone: any two replacements that can collide on the PK necessarily share
 * scope_id, so this serializes exactly the pairs at risk — a key that included
 * the date set would take DIFFERENT keys for [d1,d2] and [d2,d3] and leave their
 * shared d2 unprotected. Valid only inside a transaction: COMMIT/ROLLBACK
 * releases it.
 */
async function lockSheetScope(tx: DrizzleTx, scopeId: string): Promise<void> {
  // scope_id is a single field, so there is nothing to concatenate and no
  // separator ambiguity; the family prefix keeps it out of every other key space.
  const key = `user-day-time-sheet:${scopeId}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${SHEET_SCOPE_LOCK_SEED}))`,
  );
}

/** Driver row -> snake_case contract row (same shape the libsql mapper emits). */
function fromDbRow(row: UserDayTimeRawRow): UserDayTimeDbRow {
  return normalizeRowTimestamps({
    art_date: row.artDate,
    source: row.source === "sheet" ? "sheet" : "supabase",
    scope_id: row.scopeId,
    user_key: row.userKey,
    union_seconds: Number(row.unionSeconds),
    intervals_json: row.intervalsJson,
    // 114/116: NULL means "not computed yet"; a NULL is preserved (never
    // coerced to 0), exactly like the libsql mapper, because the readers derive
    // the net from the raw intervals when it is missing.
    net_seconds: row.netSeconds === null ? null : Number(row.netSeconds),
    net_intervals_json: row.netIntervalsJson ?? null,
    effective_union_seconds:
      row.effectiveUnionSeconds === null ? null : Number(row.effectiveUnionSeconds),
    effective_intervals_json: row.effectiveIntervalsJson ?? null,
    net_effective_seconds:
      row.netEffectiveSeconds === null ? null : Number(row.netEffectiveSeconds),
    net_effective_intervals_json: row.netEffectiveIntervalsJson ?? null,
  }) as UserDayTimeDbRow;
}

/** Domain row -> insert values; the truncation rule is the libsql original's. */
function insertValues(row: UserDayTimeRow, computedAt: string) {
  return {
    artDate: row.artDate,
    source: row.source,
    scopeId: row.scopeId,
    userKey: row.userKey,
    unionSeconds: Math.max(0, Math.trunc(row.unionSeconds)),
    intervalsJson: row.intervalsJson,
    // The caller computes the net union (114); dropping it here would leave the
    // column NULL and force every analytics read to re-derive it.
    netSeconds: Math.max(0, Math.trunc(row.netSeconds)),
    netIntervalsJson: row.netIntervalsJson,
    computedAt,
  };
}

/**
 * Replaces (DELETE + INSERT, one transaction) the sheet unions of ONE task on
 * the given dates — the single stats writer calls this after rewriting its
 * stats, so the aggregate never drifts from the rows.
 */
export async function replaceSheetUserDayTimeDrizzle(
  scopeId: string,
  dates: readonly string[],
  rows: ReadonlyArray<UserDayTimeRow>,
): Promise<void> {
  if (dates.length === 0) return;
  const db = getDrizzleDb();
  const computedAt = new Date().toISOString();
  await db.transaction(async (tx) => {
    // First statement of the transaction: serialize this scope before the
    // DELETE, which cannot lock rows that do not exist yet.
    await lockSheetScope(tx, scopeId);
    await tx
      .delete(initiativeUserTimeDays)
      .where(
        and(
          eq(initiativeUserTimeDays.source, "sheet"),
          eq(initiativeUserTimeDays.scopeId, scopeId),
          inArray(initiativeUserTimeDays.artDate, [...dates]),
        ),
      );
    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      await tx
        .insert(initiativeUserTimeDays)
        .values(rows.slice(i, i + INSERT_CHUNK).map((row) => insertValues(row, computedAt)));
    }
  });
}

/** Unions of ONE initiative (platform or sheet) in the range. */
export async function listUserDayTimeByScopeDrizzle(
  desde: string,
  hasta: string,
  scopeId: string,
): Promise<UserDayTimeDbRow[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(initiativeUserTimeDays)
    .where(
      and(
        eq(initiativeUserTimeDays.scopeId, scopeId),
        gte(initiativeUserTimeDays.artDate, desde),
        lte(initiativeUserTimeDays.artDate, hasta),
      ),
    )
    .orderBy(asc(initiativeUserTimeDays.artDate), asc(initiativeUserTimeDays.userKey));
  return rows.map(fromDbRow);
}

/** Unions of ONE user (by their keys) in the range, for ONE source. */
export async function listUserDayTimeForUserDrizzle(
  desde: string,
  hasta: string,
  source: "sheet" | "supabase",
  userKeys: readonly string[],
): Promise<UserDayTimeDbRow[]> {
  const unique = [...new Set(userKeys.map((key) => key.trim()).filter((key) => key.length > 0))];
  if (unique.length === 0) return [];
  const rows = await getDrizzleDb()
    .select()
    .from(initiativeUserTimeDays)
    .where(
      and(
        eq(initiativeUserTimeDays.source, source),
        inArray(initiativeUserTimeDays.userKey, unique),
        gte(initiativeUserTimeDays.artDate, desde),
        lte(initiativeUserTimeDays.artDate, hasta),
      ),
    )
    .orderBy(asc(initiativeUserTimeDays.artDate), asc(initiativeUserTimeDays.scopeId));
  return rows.map(fromDbRow);
}

/** DISTINCT (source, initiative, user) triples with activity in the range. */
export async function listUserDayTimePairsInRangeDrizzle(
  desde: string,
  hasta: string,
): Promise<UserDayTimePairRow[]> {
  const rows = await getDrizzleDb()
    .selectDistinct({
      source: initiativeUserTimeDays.source,
      scopeId: initiativeUserTimeDays.scopeId,
      userKey: initiativeUserTimeDays.userKey,
    })
    .from(initiativeUserTimeDays)
    .where(and(gte(initiativeUserTimeDays.artDate, desde), lte(initiativeUserTimeDays.artDate, hasta)))
    .orderBy(
      asc(initiativeUserTimeDays.source),
      asc(initiativeUserTimeDays.scopeId),
      asc(initiativeUserTimeDays.userKey),
    );
  return rows.map((row) => ({
    source: row.source === "sheet" ? "sheet" : "supabase",
    scope_id: row.scopeId,
    user_key: row.userKey,
  }));
}

/**
 * Every user-day union of a closed range, including the 114/116 net and
 * effective columns. Mirrors `user-day-time.ts::listUserDayTimeInRange`: the
 * `computed_at` value falls back to "" so the caller never reads undefined.
 */
export async function listUserDayTimeInRangeDrizzle(
  desde: string,
  hasta: string,
): Promise<UserDayTimeRangeRow[]> {
  const rows = await getDrizzleDb()
    .select()
    .from(initiativeUserTimeDays)
    .where(and(gte(initiativeUserTimeDays.artDate, desde), lte(initiativeUserTimeDays.artDate, hasta)))
    .orderBy(
      asc(initiativeUserTimeDays.artDate),
      asc(initiativeUserTimeDays.source),
      asc(initiativeUserTimeDays.scopeId),
      asc(initiativeUserTimeDays.userKey),
    );
  return rows.map((row) => ({ ...fromDbRow(row), computed_at: String(row.computedAt ?? "") }));
}
