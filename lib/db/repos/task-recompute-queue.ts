/**
 * Cola de fechas sucias por tarea (migration 092) — el desacople INSERT →
 * RECOMPUTE del push de planillas.
 *
 * Conventions (same as the other repos): snake_case rows, camelCase domain,
 * `query`/`queryOne`/`mutate` de `@/lib/db/query`, y batchs de 500 vía
 * `client.batch` cuando hay muchas filas (mismo criterio que
 * `upsertGapExcessBuckets`).
 *
 * POR QUÉ existe en vez de ser un Set en el worker: la cola tiene que
 * sobrevivir un reinicio del proceso. Ver la cabecera de la 092.
 */
import type { InStatement } from "@libsql/client"

import { getDb } from "../connection"
import { mutate, query, queryOne } from "../query"

/** Chunks de batch (mismo tamaño que el resto de los repos). */
const CHUNK = 500

const ENQUEUE_SQL = `INSERT INTO task_recompute_queue (task_id, date, requested_at)
  VALUES (?, ?, ?)
  ON CONFLICT (task_id, date) DO UPDATE SET requested_at = excluded.requested_at`

/**
 * Normaliza la entrada: recorta, descarta vacíos y deduplica. El push puede
 * mandar cientos de filas de la misma fecha (una planilla de 10k filas del
 * mismo día), y `ON CONFLICT` sobre claves repetidas en un mismo batch es
 * trabajo al pedo — una fila por (task, fecha) alcanza.
 */
function cleanDates(dates: readonly string[]): string[] {
  return [...new Set(dates.map((date) => date.trim()).filter((date) => date.length > 0))]
}

/**
 * Encola las fechas de una tarea para el próximo drain. Idempotente por
 * (task_id, date). No tira: es la cola, no la autoridad — si el insert falla,
 * el push ya escribió las filas y el drain las va a cubrir de todos modos por
 * el próximo sync CSV; que el push no caiga por eso.
 */
export async function enqueueRecomputeDates(
  taskId: string,
  dates: readonly string[],
): Promise<void> {
  if (!taskId.trim()) return
  const clean = cleanDates(dates)
  if (clean.length === 0) return
  const now = new Date().toISOString()
  const client = await getDb()
  for (let i = 0; i < clean.length; i += CHUNK) {
    const statements: InStatement[] = clean.slice(i, i + CHUNK).map((date) => ({
      sql: ENQUEUE_SQL,
      args: [taskId, date, now],
    }))
    await client.batch(statements, "write")
  }
}

/**
 * Tareas con al menos una fecha pendiente. El drain corre uno por tarea: cada
 * `recomputeTaskSheetDates` es una operación de varias escrituras anchas y no
 * paralelizable dentro de una misma tarea (ver `drainRecomputeQueue`).
 */
export async function listRecomputeTaskIds(): Promise<string[]> {
  const rows = await query<{ task_id: string }>(
    "SELECT DISTINCT task_id FROM task_recompute_queue ORDER BY task_id",
  ).catch(() => [] as Array<{ task_id: string }>)
  return rows.map((row) => row.task_id)
}

/** Fechas pendientes de UNA tarea, ascendentes (mismo orden que el CSV usa). */
export async function listRecomputeDates(taskId: string): Promise<string[]> {
  const rows = await query<{ date: string }>(
    "SELECT date FROM task_recompute_queue WHERE task_id = ? ORDER BY date ASC",
    [taskId],
  ).catch(() => [] as Array<{ date: string }>)
  return rows.map((row) => row.date)
}

/**
 * Borra SOLO las fechas que el drain terminó de recomputar. Es la operación
 * complementaria del enqueue idempotente: si una fecha se reencola mientras su
 * recompute corría (un push concurrente), el DELETE no la toca y queda para el
 * siguiente tick — en vez de perderse.
 */
export async function clearRecomputeDates(
  taskId: string,
  dates: readonly string[],
): Promise<void> {
  const clean = cleanDates(dates)
  if (clean.length === 0) return
  const placeholders = clean.map(() => "?").join(", ")
  await mutate(`DELETE FROM task_recompute_queue WHERE task_id = ? AND date IN (${placeholders})`, [
    taskId,
    ...clean,
  ])
}

/**
 * Tamaño de la cola (global, o de una tarea). Para /health y tests.
 * `listRecomputeTaskIds()` da la foto exacta; esto es el termómetro barato.
 */
export async function countRecomputeDates(taskId?: string): Promise<number> {
  const row = taskId
    ? await queryOne<{ n: number }>(
        "SELECT COUNT(*) AS n FROM task_recompute_queue WHERE task_id = ?",
        [taskId],
      )
    : await queryOne<{ n: number }>("SELECT COUNT(*) AS n FROM task_recompute_queue")
  return Number(row?.n ?? 0)
}

/**
 * Fechas pendientes por tarea, en UNA query. Lo usa el /health del intake para
 * pintar el `dirtyDates` de cada planilla sin un COUNT por planilla (con ~10
 * planillas eso son 10 roundtrips en el path que consulta el balanceador).
 */
export async function listRecomputeCountsByTask(): Promise<Map<string, number>> {
  const rows = await query<{ task_id: string; n: number }>(
    "SELECT task_id, COUNT(*) AS n FROM task_recompute_queue GROUP BY task_id",
  ).catch(() => [] as Array<{ task_id: string; n: number }>)
  return new Map(rows.map((row) => [row.task_id, Number(row.n)]))
}

/**
 * Edad en segundos de la fila pending MÁS VIEJA de la cola (o de una tarea).
 * Es la latencia que el incidente de 2026-10-01 dejó invisible: no había forma
 * de ver que las fechas acumulaban sin recalcularse. `null` = cola vacía.
 */
export async function oldestRecomputeAgeSeconds(taskId?: string): Promise<number | null> {
  const row = taskId
    ? await queryOne<{ requested_at: string }>(
        "SELECT MIN(requested_at) AS requested_at FROM task_recompute_queue WHERE task_id = ?",
        [taskId],
      )
    : await queryOne<{ requested_at: string }>(
        "SELECT MIN(requested_at) AS requested_at FROM task_recompute_queue",
      )
  if (!row?.requested_at) return null
  const ageMs = Date.now() - new Date(row.requested_at).getTime()
  return Number.isFinite(ageMs) && ageMs >= 0 ? Math.round(ageMs / 1000) : 0
}
