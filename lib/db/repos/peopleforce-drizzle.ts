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
import {
  people,
  peopleforceLeaveCancellations,
  peopleforceLeaves,
  peopleforceSyncMeta,
  peopleforceUnmatched,
} from "../drizzle-schema";
import type { OfficialOnDateRow, PeopleForceLeaveInput } from "./peopleforce";
import type { PeopleForceLeaveRow } from "../schema";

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
        // Desactivación manual (migration 107): mismo filtro que el repo
        // libsql. Sin esto la baja se guardaba y el calendario la mostraba
        // desactivada, pero daily-tasks/captchas/PM seguían viendo la licencia
        // (badge "Licencia" y bloqueo de asignación) en producción.
        notInArray(
          peopleforceLeaves.id,
          db
            .select({ pfId: peopleforceLeaveCancellations.pfId })
            .from(peopleforceLeaveCancellations),
        ),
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

/** Row shape of the libsql repo (snake_case), built from the Drizzle row. */
function toPeopleForceLeaveRow(row: LeaveRow): PeopleForceLeaveRow {
  return {
    id: row.id,
    person_id: row.personId,
    member_id: row.memberId,
    leave_type: row.leaveType,
    starts_on: row.startsOn,
    ends_on: row.endsOn,
    half_day: row.halfDay as PeopleForceLeaveRow["half_day"],
    official: row.official,
    employee_email: row.employeeEmail,
    employee_name: row.employeeName,
    comment: row.comment,
    approvals_json: row.approvalsJson,
    attachments_json: row.attachmentsJson,
    created_at: row.createdAt,
    updated_at: row.updatedAt,
  };
}

/** One mirrored leave by its PF id, or undefined (migration 107 consumer). */
export async function getPeopleForceLeaveByIdDrizzle(id: string): Promise<PeopleForceLeaveRow | undefined> {
  const db = getDrizzleDb();
  const rows = await db.select().from(peopleforceLeaves).where(eq(peopleforceLeaves.id, id));
  const row = rows[0];
  return row ? toPeopleForceLeaveRow(row) : undefined;
}

/** PF ids whose validation was manually deactivated (migration 107). */
export async function listCancelledPfLeaveIdsDrizzle(): Promise<string[]> {
  const db = getDrizzleDb();
  const rows = await db.select({ pfId: peopleforceLeaveCancellations.pfId }).from(peopleforceLeaveCancellations);
  return rows.map((row) => row.pfId);
}

/**
 * Deactivates a leave's validation, idempotently: the mirror row stays intact
 * (the sync must not re-enable it). Same ON CONFLICT DO UPDATE as libsql.
 */
export async function cancelPeopleForceLeaveDrizzle(input: {
  pfId: string;
  cancelledBy?: string | null;
  reason?: string | null;
}): Promise<void> {
  const db = getDrizzleDb();
  const values = {
    pfId: input.pfId,
    cancelledBy: input.cancelledBy ?? null,
    cancelledAt: new Date().toISOString(),
    reason: input.reason ?? null,
  };
  await db
    .insert(peopleforceLeaveCancellations)
    .values(values)
    .onConflictDoUpdate({
      target: peopleforceLeaveCancellations.pfId,
      set: {
        cancelledBy: values.cancelledBy,
        cancelledAt: values.cancelledAt,
        reason: values.reason,
      },
    });
}

/** Reactivates the validation: deleting the row is the whole operation. */
export async function reactivatePeopleForceLeaveDrizzle(pfId: string): Promise<void> {
  const db = getDrizzleDb();
  await db.delete(peopleforceLeaveCancellations).where(eq(peopleforceLeaveCancellations.pfId, pfId));
}
