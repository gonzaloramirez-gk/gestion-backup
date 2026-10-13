/**
 * Tasks repository — informational tasks, tenant-independent (created_by is
 * audit only). Any supervisor can read/edit/delete any task; sync operates
 * by taskId without tenant scope.
 */
import { randomUUID } from "node:crypto"

import { mutate, mutateOperational, query, queryOne } from "../query"
import { withRequestRead } from "../read-request"
import type { TaskRow } from "../schema"
import type { Task } from "@/lib/domain"

export type NewTask = { title: string; description?: string; sheetUrl?: string | null; gapThresholdSeconds?: number; maxGapToleranceSeconds?: number; sheetColumnMap?: string | null }
export type UpdateTask = { title?: string; description?: string | null; sheetUrl?: string | null; gapThresholdSeconds?: number; maxGapToleranceSeconds?: number; sheetColumnMap?: string | null }

function toTask(row: TaskRow): Task {
  return {
    id: row.id,
    createdBy: row.created_by,
    createdByUsername: row.created_by_username ?? undefined,
    title: row.title,
    description: row.description ?? undefined,
    sheetUrl: row.sheet_url,
    lastSyncedAt: row.last_synced_at,
    lastSyncError: row.last_sync_error,
    gapThresholdSeconds: row.gap_threshold_seconds,
    maxGapToleranceSeconds: row.max_gap_tolerance_seconds,
    completedAt: row.completed_at ?? undefined,
    archivedAt: row.archived_at,
    sheetColumnMap: row.sheet_column_map,
    sheetCsvHash: row.sheet_csv_hash ?? null,
    sheetContentVersion: row.sheet_content_version ?? 0,
    createdAt: row.created_at,
  }
}

/** Cross-tenant: every task, newest first (creator username joined). */
export async function listTasks(): Promise<Task[]> {
  const rows = await query<TaskRow>(
    `SELECT t.*, u.username AS created_by_username
     FROM tasks t
     LEFT JOIN users u ON u.id = t.created_by
     ORDER BY t.created_at ASC, t.id ASC`,
  )
  return rows.map(toTask)
}

/** Cross-tenant: every task with a linked sheet (cron sync path — solo activas). */
export async function listAllTasksWithSheetUrl(): Promise<Task[]> {
  const rows = await query<TaskRow>(
    `SELECT t.*, u.username AS created_by_username
     FROM tasks t
     LEFT JOIN users u ON u.id = t.created_by
     WHERE t.sheet_url IS NOT NULL AND t.archived_at IS NULL
     ORDER BY t.created_at ASC, t.id ASC`,
  )
  return rows.map(toTask)
}

/** Cross-tenant: iniciativas archivadas con hoja (sección "Archivadas" de la UI). */
export async function listArchivedTasksWithSheetUrl(): Promise<Task[]> {
  const rows = await query<TaskRow>(
    `SELECT t.*, u.username AS created_by_username
     FROM tasks t
     LEFT JOIN users u ON u.id = t.created_by
     WHERE t.sheet_url IS NOT NULL AND t.archived_at IS NOT NULL
     ORDER BY t.created_at ASC, t.id ASC`,
  )
  return rows.map(toTask)
}

export async function listCompletedTasksInRange(startDate: string, endDate: string): Promise<Task[]> {
  const rows = await query<TaskRow>(
    "SELECT * FROM tasks WHERE status = 'done' AND completed_at IS NOT NULL AND completed_at BETWEEN ? AND ? ORDER BY completed_at ASC, id ASC",
    [startDate, endDate],
  )
  return rows.map(toTask)
}

export async function getTaskById(id: string): Promise<Task | undefined> {
  const row = await queryOne<TaskRow>(
    `SELECT t.*, u.username AS created_by_username
     FROM tasks t
     LEFT JOIN users u ON u.id = t.created_by
     WHERE t.id = ?`,
    [id],
  )
  return row ? toTask(row) : undefined
}

export async function insertTask(createdBy: string, input: NewTask): Promise<Task> {
  const id = randomUUID()
  const createdAt = new Date().toISOString()
  await mutate(
    "INSERT INTO tasks (id, created_by, title, description, sheet_url, gap_threshold_seconds, max_gap_tolerance_seconds, sheet_column_map, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    [
      id,
      createdBy,
      input.title,
      input.description ?? null,
      input.sheetUrl ?? null,
      input.gapThresholdSeconds ?? 120,
      input.maxGapToleranceSeconds ?? 120,
      input.sheetColumnMap ?? null,
      createdAt,
    ],
  )
  const task = await getTaskById(id)
  if (!task) throw new Error(`Task ${id} could not be read after insert.`)
  return task
}

export async function updateTaskById(id: string, patch: UpdateTask): Promise<Task | undefined> {
  const entries: Array<{ column: string; value: string | number | null }> = []
  if (patch.title !== undefined) entries.push({ column: "title", value: patch.title })
  if (patch.description !== undefined) entries.push({ column: "description", value: patch.description })
  if (patch.sheetUrl !== undefined) {
    entries.push({ column: "sheet_url", value: patch.sheetUrl })
    // A changed/removed sheet URL invalidates the stored sync error.
    entries.push({ column: "last_sync_error", value: null })
  }
  if (patch.gapThresholdSeconds !== undefined) {
    entries.push({ column: "gap_threshold_seconds", value: patch.gapThresholdSeconds })
  }
  if (patch.maxGapToleranceSeconds !== undefined) {
    entries.push({ column: "max_gap_tolerance_seconds", value: patch.maxGapToleranceSeconds })
  }
  if (patch.sheetColumnMap !== undefined) {
    entries.push({ column: "sheet_column_map", value: patch.sheetColumnMap })
  }
  // CAPA 1: el short-circuit por hash solo vale con los mismos inputs de
  // parseo/agregado — cualquier cambio de hoja, mapa o umbral (incluida la
  // tolerancia, que sella el payload derivado) invalida el hash guardado (el
  // próximo sync corre completo y lo re-estampa).
  if (
    patch.sheetUrl !== undefined ||
    patch.sheetColumnMap !== undefined ||
    patch.gapThresholdSeconds !== undefined ||
    patch.maxGapToleranceSeconds !== undefined
  ) {
    entries.push({ column: "sheet_csv_hash", value: null })
  }
  if (entries.length === 0) return getTaskById(id)
  entries.push({ column: "sheet_content_version", value: 0 })
  const setClause = entries.map(({ column }) =>
    column === "sheet_content_version" ? "sheet_content_version = sheet_content_version + 1" : `${column} = ?`,
  ).join(", ")
  await mutate(`UPDATE tasks SET ${setClause} WHERE id = ?`, [...entries.filter((e) => e.column !== "sheet_content_version").map((e) => e.value), id])
  return getTaskById(id)
}

export async function deleteTaskById(id: string): Promise<boolean> {
  const changes = await mutate("DELETE FROM tasks WHERE id = ?", [id])
  if (changes > 0) {
    await mutate("DELETE FROM task_sheet_members WHERE task_id = ?", [id])
    await mutate("DELETE FROM task_sheet_rows WHERE task_id = ?", [id])
    await mutate("DELETE FROM task_hourly_starts WHERE task_id = ?", [id])
    await mutate("DELETE FROM task_day_first_rows WHERE task_id = ?", [id])
    await mutate("DELETE FROM initiative_user_time_days WHERE source = 'sheet' AND scope_id = ?", [id])
    await mutate("DELETE FROM task_daily_stats WHERE task_id = ?", [id])
    // Goals are per-user but the task is global: deleting the task removes
    // every supervisor's goals for it (task_goals.user_id stays tenant).
    await mutate("DELETE FROM task_goals WHERE task_id = ?", [id])
  }
  return changes > 0
}

/** Mark a task as done, stamping the completion date (YYYY-MM-DD). */
export async function markTaskCompleted(id: string, completedAt: string): Promise<Task | undefined> {
  await mutate("UPDATE tasks SET status = 'done', completed_at = ?, sheet_content_version = sheet_content_version + 1 WHERE id = ?", [completedAt, id])
  return getTaskById(id)
}

/** Reopen a completed task, clearing the completion date. */
export async function markTaskUncompleted(id: string): Promise<Task | undefined> {
  await mutate("UPDATE tasks SET status = 'queued', completed_at = NULL, sheet_content_version = sheet_content_version + 1 WHERE id = ?", [id])
  return getTaskById(id)
}

/** Most recent successful sheet sync (any task — sync is global now). */
export async function getLastSyncedAt(): Promise<string | null> {
  const rows = await query<{ at: string | null }>("SELECT MAX(last_synced_at) AS at FROM tasks")
  return rows[0]?.at ?? null
}

/**
 * Estado del SyncWatcher: la versión semántica excluye last_synced_at
 * (operacional), mientras los sellos por tarea viajan por separado para
 * actualizar etiquetas sin re-renderizar páginas pesadas.
 *
 * Cubre AMBOS writes del worker de la VPS: el pipeline de planillas
 * (incrementa sheet_content_version al cambiar filas/config/mapeos) y el sync Supabase→Turso (inserta
 * initiative_deliveries). El MAX(rowid) delata CUALQUIER fila nueva —
 * incluido un backfill con submitted_at viejo — en O(1) (seek al final del
 * b-tree, sin escanear la tabla como el COUNT(*) anterior); el MAX
 * delata entregas nuevas por fecha (con índice desde la migración 069).
 * Los updates in-place de una fila existente (mismo submitted_at, mismo
 * rowid — el sync real solo inserta) no cambian la versión — se acepta, y
 * los borrados directos (solo deleteInitiative manual) tampoco la mueven:
 * ningún path automático borra entregas, y la UI que borra revalida sola.
 *
 * A PROPÓSITO no usa initiatives.updated_at: upsertInitiative lo pisa con
 * `now` en cada tick aunque no haya entregas nuevas (conflict-update), así
 * que marcaría cambio en cada poll y refrescaría sin motivo.
 */
export type SyncStatus = {
  lastSyncedAt: string | null
  dataVersion: string
  taskSyncs: Array<{ taskId: string; lastSyncedAt: string | null }>
}

type DataVersionRow = {
  sheetContent: number | null
  taskCount: number | null
  taskCreated: string | null
  deliveries: number | null
  lastDelivery: string | null
}

function formatDataVersion(row: DataVersionRow | undefined): string {
  return `${row?.sheetContent ?? 0}:${row?.taskCount ?? 0}:${row?.taskCreated ?? "-"}|${row?.deliveries ?? 0}|${row?.lastDelivery ?? "-"}`
}

export async function getSyncStatus(): Promise<SyncStatus> {
  const rows = await query<{
    latestSync: string | null
    sheetContent: number | null
    taskCount: number | null
    taskCreated: string | null
    deliveries: number | null
    lastDelivery: string | null
  }>(
    `SELECT
       (SELECT MAX(last_synced_at) FROM tasks) AS latestSync,
       (SELECT COALESCE(SUM(sheet_content_version), 0) FROM tasks) AS sheetContent,
       (SELECT COUNT(*) FROM tasks) AS taskCount,
       (SELECT MAX(created_at) FROM tasks) AS taskCreated,
       (SELECT MAX(rowid) FROM initiative_deliveries) AS deliveries,
       (SELECT MAX(submitted_at) FROM initiative_deliveries) AS lastDelivery`,
  )
  const row = rows[0]
  const taskRows = await query<{ id: string; last_synced_at: string | null }>(
    "SELECT id, last_synced_at FROM tasks ORDER BY id ASC",
  )
  return {
    lastSyncedAt: row?.latestSync ?? null,
    dataVersion: formatDataVersion(row),
    taskSyncs: taskRows.map((task) => ({ taskId: task.id, lastSyncedAt: task.last_synced_at })),
  }
}

export async function getDataVersion(): Promise<string> {
  return withRequestRead("data-version", async () => {
    // Cache validation needs only the semantic watermark, not watcher metadata
    // or the full per-task sync list. Keep the exact same version components.
    const rows = await query<DataVersionRow>(
      `SELECT
         (SELECT COALESCE(SUM(sheet_content_version), 0) FROM tasks) AS sheetContent,
         (SELECT COUNT(*) FROM tasks) AS taskCount,
         (SELECT MAX(created_at) FROM tasks) AS taskCreated,
         (SELECT MAX(rowid) FROM initiative_deliveries) AS deliveries,
         (SELECT MAX(submitted_at) FROM initiative_deliveries) AS lastDelivery`,
    )
    return formatDataVersion(rows[0])
  })
}

/** Stamp the last sheet sync timestamp and clear any stored sync error. */
export async function setTaskLastSyncedAt(id: string, at: string): Promise<void> {
  await mutateOperational(
    `UPDATE tasks
     SET last_synced_at = ?, last_sync_error = NULL,
         sheet_content_version = sheet_content_version + CASE WHEN last_sync_error IS NULL THEN 0 ELSE 1 END
     WHERE id = ?`,
    [at, id],
  )
}

/**
 * Persiste el hash del CSV de la última corrida completa (CAPA 1,
 * migración 070). El próximo tick con CSV idéntico saltea los SELECTs
 * pesados (dedupe + recompute) y devuelve el mismo resumen parseado.
 */
export async function setTaskSheetCsvHash(id: string, hash: string): Promise<void> {
  await mutate("UPDATE tasks SET sheet_csv_hash = ? WHERE id = ?", [hash, id])
}

/** Persist the last sheet sync failure; pass null to clear it. */
export async function setTaskSyncError(id: string, error: string | null): Promise<void> {
  await mutate("UPDATE tasks SET last_sync_error = ? WHERE id = ?", [error, id])
}

/**
 * Archiva/desarchiva una iniciativa: `archivedAt` ISO la excluye del sync
 * (query + guard) sin tocar el historial; null la restaura.
 */
export async function setTaskArchived(id: string, archivedAt: string | null): Promise<Task | undefined> {
  await mutate("UPDATE tasks SET archived_at = ?, sheet_content_version = sheet_content_version + 1 WHERE id = ?", [archivedAt, id])
  return getTaskById(id)
}

/** Persiste el mapa de columnas de la hoja (JSON crudo; null = legacy). */
export async function updateTaskSheetColumnMap(id: string, mapJson: string | null): Promise<void> {
  await mutate(
    "UPDATE tasks SET sheet_column_map = ?, sheet_csv_hash = NULL, sheet_content_version = sheet_content_version + 1 WHERE id = ?",
    [mapJson, id],
  )
}
