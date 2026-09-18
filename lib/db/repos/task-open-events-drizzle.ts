/**
 * Task open events repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/task-open-events.ts: passive open
 * tracking, first-open derived as the earliest event per assignment. The
 * libsql functions stay the live path — nothing here is called by production
 * code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { asc, count, eq, min } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { taskAssignments, taskOpenEvents } from "../drizzle-schema";
import { normalizePostgresTimestamp } from "../postgres-raw";
import type { AssignmentTracking, OpenEvent, OpenEventInput } from "./task-open-events";

/** Append an open event. Called once per click — no deduplication. */
export async function recordOpenDrizzle(input: OpenEventInput): Promise<OpenEvent> {
  const db = getDrizzleDb();
  const id = randomUUID();
  await db.insert(taskOpenEvents).values({
    id,
    assignmentId: input.assignmentId,
    openedAt: input.openedAt,
    ip: input.ip,
    userAgent: input.userAgent,
  });
  return { id, ...input };
}

/** Earliest open timestamp for an assignment (null = never opened). */
export async function firstOpenDrizzle(assignmentId: string): Promise<string | null> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ openedAt: min(taskOpenEvents.openedAt) })
    .from(taskOpenEvents)
    .where(eq(taskOpenEvents.assignmentId, assignmentId));
  const openedAt = rows[0]?.openedAt ?? null;
  return openedAt ? normalizePostgresTimestamp(openedAt) : null;
}

/** Total opens for an assignment (a double click records two events). */
export async function openCountDrizzle(assignmentId: string): Promise<number> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ n: count() })
    .from(taskOpenEvents)
    .where(eq(taskOpenEvents.assignmentId, assignmentId));
  return Number(rows[0]?.n ?? 0);
}

/** First-open + open count for every assignment of a date (supervisor summary). */
export async function summaryForDateDrizzle(assignDate: string): Promise<AssignmentTracking[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      assignmentId: taskAssignments.id,
      firstOpenedAt: min(taskOpenEvents.openedAt),
      opens: count(taskOpenEvents.id),
    })
    .from(taskAssignments)
    .leftJoin(taskOpenEvents, eq(taskOpenEvents.assignmentId, taskAssignments.id))
    .where(eq(taskAssignments.assignDate, assignDate))
    .groupBy(taskAssignments.id)
    .orderBy(asc(taskAssignments.id));
  return rows.map((row) => ({
    assignmentId: row.assignmentId,
    firstOpenedAt: row.firstOpenedAt ? normalizePostgresTimestamp(row.firstOpenedAt) : null,
    opens: Number(row.opens),
  }));
}
