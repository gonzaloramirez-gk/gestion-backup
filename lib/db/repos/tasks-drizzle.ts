/**
 * Tasks repository — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/tasks.ts: informational tasks,
 * tenant-independent (created_by is audit only). Dynamic UPDATE builders
 * stay in JS (same entries array), only the execution goes through Drizzle.
 *
 * `sheet_content_version` (091) is the optimistic-concurrency token every
 * sheet-derived write moves; it is ported here exactly as the original moves
 * it — including the places where the original does NOT move it
 * (`setTaskSheetCsvHash`, `setTaskSyncError`, and `setTaskLastSyncedAt` while
 * no error is stored). Dropping a bump means a stale writer's payload can be
 * served as fresh; adding one where the original has none would make the
 * watcher repaint on no-op syncs. Both directions are observable, so the
 * increments are written out one by one instead of being wrapped in a helper.
 *
 * Postgres has no rowid: getDataVersionDrizzle uses MAX(seq) — the monotonic
 * identity column on initiative_deliveries (O(1) with its index) — instead of
 * MAX(rowid); COUNT(*) would be O(n) and blind to a delete+insert that keeps
 * cardinality equal. The libsql functions stay the live path — nothing here is
 * called by production code yet (see lib/db/driver.ts).
 */
import { randomUUID } from "node:crypto";

import { and, asc, eq, isNotNull, isNull, max, sql } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { profiles } from "../auth-custom-schema";
import {
  initiativeDeliveryDaily,
  initiativeUserTimeDays,
  taskDailyStats,
  taskDayFirstRows,
  taskGoals,
  taskHourlyStarts,
  taskSheetMembers,
  taskSheetRows,
  tasks,
  users,
} from "../drizzle-schema";
import { normalizeRowTimestamps } from "./normalize-row";
import { normalizePostgresTimestamp } from "../postgres-raw";
import type { Task } from "@/lib/domain";
import type { NewTask, SyncStatus, UpdateTask } from "./tasks";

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
    maxGapToleranceSeconds: row.maxGapToleranceSeconds,
    completedAt: row.completedAt ?? undefined,
    archivedAt: row.archivedAt,
    sheetColumnMap: row.sheetColumnMap,
    sheetCsvHash: row.sheetCsvHash ?? null,
    sheetContentVersion: row.sheetContentVersion ?? 0,
    createdAt: row.createdAt,
  });
}

/** Cross-tenant: every task, oldest first (creator username joined). */
export async function listTasksDrizzle(): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      task: tasks,
      createdByUsername: sql<string | null>`coalesce(${profiles.email}, ${users.username})`,
    })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .leftJoin(profiles, eq(users.profileId, profiles.id))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  return rows.map((row) => toTask({ ...row.task, createdByUsername: row.createdByUsername }));
}

/** Cross-tenant: every ACTIVE task with a linked sheet (cron sync path). */
export async function listAllTasksWithSheetUrlDrizzle(): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      task: tasks,
      createdByUsername: sql<string | null>`coalesce(${profiles.email}, ${users.username})`,
    })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .leftJoin(profiles, eq(users.profileId, profiles.id))
    .where(and(isNotNull(tasks.sheetUrl), isNull(tasks.archivedAt)))
    .orderBy(asc(tasks.createdAt), asc(tasks.id));
  return rows.map((row) => toTask({ ...row.task, createdByUsername: row.createdByUsername }));
}

/** Cross-tenant: archived initiatives with a sheet (the UI "Archived" section). */
export async function listArchivedTasksWithSheetUrlDrizzle(): Promise<Task[]> {
  const db = getDrizzleDb();
  const rows = await db
    .select({
      task: tasks,
      createdByUsername: sql<string | null>`coalesce(${profiles.email}, ${users.username})`,
    })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .leftJoin(profiles, eq(users.profileId, profiles.id))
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
    .select({
      task: tasks,
      createdByUsername: sql<string | null>`coalesce(${profiles.email}, ${users.username})`,
    })
    .from(tasks)
    .leftJoin(users, eq(users.id, tasks.createdBy))
    .leftJoin(profiles, eq(users.profileId, profiles.id))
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
    maxGapToleranceSeconds: input.maxGapToleranceSeconds ?? 120,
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
  if (patch.maxGapToleranceSeconds !== undefined) set.maxGapToleranceSeconds = patch.maxGapToleranceSeconds;
  if (patch.sheetColumnMap !== undefined) set.sheetColumnMap = patch.sheetColumnMap;
  // CAPA 1: the stored-hash short-circuit only holds with the SAME parse/aggregate
  // inputs, so any change of sheet, map or threshold (the tolerance included — it
  // seals the derived payload) clears it and the next sync runs full and re-stamps.
  if (
    patch.sheetUrl !== undefined ||
    patch.sheetColumnMap !== undefined ||
    patch.gapThresholdSeconds !== undefined ||
    patch.maxGapToleranceSeconds !== undefined
  ) {
    set.sheetCsvHash = null;
  }
  if (Object.keys(set).length > 0) {
    const db = getDrizzleDb();
    // Unconditional increment, in the SAME statement as the field writes (an
    // empty patch returns above without touching the row, like the original's
    // `if (entries.length === 0) return getTaskById(id)`).
    await db
      .update(tasks)
      .set({ ...set, sheetContentVersion: sql`${tasks.sheetContentVersion} + 1` })
      .where(eq(tasks.id, id));
  }
  return getTaskByIdDrizzle(id);
}

export async function deleteTaskByIdDrizzle(id: string): Promise<boolean> {
  const db = getDrizzleDb();
  // All-or-nothing, which the original CANNOT express: its seven `mutate()`
  // calls are autocommit because libsql's `transaction("write")` can leave an
  // ORPHANED connection holding a lock on the database file (see the long note
  // in vacations.ts). Postgres has no such bug and `db.transaction` IS the
  // atomic-batch primitive (same divergence taken in
  // initiative-delivery-projection-drizzle.ts).
  //
  // Order now mirrors the libsql contract: the PARENT is deleted FIRST and the
  // children are only touched when its DELETE actually removed a row
  // (`changes > 0` / RETURNING non-empty). The old children-first order wiped
  // orphaned children even when the task did not exist, which the libsql does
  // not. This does NOT reopen the visibility problem children-first avoided:
  // everything runs in the SAME transaction, so under MVCC no reader observes
  // the intermediate state (parent gone, children still present) — a reader
  // sees either the pre-delete snapshot or the committed post-delete state, and
  // a rollback restores the parent too. task_hourly_starts (075) joins the set:
  // leaving it behind would keep the rhythm-by-hour series serving a deleted
  // initiative.
  return db.transaction(async (tx) => {
    const deleted = await tx.delete(tasks).where(eq(tasks.id, id)).returning({ id: tasks.id });
    // No row deleted: return false WITHOUT cleaning children, exactly like the
    // libsql `if (changes > 0)` guard.
    if (deleted.length === 0) return false;
    await tx.delete(taskSheetMembers).where(eq(taskSheetMembers.taskId, id));
    await tx.delete(taskSheetRows).where(eq(taskSheetRows.taskId, id));
    await tx.delete(taskHourlyStarts).where(eq(taskHourlyStarts.taskId, id));
    await tx.delete(taskDayFirstRows).where(eq(taskDayFirstRows.taskId, id));
    // Sheet user-day unions are keyed by scope_id = task id (the fold stamps
    // taskId as scopeId, see backfill-sheet-user-time.ts), exactly as the
    // libsql delete does. The table declares no FK to tasks, so nothing else
    // removes them and a deleted task would keep feeding /analytics.
    await tx
      .delete(initiativeUserTimeDays)
      .where(and(eq(initiativeUserTimeDays.source, "sheet"), eq(initiativeUserTimeDays.scopeId, id)));
    await tx.delete(taskDailyStats).where(eq(taskDailyStats.taskId, id));
    // Goals are per-user but the task is global: deleting the task removes
    // every supervisor's goals for it (task_goals.user_id stays tenant-scoped).
    await tx.delete(taskGoals).where(eq(taskGoals.taskId, id));
    return true;
  });
}

/** Marks a task done, stamping the completion date (YYYY-MM-DD). */
export async function markTaskCompletedDrizzle(id: string, completedAt: string): Promise<Task | undefined> {
  const db = getDrizzleDb();
  await db
    .update(tasks)
    .set({
      status: "done",
      completedAt,
      sheetContentVersion: sql`${tasks.sheetContentVersion} + 1`,
    })
    .where(eq(tasks.id, id));
  return getTaskByIdDrizzle(id);
}

/** Reopens a completed task, clearing the completion date. */
export async function markTaskUncompletedDrizzle(id: string): Promise<Task | undefined> {
  const db = getDrizzleDb();
  await db
    .update(tasks)
    .set({
      status: "queued",
      completedAt: null,
      sheetContentVersion: sql`${tasks.sheetContentVersion} + 1`,
    })
    .where(eq(tasks.id, id));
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
 * Cheap semantic watermark for the live SyncWatcher, mirroring the libsql
 * `getDataVersion` term by term (and byte-for-byte with getSyncStatusDrizzle's
 * `dataVersion`): sheet_content_version SUM + task COUNT + MAX(created_at), then
 * deliveries MAX(seq) + MAX(submitted_at). `last_synced_at` is DELIBERATELY
 * excluded because it is operational — a plain sync must not repaint.
 *
 * MAX(seq) is the identity-column equivalent of SQLite's MAX(rowid):
 * monotonic on insert, unmoved by in-place updates, and it still advances on
 * a delete+insert even when the row count is unchanged. Backed by
 * idx_initiative_deliveries_seq, so it is an O(1) index-only max (COUNT(*)
 * would scan 145k+ rows every poll). Postgres `SUM`/`COUNT` are bigint and
 * arrive as STRINGS, hence the `::int` casts.
 */
export async function getDataVersionDrizzle(): Promise<string> {
  const db = getDrizzleDb();
  const [sheetStats, deliveryStats] = await Promise.all([
    db
      .select({
        sheetContent: sql<number>`COALESCE(SUM(${tasks.sheetContentVersion}), 0)::int`,
        taskCount: sql<number>`COUNT(*)::int`,
        taskCreated: max(tasks.createdAt),
      })
      .from(tasks),
    db
      .select({
        // Sin tabla cruda: el watermark es el último `last_submitted_at` del
        // agregado diario (monótono) más la cantidad de filas usuario-día.
        deliveries: sql<number>`count(*)::int`,
        lastDelivery: max(initiativeDeliveryDaily.lastSubmittedAt),
      })
      .from(initiativeDeliveryDaily),
  ]);
  const sheet = sheetStats[0];
  const delivery = deliveryStats[0];
  // The watcher compares this string byte-for-byte against the libsql variant,
  // so the timestamptz aggregates must use the same ISO shape (bare
  // postgres-js echoes them as "YYYY-MM-DD HH:mm:ss+00").
  const taskCreated = sheet?.taskCreated ? normalizePostgresTimestamp(sheet.taskCreated) : "-";
  const lastDelivery = delivery?.lastDelivery
    ? normalizePostgresTimestamp(delivery.lastDelivery)
    : "-";
  return `${Number(sheet?.sheetContent ?? 0)}:${Number(sheet?.taskCount ?? 0)}:${taskCreated}|${delivery?.deliveries ?? 0}|${lastDelivery}`;
}

/**
 * Full sync status: freshness stamps + the per-task sync list the SyncWatcher
 * and `/api/sync-status` render. Mirrors tasks.ts `getSyncStatus`, including the
 * exact `dataVersion` string format.
 *
 * Postgres divergences, all forced by the engine and all preserving the OUTCOME:
 * - `MAX(rowid)` has no Postgres equivalent, so the delivery watermark is
 *   `MAX(seq)` (the monotonic identity column) — exactly the substitution
 *   getDataVersionDrizzle already documents.
 * - `SUM(sheet_content_version)` / `COUNT(*)` are bigint in Postgres and arrive as
 *   STRINGS; they are cast with `::int` here rather than being reinterpreted
 *   downstream, matching the postgres-raw dialect contract.
 * - The six scalar subqueries of the original collapse into aggregate selects,
 *   which is the same set of reads over the same indexes.
 */
export async function getSyncStatusDrizzle(): Promise<SyncStatus> {
  const db = getDrizzleDb();
  const [sheetStats, deliveryStats, taskRows] = await Promise.all([
    db
      .select({
        latestSync: max(tasks.lastSyncedAt),
        // bigint/numeric aggregates arrive as STRINGS in Postgres, so the
        // `::int` cast is what keeps the dataVersion string identical to the
        // libsql one (see postgres-raw's dialect contract).
        sheetContent: sql<number>`COALESCE(SUM(${tasks.sheetContentVersion}), 0)::int`,
        taskCount: sql<number>`COUNT(*)::int`,
        taskCreated: max(tasks.createdAt),
      })
      .from(tasks),
    db
      .select({
        // Sin tabla cruda: el watermark es el último `last_submitted_at` del
        // agregado diario (monótono) más la cantidad de filas usuario-día.
        deliveries: sql<number>`count(*)::int`,
        lastDelivery: max(initiativeDeliveryDaily.lastSubmittedAt),
      })
      .from(initiativeDeliveryDaily),
    db
      .select({ id: tasks.id, lastSyncedAt: tasks.lastSyncedAt })
      .from(tasks)
      .orderBy(asc(tasks.id)),
  ]);
  const sheet = sheetStats[0];
  const delivery = deliveryStats[0];
  const lastDeliveryAt = delivery?.lastDelivery
    ? normalizePostgresTimestamp(delivery.lastDelivery)
    : "-";
  return {
    lastSyncedAt: sheet?.latestSync ? normalizePostgresTimestamp(sheet.latestSync) : null,
    dataVersion: `${Number(sheet?.sheetContent ?? 0)}:${Number(sheet?.taskCount ?? 0)}:${sheet?.taskCreated ? normalizePostgresTimestamp(sheet.taskCreated) : "-"}|${delivery?.deliveries ?? 0}|${lastDeliveryAt}`,
    taskSyncs: taskRows.map((task) => ({
      taskId: task.id,
      lastSyncedAt: task.lastSyncedAt ? normalizePostgresTimestamp(task.lastSyncedAt) : null,
    })),
  };
}

/**
 * Stamps the last sheet sync timestamp and clears any stored sync error.
 *
 * The version only moves when there WAS an error to clear — a successful sync
 * over an already-clean task is operational, not a change of sheet-derived
 * state. Right-hand SET expressions read the PRE-update row in Postgres (as in
 * SQLite), so the CASE tests the stored error, not the NULL being written.
 */
export async function setTaskLastSyncedAtDrizzle(id: string, at: string): Promise<void> {
  const db = getDrizzleDb();
  await db
    .update(tasks)
    .set({
      lastSyncedAt: at,
      lastSyncError: null,
      sheetContentVersion: sql`${tasks.sheetContentVersion} + CASE WHEN ${tasks.lastSyncError} IS NULL THEN 0 ELSE 1 END`,
    })
    .where(eq(tasks.id, id));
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
  await db
    .update(tasks)
    .set({ archivedAt, sheetContentVersion: sql`${tasks.sheetContentVersion} + 1` })
    .where(eq(tasks.id, id));
  return getTaskByIdDrizzle(id);
}

/** Persists the sheet column map (raw JSON; null = legacy). */
export async function updateTaskSheetColumnMapDrizzle(id: string, mapJson: string | null): Promise<void> {
  const db = getDrizzleDb();
  // CAPA 1: the column map is a parse input, so a new map clears the stored CSV
  // hash — otherwise the next tick short-circuits and the new map is never
  // applied until the sheet happens to change.
  await db
    .update(tasks)
    .set({
      sheetColumnMap: mapJson,
      sheetCsvHash: null,
      sheetContentVersion: sql`${tasks.sheetContentVersion} + 1`,
    })
    .where(eq(tasks.id, id));
}
