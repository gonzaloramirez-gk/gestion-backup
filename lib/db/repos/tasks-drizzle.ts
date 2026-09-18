/**
 * Tasks repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/tasks.ts: informational tasks,
 * tenant-independent (created_by is audit only). Dynamic UPDATE builders
 * stay in JS (same entries array), only the execution goes through Drizzle.
 * Postgres has no rowid: getDataVersionDrizzle uses MAX(seq) — the monotonic
 * identity column on initiative_deliveries (O(1) with its index) — instead of
 * MAX(rowid); COUNT(*) would be O(n) and blind to a delete+insert that keeps
 * cardinality equal. The libsql functions stay the live path — nothing here is
 * called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, isNotNull, isNull, max } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import {
  initiativeDeliveries,
  taskDailyStats,
  taskDayFirstRows,
  taskGoals,
  taskSheetMembers,
  taskSheetRows,
  tasks,
  users,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import { normalizePostgresTimestamp } from "../postgres-raw";
import type { Task } from "@/lib/domain";
import type { NewTask, UpdateTask } from "./tasks";

type TaskWithCreator = typeof tasks.$inferSelect & { createdByUsername: string | null };

function toTask(row: TaskWithCreator): Task {
  return normalizeRowTimestamps({
    id: row.id,
    createdBy: row.createdBy,
    createdByUsername: row.createdByUsername ?? undefined,
    title: row.title,
    description: row.description ?? undefined,
    sheetUrl: row.sheetUrl,
    lastSyncedAt: row.lastSyncedAt,
    lastSyncError: row.lastSyncError,
    gapThresholdSeconds: row.gapThresholdSeconds,
    completedAt: row.completedAt ?? undefined,
    archivedAt: row.archivedAt,
    sheetColumnMap: row.sheetColumnMap,
    sheetCsvHash: row.sheetCsvHash ?? null,
    createdAt: row.createdAt,
  });
}

/** Cross-tenant: every task, oldest first (creator username joined). */
export async function listTasksDrizzle(): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ task: tasks, createdByUsername: users.username })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  return rows.map((row) => toTask({ ...row.task, createdByUsername: row.createdByUsername }));
}

/** Cross-tenant: every ACTIVE task with a linked sheet (cron sync path). */
export async function listAllTasksWithSheetUrlDrizzle(): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ task: tasks, createdByUsername: users.username })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .where(and(isNotNull(tasks.sheetUrl), isNull(tasks.archivedAt)))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  return rows.map((row) => toTask({ ...row.task, createdByUsername: row.createdByUsername }));
}

/** Cross-tenant: archived initiatives with a sheet (the UI "Archived" section). */
export async function listArchivedTasksWithSheetUrlDrizzle(): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ task: tasks, createdByUsername: users.username })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .where(and(isNotNull(tasks.sheetUrl), isNotNull(tasks.archivedAt)))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  return rows.map((row) => toTask({ ...row.task, createdByUsername: row.createdByUsername }));
}

export async function listCompletedTasksInRangeDrizzle(
  startDate: string,
  endDate: string,
): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select()
    .from(tasks)
    .where(and(eq(tasks.status, "done"), isNotNull(tasks.completedAt)))
    .orderBy(asc(tasks.completedAt), asc(tasks.id));
  // Range over the ISO date prefix (completed_at is an ISO timestamp string).
  return rows
    .filter((row) => row.completedAt !== null && row.completedAt >= startDate && row.completedAt <= endDate)
    .map((row) => toTask({ ...row, createdByUsername: null }));
}

export async function getTaskByIdDrizzle(id: string): Promise<Task | undefined> {
  const db = getDrizzleDb();
  const rows = await db
    .select({ task: tasks, createdByUsername: users.username })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .where(eq(tasks.id, id));
  const row = rows[0];
  return row ? toTask({ ...row.task, createdByUsername: row.createdByUsername }) : undefined;
}

export async function insertTaskDrizzle(createdBy: string, input: NewTask): Promise<Task> {
  const db = getDrizzleDb();
  const id = randomUUID();
  const createdAt = new Date().toISOString();
  await db.insert(tasks).values({
    id,
    createdBy,
    title: input.title,
    description: input.description ?? null,
    sheetUrl: input.sheetUrl ?? null,
    gapThresholdSeconds: input.gapThresholdSeconds ?? 120,
    sheetColumnMap: input.sheetColumnMap ?? null,
    createdAt,
  });
  const task = await getTaskByIdDrizzle(id);
  if (!task) throw new Error(`Task ${id} could not be read after insert.`);
  return task;
}

export async function updateTaskByIdDrizzle(id: string, patch: UpdateTask): Promise<Task | undefined> {
  const set: Partial<typeof tasks.$inferInsert> = {};
  if (patch.title !== undefined) set.title = patch.title;
  if (patch.description !== undefined) set.description = patch.description;
  if (patch.sheetUrl !== undefined) {
    set.sheetUrl = patch.sheetUrl;
    set.lastSyncError = null;
  }
  if (patch.gapThresholdSeconds !== undefined) set.gapThresholdSeconds = patch.gapThresholdSeconds;
  if (patch.sheetColumnMap !== undefined) set.sheetColumnMap = patch.sheetColumnMap;
  // Same hash short-circuit invalidation as the original: any parse/aggregate
  // input change clears the stored CSV hash.
  if (
    patch.sheetUrl !== undefined ||
    patch.sheetColumnMap !== undefined ||
    patch.gapThresholdSeconds !== undefined
  ) {
    set.sheetCsvHash = null;
  }
  if (Object.keys(set).length > 0) {
    const db = getDrizzleDb();
    await db.update(tasks).set(set).where(eq(tasks.id, id));
  }
  return getTaskByIdDrizzle(id);
}

export async function deleteTaskByIdDrizzle(id: string): Promise<boolean> {
  const db = getDrizzleDb();
  const existing = await db.select({ id: tasks.id }).from(tasks).where(eq(tasks.id, id));
  if (existing.length === 0) return false;
  await db.delete(taskSheetMembers).where(eq(taskSheetMembers.taskId, id));
  await db.delete(taskSheetRows).where(eq(taskSheetRows.taskId, id));
  await db.delete(taskDayFirstRows).where(eq(taskDayFirstRows.taskId, id));
  await db.delete(taskDailyStats).where(eq(taskDailyStats.taskId, id));
  await db.delete(taskGoals).where(eq(taskGoals.taskId, id));
  await db.delete(tasks).where(eq(tasks.id, id));
  return true;
}

/** Marks a task done, stamping the completion date (YYYY-MM-DD). */
export async function markTaskCompletedDrizzle(id: string, completedAt: string): Promise<Task | undefined> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ status: "done", completedAt }).where(eq(tasks.id, id));
  return getTaskByIdDrizzle(id);
}

/** Reopens a completed task, clearing the completion date. */
export async function markTaskUncompletedDrizzle(id: string): Promise<Task | undefined> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ status: "queued", completedAt: null }).where(eq(tasks.id, id));
  return getTaskByIdDrizzle(id);
}

/** Most recent successful sheet sync (any task). */
export async function getLastSyncedAtDrizzle(): Promise<string | null> {
  const db = getDrizzleDb();
  const rows = await db.select({ at: max(tasks.lastSyncedAt) }).from(tasks);
  const at = rows[0]?.at ?? null;
  return at ? normalizePostgresTimestamp(at) : null;
}

/**
 * Cheap combined version for the live SyncWatcher: sheets
 * MAX(last_synced_at) + deliveries MAX(seq) and MAX(submitted_at).
 * MAX(seq) is the identity-column equivalent of SQLite's MAX(rowid):
 * monotonic on insert, unmoved by in-place updates, and it still advances on
 * a delete+insert even when the row count is unchanged. Backed by
 * idx_initiative_deliveries_seq, so it is an O(1) index-only max (COUNT(*)
 * would scan 145k+ rows every poll).
 */
export async function getDataVersionDrizzle(): Promise<string> {
  const db = getDrizzleDb();
  const sheets = await db.select({ at: max(tasks.lastSyncedAt) }).from(tasks);
  const deliveries = await db.select({ at: max(initiativeDeliveries.seq) }).from(initiativeDeliveries);
  const last = await db.select({ at: max(initiativeDeliveries.submittedAt) }).from(initiativeDeliveries);
  // The watcher compares this string byte-for-byte against the libsql variant,
  // so the two timestamptz aggregates must use the same ISO shape (bare
  // postgres-js echoes them as "YYYY-MM-DD HH:mm:ss+00").
  const sheetsAt = sheets[0]?.at ? normalizePostgresTimestamp(sheets[0].at) : "-";
  const lastAt = last[0]?.at ? normalizePostgresTimestamp(last[0].at) : "-";
  return `${sheetsAt}|${deliveries[0]?.at ?? 0}|${lastAt}`;
}

/** Stamps the last sheet sync timestamp and clears any stored sync error. */
export async function setTaskLastSyncedAtDrizzle(id: string, at: string): Promise<void> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ lastSyncedAt: at, lastSyncError: null }).where(eq(tasks.id, id));
}

/** Persists the last full-run CSV hash (CAPA 1 short-circuit). */
export async function setTaskSheetCsvHashDrizzle(id: string, hash: string): Promise<void> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ sheetCsvHash: hash }).where(eq(tasks.id, id));
}

/** Persists the last sheet sync failure; null clears it. */
export async function setTaskSyncErrorDrizzle(id: string, error: string | null): Promise<void> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ lastSyncError: error }).where(eq(tasks.id, id));
}

/** Archives/unarchives an initiative (archivedAt ISO excludes it from sync). */
export async function setTaskArchivedDrizzle(
  id: string,
  archivedAt: string | null,
): Promise<Task | undefined> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ archivedAt }).where(eq(tasks.id, id));
  return getTaskByIdDrizzle(id);
}

/** Persists the sheet column map (raw JSON; null = legacy). */
export async function updateTaskSheetColumnMapDrizzle(id: string, mapJson: string | null): Promise<void> {
  const db = getDrizzleDb();
  await db.update(tasks).set({ sheetColumnMap: mapJson }).where(eq(tasks.id, id));
}
