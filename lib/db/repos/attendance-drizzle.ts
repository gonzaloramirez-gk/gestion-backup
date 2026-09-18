/**
 * Attendance repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/attendance.ts: daily presence marks per
 * tenant, first mark of the day wins. The libsql functions stay the live
 * path — nothing here is called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, desc, eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { attendance } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import type { Attendance } from "@/lib/domain";

function toAttendance(row: typeof attendance.$inferSelect): Attendance {
  return normalizeRowTimestamps({
    id: row.id,
    memberId: row.memberId,
    date: row.date,
    markedAt: row.markedAt ?? null,
    createdAt: row.createdAt,
  });
}

export async function listAttendanceByMemberDrizzle(
  userId: string,
  memberId: string,
): Promise<Attendance[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(attendance)
    .where(and(eq(attendance.userId, userId), eq(attendance.memberId, memberId)))
    .orderBy(desc(attendance.date), desc(attendance.createdAt));
  return rows.map(toAttendance);
}

export async function listAttendanceByDateDrizzle(userId: string, date: string): Promise<Attendance[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(attendance)
    .where(and(eq(attendance.userId, userId), eq(attendance.date, date)))
    .orderBy(asc(attendance.createdAt));
  return rows.map(toAttendance);
}

export async function markAttendanceDrizzle(
  userId: string,
  memberId: string,
  date: string,
  markedAt: string,
): Promise<Attendance> {
  const db = getDrizzleDb();
  const existing = await db
    .select()
    .from(attendance)
    .where(
      and(eq(attendance.userId, userId), eq(attendance.memberId, memberId), eq(attendance.date, date)),
    );
  // A mark already exists: keep the FIRST one (entry time). Manual edits go
  // through delete + recreate, never through this update.
  if (existing[0]) {
    const row = existing[0];
    return { ...toAttendance(row), markedAt: row.markedAt ?? markedAt };
  }
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await db.insert(attendance).values({ id, userId, memberId, date, markedAt, createdAt });
  const rows = await db
    .select()
    .from(attendance)
    .where(and(eq(attendance.userId, userId), eq(attendance.id, id)));
  if (!rows[0]) throw new Error(`Attendance ${id} could not be read after insert.`);
  return toAttendance(rows[0]);
}

export async function unmarkAttendanceDrizzle(
  userId: string,
  memberId: string,
  date: string,
): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db
    .select({ id: attendance.id })
    .from(attendance)
    .where(
      and(eq(attendance.userId, userId), eq(attendance.memberId, memberId), eq(attendance.date, date)),
    );
  if (existing.length === 0) return false;
  await db
    .delete(attendance)
    .where(
      and(eq(attendance.userId, userId), eq(attendance.memberId, memberId), eq(attendance.date, date)),
    );
  return true;
}
