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
 *   `db.transaction()`: the delete and every chunk of inserts commit together or
 *   not at all. No advisory lock is needed — the delete keys on
 *   (source='sheet', scope_id, art_date), so two concurrent replacements of the
 *   SAME task serialize on those rows into one of two consistent outcomes, and
 *   different tasks touch disjoint rows.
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
import { and, asc, eq, gte, inArray, lte } from "drizzle-orm";

import type { UserDayTimeRow } from "@/lib/domain/user-day-time";

import { getDrizzleDb } from "../drizzle";
import { initiativeUserTimeDays } from "../drizzle-schema";
import type { UserDayTimeDbRow, UserDayTimePairRow } from "./user-day-time";
import { normalizeRowTimestamps } from "./normalize-row";

export type { UserDayTimeDbRow, UserDayTimePairRow } from "./user-day-time";

type UserDayTimeRawRow = typeof initiativeUserTimeDays.$inferSelect;

/** Write chunk size — matches the other Drizzle repos; efficiency only. */
const INSERT_CHUNK = 500;

/** Driver row -> snake_case contract row (same shape the libsql mapper emits). */
function fromDbRow(row: UserDayTimeRawRow): UserDayTimeDbRow {
  return normalizeRowTimestamps({
    art_date: row.artDate,
    source: row.source === "sheet" ? "sheet" : "supabase",
    scope_id: row.scopeId,
    user_key: row.userKey,
    union_seconds: Number(row.unionSeconds),
    intervals_json: row.intervalsJson,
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
