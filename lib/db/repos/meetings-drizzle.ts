/**
 * Meetings repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/meetings.ts: read-only Google Calendar
 * mirror. `replaceMeetingsForDay` runs in a write transaction on libsql
 * (read + DELETE + INSERTs, rollback on error), so the same sequence runs
 * inside `db.transaction()` here. Postgres statement atomicity is not enough:
 * a mid-sequence failure would leave the previous meetings deleted and only
 * part of the replacement persisted, and a concurrent reader would see the day
 * as meeting-free and compute gaps wrong. It ALSO takes a transaction-scoped
 * advisory lock on (person, day) — see MEETINGS_SCOPE_LOCK_SEED — as its first
 * statement: libsql's single writer made concurrent replacements of the same day
 * last-writer-wins, but Postgres locks no row when that partition is empty, so a
 * duplicate google_event_id can collide on unique(person_id, google_event_id).
 * The read stays INSIDE the
 * transaction, exactly as on libsql, so the new-event set is the one the
 * replacement actually consumed. The libsql functions stay
 * the live path — nothing here is called by production code yet
 * (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, count, eq, gte, inArray, isNotNull, lte, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { people, personMeetings } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { Meeting, MeetingInput } from "./meetings";

/** The Drizzle transaction handle, inferred from the shared client. */
type DrizzleTx = Parameters<Parameters<ReturnType<typeof getDrizzleDb>["transaction"]>[0]>[0];

/**
 * Lock-key namespace for the per-(person, day) meeting replace. Its own seed
 * keeps this family disjoint from the other advisory-lock domains (vacations
 * 8101, supervisor-vacations 8202, ingest-jobs 8301, employee-warnings 8401,
 * sheet-day-time 8501, gap-excess-buckets 8601, initiative-metrics 8701,
 * task-assignments 8801).
 */
const MEETINGS_SCOPE_LOCK_SEED = 8901;

/**
 * Serializes the meeting replacement of ONE (person, day).
 *
 * WHY: libsql/SQLite serializes writers, so the read + DELETE + INSERT batch is
 * indivisible; Postgres at READ COMMITTED is not. With the (person, day)
 * partition EMPTY the DELETE locks no row, so two concurrent replacements can
 * both INSERT the same google_event_id and one fails on
 * unique(person_id, google_event_id) — where libsql gave last-writer-wins. The
 * granularity is (person, day): the DELETE keys on both, and other people/days
 * touch disjoint rows. Transaction-scoped: COMMIT/ROLLBACK releases it.
 */
async function lockMeetingsDay(tx: DrizzleTx, personId: string, dateArt: string): Promise<void> {
  // JSON.stringify keeps the two variable-length fields unambiguous: no person
  // id or date can concatenate into another pair's string.
  const key = `meetings:${JSON.stringify([personId, dateArt])}`;
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${MEETINGS_SCOPE_LOCK_SEED}))`,
  );
}

function toMeeting(row: typeof personMeetings.$inferSelect): Meeting {
  return normalizeRowTimestamps({
    id: row.id,
    personId: row.personId,
    googleEventId: row.googleEventId,
    title: row.title,
    start: row.start,
    end: row.end,
    dateArt: row.dateArt,
    status: row.status,
  });
}

/**
 * Replaces one person's meetings on one ART date with Google's list.
 * Returns the google_event_ids that were NOT there before (new meetings).
 */
export async function replaceMeetingsForDayDrizzle(
  personId: string,
  dateArt: string,
  meetings: MeetingInput[],
): Promise<{ newEventIds: string[] }> {
  const db = getDrizzleDb();
  // One transaction for read + DELETE + INSERTs: the same atomic unit as
  // libsql's `client.transaction("write")`, so a failure mid-replacement rolls
  // back to the previous meetings and no reader ever sees an empty day.
  return db.transaction(async (tx) => {
    // First statement of the transaction: serialize this (person, day) before the
    // read/DELETE, which cannot lock rows that do not exist yet.
    await lockMeetingsDay(tx, personId, dateArt);
    const prev = await tx
      .select({ googleEventId: personMeetings.googleEventId })
      .from(personMeetings)
      .where(and(eq(personMeetings.personId, personId), eq(personMeetings.dateArt, dateArt)));
    const prevIds = new Set(prev.map((r) => r.googleEventId));

    await tx
      .delete(personMeetings)
      .where(and(eq(personMeetings.personId, personId), eq(personMeetings.dateArt, dateArt)));

    const now = new Date().toISOString();
    const newEventIds: string[] = [];
    for (const m of meetings) {
      if (!prevIds.has(m.googleEventId)) newEventIds.push(m.googleEventId);
      await tx.insert(personMeetings).values({
        id: randomUUID(),
        personId,
        googleEventId: m.googleEventId,
        title: m.title,
        start: m.start,
        end: m.end,
        dateArt,
        status: m.status,
        createdAt: now,
        updatedAt: now,
      });
    }
    return { newEventIds };
  });
}

/** One person's meetings on one ART date (for gap exclusion). */
export async function listMeetingsByPersonAndDayDrizzle(
  personId: string,
  dateArt: string,
): Promise<Meeting[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(personMeetings)
    .where(and(eq(personMeetings.personId, personId), eq(personMeetings.dateArt, dateArt)))
    .orderBy(asc(personMeetings.start));
  return rows.map(toMeeting);
}

/** Meetings of several people on several dates (batch, for the sync). */
export async function listMeetingsByPersonsAndDatesDrizzle(
  personIds: string[],
  dateArts: string[],
): Promise<Meeting[]> {
  if (personIds.length === 0 || dateArts.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(personMeetings)
    .where(and(inArray(personMeetings.personId, personIds), inArray(personMeetings.dateArt, dateArts)))
    .orderBy(asc(personMeetings.personId), asc(personMeetings.start));
  return rows.map(toMeeting);
}

/** Meetings overlapping [from, to] (active or upcoming). */
export async function listMeetingsInWindowDrizzle(from: string, to: string): Promise<Meeting[]> {
  const db = getDrizzleDb();
  const rows = await db.select().from(personMeetings).orderBy(asc(personMeetings.start));
  // Postgres echoes timestamptz as "YYYY-MM-DD HH:MI:SS+00" (space, not T),
  // so the overlap predicate compares epoch ms — never raw strings — while
  // keeping the same (start < to AND end > from) semantics.
  const fromMs = new Date(from).getTime();
  const toMs = new Date(to).getTime();
  return rows
    .filter((row) => new Date(row.start).getTime() < toMs && new Date(row.end).getTime() > fromMs)
    .map(toMeeting);
}

/** Meetings of several people inside an ART date range (admin calendar). */
export async function listMeetingsByPersonsInRangeDrizzle(
  personIds: string[],
  fromDate: string,
  toDate: string,
): Promise<Meeting[]> {
  if (personIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(personMeetings)
    .where(
      and(
        inArray(personMeetings.personId, personIds),
        gte(personMeetings.dateArt, fromDate),
        lte(personMeetings.dateArt, toDate),
      ),
    )
    .orderBy(asc(personMeetings.personId), asc(personMeetings.start));
  return rows.map(toMeeting);
}

/** People with a linked calendar (hourly worker refresh). */
export async function listPersonsWithCalendarDrizzle(): Promise<Array<{ id: string }>> {
  const db = getDrizzleDb();
  return db
    .select({ id: people.id })
    .from(people)
    .where(isNotNull(people.googleRefreshToken));
}

/** Does the person have a linked calendar? */
export async function personHasCalendarDrizzle(personId: string): Promise<boolean> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ n: count() })
    .from(people)
    .where(and(eq(people.id, personId), isNotNull(people.googleRefreshToken)));
  return Number(rows[0]?.n ?? 0) > 0;
}
