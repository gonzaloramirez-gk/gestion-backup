/**
 * Pure domain types — informational tasks.
 *
 * Tasks are NOT assigned to anyone: they exist only as a shared reference
 * list (title + description) so the owner can consult them while recording
 * follow-ups. Progress is captured per tracking record, not per task.
 */

export type Task = {
  id: string
  /**
   * Creator (audit). Tasks are NOT tenant-owned: any supervisor can see and
   * edit any task. The sync uses this to scope auto-match by celula.
   */
  createdBy: string
  /**
   * Creator username (joined from users) — shown as "creada por {username}".
   */
  createdByUsername?: string
  title: string
  description?: string
  /**
   * Optional public Google Sheets URL linked to this task. When present, a
   * cron imports the sheet's rows (TASK_STATUS 'done') into task_daily_stats
   * and the task has a detail view with per-member counts and breakdown.
   */
  sheetUrl?: string | null
  /** Last time the linked sheet was imported by the sync (ISO). */
  lastSyncedAt?: string | null
  /**
   * Message of the last failed sheet sync, shown by the UI (badge + alert).
   * Cleared automatically on the next successful sync.
   */
  lastSyncError?: string | null
  /**
   * Minimum gap (seconds) to count as a "bache" for this task's sheet.
   * Default 120 (2 min). Fast-paced sheets (tag_dataset) use 60.
   */
  gapThresholdSeconds: number
  /**
   * Wall-clock date when the task was marked done, stored as YYYY-MM-DD
   * (Argentina time). Absent while the task is not completed.
   */
  completedAt?: string
  /**
   * Creation timestamp. New tasks store a full ISO timestamp
   * (YYYY-MM-DDTHH:mm:ss.sssZ); tasks created before that change only have a
   * date (YYYY-MM-DD) and no wall-clock time.
   */
  createdAt: string
  /**
   * Archivada (ISO). Las iniciativas archivadas no se sincronizan (el cron
   * las excluye y el sync guarda con skipped) pero conservan el historial.
   */
  archivedAt?: string | null
  /**
   * Mapa de columnas de la hoja (JSON crudo). NULL = legacy: el sync usa los
   * aliases hardcodeados. Lo parsea el servicio (lib/services/task-sheets).
   */
  sheetColumnMap?: string | null
  /**
   * sha256 hex del CSV de la última corrida completa del sync (migración
   * 070, CAPA 1): short-circuit del tick cuando la hoja no cambió.
   * NULL = desconocido → corrida completa.
   */
  sheetCsvHash?: string | null
}
