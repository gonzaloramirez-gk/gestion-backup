/**
 * Cola de fechas sucias por tarea (migration 092) — Drizzle (Supabase
 * Postgres) parallel of lib/db/repos/task-recompute-queue.ts.
 *
 * The push of the sheet mirror inserts fast and only ENQUEUES the touched dates;
 * a worker drain groups by task and runs ONE recompute per task with the union
 * of pending dates. The composite PK (task_id, date) makes the enqueue
 * idempotent, and `requested_at` refreshes on every enqueue so the pending-age
 * health signal reflects the latest request. The libsql functions stay the live
 * path (see lib/db/driver.ts).
 */
import { and, asc, count, eq, inArray, min } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { taskRecomputeQueue } from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";

/** Chunks of batch (same size as the rest of the repos). */
const CHUNK = 500;

/**
 * Normalizes the input: trims, drops empties and dedupes. The push can send
 * hundreds of rows of the same date, and an upsert over repeated keys in one
 * batch is wasted work — one row per (task, date) is enough.
 */
function cleanDates(dates: readonly string[]): string[] {
  return [...new Set(dates.map((date) => date.trim()).filter((date) => date.length > 0))];
}

/**
 * Enqueues a task's dates for the next drain. Idempotent by (task_id, date).
 * Never throws: it is the queue, not the authority — if the insert fails the
 * push already wrote the rows and the next CSV sync covers them anyway.
 */
export async function enqueueRecomputeDatesDrizzle(
  taskId: string,
  dates: readonly string[],
): Promise<void> {
  if (!taskId.trim()) return;
  const clean = cleanDates(dates);
  if (clean.length === 0) return;
  const now = new Date().toISOString();
  const db = getDrizzleDb();
  for (let i = 0; i < clean.length; i += CHUNK) {
    const slice = clean.slice(i, i + CHUNK);
    await db
      .insert(taskRecomputeQueue)
      .values(slice.map((date) => ({ taskId, date, requestedAt: now })))
      .onConflictDoUpdate({
        target: [taskRecomputeQueue.taskId, taskRecomputeQueue.date],
        set: { requestedAt: now },
      });
  }
}

/**
 * Tasks with at least one pending date. The drain runs one per task: each
 * recompute is a wide multi-write operation and is not parallelizable within a
 * task (see drainRecomputeQueue).
 */
export async function listRecomputeTaskIdsDrizzle(): Promise<string[]> {
  const rows = await getDrizzleDb()
    .selectDistinct({ taskId: taskRecomputeQueue.taskId })
    .from(taskRecomputeQueue)
    .orderBy(asc(taskRecomputeQueue.taskId))
    .catch(() => [] as Array<{ taskId: string }>);
  return rows.map((row) => row.taskId);
}

/** Pending dates of ONE task, ascending (same order the CSV uses). */
export async function listRecomputeDatesDrizzle(taskId: string): Promise<string[]> {
  const rows = await getDrizzleDb()
    .select({ date: taskRecomputeQueue.date })
    .from(taskRecomputeQueue)
    .where(eq(taskRecomputeQueue.taskId, taskId))
    .orderBy(asc(taskRecomputeQueue.date))
    .catch(() => [] as Array<{ date: string }>);
  return rows.map((row) => row.date);
}

/**
 * Deletes ONLY the dates the drain finished recomputing. Complementary to the
 * idempotent enqueue: a date re-enqueued while its recompute ran (concurrent
 * push) is not touched by the DELETE and waits for the next tick instead of
 * being lost.
 */
export async function clearRecomputeDatesDrizzle(
  taskId: string,
  dates: readonly string[],
): Promise<void> {
  const clean = cleanDates(dates);
  if (clean.length === 0) return;
  await getDrizzleDb()
    .delete(taskRecomputeQueue)
    .where(and(eq(taskRecomputeQueue.taskId, taskId), inArray(taskRecomputeQueue.date, clean)));
}

/**
 * Queue size (global, or one task). For /health and tests.
 * `listRecomputeTaskIds()` gives the exact picture; this is the cheap gauge.
 */
export async function countRecomputeDatesDrizzle(taskId?: string): Promise<number> {
  const db = getDrizzleDb();
  const rows = taskId
    ? await db
        .select({ n: count() })
        .from(taskRecomputeQueue)
        .where(eq(taskRecomputeQueue.taskId, taskId))
    : await db.select({ n: count() }).from(taskRecomputeQueue);
  return Number(rows[0]?.n ?? 0);
}

/**
 * Pending dates per task in ONE query. The intake /health paints each mirror's
 * `dirtyDates` without a COUNT per mirror.
 */
export async function listRecomputeCountsByTaskDrizzle(): Promise<Map<string, number>> {
  const rows = await getDrizzleDb()
    .select({ taskId: taskRecomputeQueue.taskId, n: count() })
    .from(taskRecomputeQueue)
    .groupBy(taskRecomputeQueue.taskId)
    .catch(() => [] as Array<{ taskId: string; n: number }>);
  return new Map(rows.map((row) => [row.taskId, Number(row.n)]));
}

/**
 * Age in seconds of the OLDEST pending row in the queue (or one task). `null`
 * means the queue is empty.
 */
export async function oldestRecomputeAgeSecondsDrizzle(
  taskId?: string,
): Promise<number | null> {
  const db = getDrizzleDb();
  const rows = taskId
    ? await db
        .select({ requestedAt: min(taskRecomputeQueue.requestedAt) })
        .from(taskRecomputeQueue)
        .where(eq(taskRecomputeQueue.taskId, taskId))
    : await db.select({ requestedAt: min(taskRecomputeQueue.requestedAt) }).from(taskRecomputeQueue);
  const oldest = rows[0]?.requestedAt;
  if (!oldest) return null;
  const normalized = normalizeRowTimestamps({ requestedAt: oldest }).requestedAt;
  const ageMs = Date.now() - new Date(normalized).getTime();
  return Number.isFinite(ageMs) && ageMs >= 0 ? Math.round(ageMs / 1000) : 0;
}
