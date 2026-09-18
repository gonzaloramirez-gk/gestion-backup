/**
 * Time-off repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/timeoff.ts: per-tenant absences. The
 * libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, desc, eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { timeOff } from "../drizzle-schema";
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

export async function insertTimeOffDrizzle(userId: string, input: NewTimeOff): Promise<TimeOff> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await db.insert(timeOff).values({
    id,
    userId,
    memberId: input.memberId,
    startDate: input.startDate,
    endDate: input.endDate,
    type: input.type,
    status: "pending",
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
