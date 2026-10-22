/**
 * Boot backfill de `initiative_user_time_days` (migración 106, DDL only) para
 * PLANILLA: la unión por (día, tarea, miembro) desde `task_sheet_rows`.
 *
 * Guardado por marcador propio (`user-time-sheet-complete` en
 * `initiative_delivery_daily_meta`): el rebuild de plataforma lo maneja
 * `backfillDeliveryDaily` en su propio run (mismo marcador de 077/078).
 * Lectura por TAREA + DÍA (bounded por partición, incidente prod 2026-10-13:
 * una respuesta gigante sobre hrana revienta `mem_hrana_response`); el marcador se escribe AL FINAL, así
 * que un crash a mitad de camino deja el guard claro y el próximo boot
 * reconstruye desde cero. Sin ninguna fila de planilla no se escribe marcador
 * (re-chequeo barato, mismo criterio que el backfill de plataforma).
 */
import type { Client } from "@libsql/client"

import { foldSheetUserDayUnion, type SheetUnionInputRow } from "@/lib/domain/user-day-time"

/** Clave del marcador de completitud (misma tabla meta que 077/078). */
export const SHEET_USER_TIME_KEY = "user-time-sheet-complete"

export type SheetUserTimeBackfillResult = {
  rows: number
  skippedRun: boolean
}

const INSERT_SQL = `INSERT INTO initiative_user_time_days
    (art_date, source, scope_id, user_key, union_seconds, intervals_json, net_seconds, net_intervals_json, computed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`

export async function backfillSheetUserTimeDays(client: Client): Promise<SheetUserTimeBackfillResult> {
  const marker = await client.execute(
    "SELECT value FROM initiative_delivery_daily_meta WHERE key = ?",
    [SHEET_USER_TIME_KEY],
  )
  if (marker.rows.length > 0) return { rows: 0, skippedRun: true }

  const tasksResult = await client.execute("SELECT DISTINCT task_id FROM task_sheet_rows")
  const taskIds = tasksResult.rows.map((row) => String(row.task_id))
  if (taskIds.length === 0) return { rows: 0, skippedRun: false }

  await client.execute("DELETE FROM initiative_user_time_days WHERE source = 'sheet'")

  let inserted = 0
  for (const taskId of taskIds) {
    // Por TAREA + DÍA (bounded): una tarea con decenas de miles de filas en una
    // sola respuesta no es segura sobre hrana/Turso (mismo incidente prod
    // 2026-10-13 que el backfill de plataforma). El fold es el mismo, por partición.
    const datesResult = await client.execute({
      sql: "SELECT DISTINCT date FROM task_sheet_rows WHERE task_id = ? ORDER BY date",
      args: [taskId],
    })
    for (const dateRow of datesResult.rows) {
      const date = String(dateRow.date)
      const raw = await client.execute({
        sql: `SELECT task_id, member_id, date, timestamp_start, timestamp_end, elapsed_seconds
              FROM task_sheet_rows
              WHERE task_id = ? AND date = ? AND timestamp_start IS NOT NULL
                AND timestamp_start LIKE '____-__-__ __:__:__'`,
        args: [taskId, date],
      })
      if (raw.rows.length === 0) continue
      const input: SheetUnionInputRow[] = raw.rows.map((row) => ({
        taskId: String(row.task_id),
        memberId: String(row.member_id),
        date: String(row.date),
        timestampStart: row.timestamp_start === null ? null : String(row.timestamp_start),
        timestampEnd: row.timestamp_end === null ? null : String(row.timestamp_end),
        elapsedSeconds: row.elapsed_seconds === null ? null : Number(row.elapsed_seconds),
      }))
      const unionRows = foldSheetUserDayUnion(input)
      for (let i = 0; i < unionRows.length; i += 500) {
        const chunk = unionRows.slice(i, i + 500)
        await client.batch(
          chunk.map((row) => ({
            sql: INSERT_SQL,
            args: [
              row.artDate,
              row.source,
              row.scopeId,
              row.userKey,
              Math.max(0, Math.trunc(row.unionSeconds)),
              row.intervalsJson,
              Math.max(0, Math.trunc(row.netSeconds)),
              row.netIntervalsJson,
              new Date().toISOString(),
            ],
          })),
          "write",
        )
      }
      inserted += unionRows.length
    }
  }

  await client.execute({
    sql: "INSERT INTO initiative_delivery_daily_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    args: [SHEET_USER_TIME_KEY, new Date().toISOString()],
  })

  return { rows: inserted, skippedRun: false }
}
