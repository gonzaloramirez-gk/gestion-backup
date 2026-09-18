/**
 * PeopleForce repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/peopleforce.ts: official-leave mirror,
 * sync meta, unmatched rows and the [-7d, +60d] window cleanup. The libsql
 * functions stay the live path — nothing here is called by production code
 * yet (see lib/db/driver.ts).
 */
import { and, asc, eq, inArray, lte, gte, notInArray, or, lt, gt } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { people, peopleforceLeaves, peopleforceSyncMeta, peopleforceUnmatched } from "../drizzle-schema";
import type { OfficialOnDateRow, PeopleForceLeaveInput } from "./peopleforce";

type LeaveRow = typeof peopleforceLeaves.$inferSelect;
type UnmatchedRow = typeof peopleforceUnmatched.$inferSelect;

/** Upsert batch by PF id — idempotent (ON CONFLICT DO UPDATE). */
export async function upsertPeopleForceLeavesDrizzle(rows: PeopleForceLeaveInput[]): Promise<void> {
  if (rows.length === 0) return;
  const db = getDrizzleDb();
  for (let i = 0; i < rows.length; i += 500) {
    for (const row of rows.slice(i, i + 500)) {
      await db
        .insert(peopleforceLeaves)
        .values({
          id: row.id,
          personId: row.personId,
          memberId: row.memberId,
          leaveType: row.leaveType,
          startsOn: row.startsOn,
          endsOn: row.endsOn,
          halfDay: row.halfDay,
          official: 1,
          employeeEmail: row.employeeEmail,
          employeeName: row.employeeName,
          comment: row.comment,
          approvalsJson: JSON.stringify(row.approvals),
          attachmentsJson: JSON.stringify(row.attachments),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        })
        .onConflictDoUpdate({
          target: peopleforceLeaves.id,
          set: {
            personId: row.personId,
            memberId: row.memberId,
            leaveType: row.leaveType,
            startsOn: row.startsOn,
            endsOn: row.endsOn,
            halfDay: row.halfDay,
            official: 1,
            employeeEmail: row.employeeEmail,
            employeeName: row.employeeName,
            comment: row.comment,
            approvalsJson: JSON.stringify(row.approvals),
            attachmentsJson: JSON.stringify(row.attachments),
            updatedAt: row.updatedAt,
          },
        });
    }
  }
}

/** Leaves overlapping [from, to] inclusive (every person). */
export async function getPeopleForceLeavesByRangeDrizzle(
  from: string,
  to: string,
): Promise<LeaveRow[]> {
  const db = getDrizzleDb();
  return db
    .select()
    .from(peopleforceLeaves)
    .where(and(lte(peopleforceLeaves.startsOn, to), gte(peopleforceLeaves.endsOn, from)))
    .orderBy(asc(peopleforceLeaves.startsOn));
}

/** Sync meta value (e.g. last_sync ART), or undefined. */
export async function getPeopleForceMetaDrizzle(key: string): Promise<string | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ value: peopleforceSyncMeta.value })
    .from(peopleforceSyncMeta)
    .where(eq(peopleforceSyncMeta.key, key));
  return rows[0]?.value;
}

export async function setPeopleForceMetaDrizzle(key: string, value: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(peopleforceSyncMeta)
    .values({ key, value })
    .onConflictDoUpdate({ target: peopleforceSyncMeta.key, set: { value } });
}

/** Unmatched rows (PF employees with no person/member) — PM-only report. */
export async function listPeopleForceUnmatchedDrizzle(): Promise<UnmatchedRow[]> {
  const db = getDrizzleDb();
  return db.select().from(peopleforceUnmatched).orderBy(asc(peopleforceUnmatched.createdAt));
}

/** Upsert of one unmatched row (idempotent by PF id). */
export async function upsertPeopleForceUnmatchedDrizzle(input: {
  id: string
  employeeName: string
  email: string
  leaveType: string
  startsOn: string
  endsOn: string
  createdAt: string
}): Promise<void> {
  const db = getDrizzleDb();
  await db
    .insert(peopleforceUnmatched)
    .values({
      id: input.id,
      employeeName: input.employeeName,
      email: input.email,
      leaveType: input.leaveType,
      startsOn: input.startsOn,
      endsOn: input.endsOn,
      createdAt: input.createdAt,
    })
    .onConflictDoUpdate({
      target: peopleforceUnmatched.id,
      set: {
        employeeName: input.employeeName,
        email: input.email,
        leaveType: input.leaveType,
        startsOn: input.startsOn,
        endsOn: input.endsOn,
      },
    });
}

/** Deletes rows fully OUTSIDE [from, to]; returns how many. */
export async function deletePeopleForceLeavesOutsideWindowDrizzle(
  from: string,
  to: string,
): Promise<number> {
  const db = getDrizzleDb();
  const doomed = await db
    .select({ id: peopleforceLeaves.id })
    .from(peopleforceLeaves)
    .where(or(lt(peopleforceLeaves.endsOn, from), gt(peopleforceLeaves.startsOn, to)));
  if (doomed.length === 0) return 0;
  await db
    .delete(peopleforceLeaves)
    .where(or(lt(peopleforceLeaves.endsOn, from), gt(peopleforceLeaves.startsOn, to)));
  return doomed.length;
}

/**
 * Deletes rows INSIDE the window whose id is NOT in keepIds — a leave that
 * stops being official disappears from the mirror on the next sync.
 */
export async function deletePeopleForceLeavesExceptNotInDrizzle(
  keepIds: string[],
  from: string,
  to: string,
): Promise<number> {
  const db = getDrizzleDb();
  const inWindow = and(lte(peopleforceLeaves.startsOn, to), gte(peopleforceLeaves.endsOn, from));
  if (keepIds.length === 0) {
    const doomed = await db.select({ id: peopleforceLeaves.id }).from(peopleforceLeaves).where(inWindow);
    if (doomed.length === 0) return 0;
    await db.delete(peopleforceLeaves).where(inWindow);
    return doomed.length;
  }
  const doomed = await db
    .select({ id: peopleforceLeaves.id })
    .from(peopleforceLeaves)
    .where(and(inWindow, notInArray(peopleforceLeaves.id, keepIds)));
  if (doomed.length === 0) return 0;
  await db
    .delete(peopleforceLeaves)
    .where(and(inWindow, notInArray(peopleforceLeaves.id, keepIds)));
  return doomed.length;
}

/** Deletes the unmatched row of a leave that NOW matched. */
export async function deletePeopleForceUnmatchedDrizzle(id: string): Promise<number> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: peopleforceUnmatched.id })
    .from(peopleforceUnmatched)
    .where(eq(peopleforceUnmatched.id, id));
  if (existing.length === 0) return 0;
  await db.delete(peopleforceUnmatched).where(eq(peopleforceUnmatched.id, id));
  return existing.length;
}

/** Official leaves of given people covering `date` (inclusive). */
export async function listOfficialOnDateDrizzle(
  personIds: string[],
  date: string,
): Promise<OfficialOnDateRow[]> {
  if (personIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select({
      personId: peopleforceLeaves.personId,
      name: people.displayName,
      leaveType: peopleforceLeaves.leaveType,
      halfDay: peopleforceLeaves.halfDay,
    })
    .from(peopleforceLeaves)
    .leftJoin(people, eq(people.id, peopleforceLeaves.personId))
    .where(
      and(
        eq(peopleforceLeaves.official, 1),
        inArray(peopleforceLeaves.personId, personIds),
        lte(peopleforceLeaves.startsOn, date),
        gte(peopleforceLeaves.endsOn, date),
      ),
    )
    .orderBy(asc(peopleforceLeaves.startsOn));
  return rows.map((row) => ({
    personId: row.personId,
    name: row.name ?? row.personId,
    leaveType: row.leaveType,
    halfDay: row.halfDay as OfficialOnDateRow["halfDay"],
  }));
}
