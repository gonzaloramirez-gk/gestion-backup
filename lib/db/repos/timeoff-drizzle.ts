/**
 * Time-off repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/timeoff.ts: per-tenant absences. The
 * libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gte, inArray, lte, ne, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { members, timeOff } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { TimeOff, TimeOffStatus, TimeOffType } from "@/lib/domain";
import type { NewTimeOff } from "./timeoff";

function toTimeOff(row: typeof timeOff.$inferSelect): TimeOff {
  return normalizeRowTimestamps({
    id: row.id,
    memberId: row.memberId,
    startDate: row.startDate,
    endDate: row.endDate,
    type: row.type as TimeOffType,
    status: row.status as TimeOffStatus,
    note: row.note ?? undefined,
    createdAt: row.createdAt,
  });
}

export async function listTimeOffByMemberDrizzle(userId: string, memberId: string): Promise<TimeOff[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(timeOff)
    .where(and(eq(timeOff.userId, userId), eq(timeOff.memberId, memberId)))
    .orderBy(desc(timeOff.startDate));
  return rows.map(toTimeOff);
}

/** Espejo Drizzle de `listTimeOffCovering`: ausencias manuales que cubren `date`. */
export async function listTimeOffCoveringDrizzle(date: string): Promise<TimeOff[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(timeOff)
    .where(
      and(
        lte(timeOff.startDate, date),
        gte(timeOff.endDate, date),
        ne(timeOff.status, "rejected"),
        ne(timeOff.type, "sanction"),
      ),
    )
    .orderBy(asc(timeOff.startDate));
  return rows.map(toTimeOff);
}

export async function insertTimeOffDrizzle(userId: string, input: NewTimeOff): Promise<TimeOff> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  // Sanctions are imposed, not requested — always approved at write. Mirrors
  // timeoff.ts `insertTimeOff`: without this the Postgres path stored a sanction
  // as `pending`, and the sanction gates below key on the ROW covering the day,
  // so a pending sanction and an approved one authorize identically but render
  // differently in the calendar (and an approve-only UI would never settle it).
  const status: TimeOffStatus = input.type === "sanction" ? "approved" : (input.status ?? "pending");
  await db.insert(timeOff).values({
    id,
    userId,
    memberId: input.memberId,
    startDate: input.startDate,
    endDate: input.endDate,
    type: input.type,
    status,
    note: input.note ?? null,
    createdAt,
  });
  const rows = await db
    .select()
    .from(timeOff)
    .where(and(eq(timeOff.userId, userId), eq(timeOff.id, id)));
  if (!rows[0]) throw new Error(`Time-off ${id} could not be read after insert.`);
  return toTimeOff(rows[0]);
}

export async function updateTimeOffStatusDrizzle(
  userId: string,
  id: string,
  status: TimeOffStatus,
): Promise<TimeOff | undefined> {
  const db = getDrizzleDb();
  await db
    .update(timeOff)
    .set({ status })
    .where(and(eq(timeOff.userId, userId), eq(timeOff.id, id)));
  const rows = await db
    .select()
    .from(timeOff)
    .where(and(eq(timeOff.userId, userId), eq(timeOff.id, id)));
  return rows[0] ? toTimeOff(rows[0]) : undefined;
}

export async function deleteTimeOffDrizzle(userId: string, id: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: timeOff.id })
    .from(timeOff)
    .where(and(eq(timeOff.userId, userId), eq(timeOff.id, id)));
  if (existing.length === 0) return false;
  await db.delete(timeOff).where(and(eq(timeOff.userId, userId), eq(timeOff.id, id)));
  return true;
}

/**
 * AUTHORIZATION INPUT — the highest-risk read in the migration.
 *
 * Sanctions covering `date` (inclusive) for the given GLOBAL person ids.
 * Single batched read joining `members.person_id`: a sanction stored on ANY
 * member row of the same person blocks that person identity in every celula
 * (multi-celula fan-out). Overlapping sanction rows union naturally — any
 * covering row counts. Mirrors timeoff.ts `listSanctionsCovering`.
 *
 * GETTING THIS WRONG FAILS OPEN: an empty result means "nobody is sanctioned",
 * which silently authorizes marking daily tasks and assigning guardias for a
 * sanctioned person. That is why the JOIN to `members` (not the member id) and
 * the `start_date <= date AND end_date >= date` inclusive range are reproduced
 * exactly, rather than a "close enough" equivalent.
 *
 * Pure read, no arbitration needed: it authorizes nothing itself, it only
 * reports what a writer already committed.
 */
export async function listSanctionsCoveringDrizzle(
  personIds: string[],
  date: string,
): Promise<TimeOff[]> {
  if (personIds.length === 0) return [];
  const db = getDrizzleDb();
  const rows = await db
    .select({ sanction: timeOff })
    .from(timeOff)
    .innerJoin(members, eq(members.id, timeOff.memberId))
    .where(
      and(
        inArray(members.personId, personIds),
        eq(timeOff.type, "sanction"),
        // Inclusive on both ends: a one-day sanction ([d, d]) must cover d.
        sql`${timeOff.startDate} <= ${date}`,
        sql`${timeOff.endDate} >= ${date}`,
      ),
    )
    .orderBy(asc(timeOff.startDate));
  return rows.map((row) => toTimeOff(row.sanction));
}

/**
 * AUTHORIZATION INPUT — every sanction starting on or before `date`
 * (cross-tenant, no user scope). The caller filters the extended guardias
 * window (`isSanctionedForGuardias`) in JS — one range query per weekend
 * render. Mirrors timeoff.ts `listSanctionsUpTo`.
 */
export async function listSanctionsUpToDrizzle(date: string): Promise<TimeOff[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(timeOff)
    .where(and(eq(timeOff.type, "sanction"), sql`${timeOff.startDate} <= ${date}`))
    .orderBy(asc(timeOff.startDate));
  return rows.map(toTimeOff);
}
