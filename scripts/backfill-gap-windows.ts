/**
 * Backfill de ventanas de bache (gap_windows_json) + totales para las filas
 * 'done' existentes de task_daily_stats.
 *
 * Recalcula los gaps con las MISMAS reglas que el sync (piso global de 10 min,
 * gracia de almuerzo via gapBetweenRows, reuniones via buildBusyIndex) a partir
 * de las task_sheet_rows actuales, y reescribe total_gap_seconds /
 * max_gap_seconds / gap_count / gap_windows_json en cada jornada 'done'.
 *
 * Así la card y el modal del dashboard PM leen el MISMO dato (los stats que
 * persiste el sync por día) y el modal muestra el horario de cada gap. También
 * corrige totales viejos que quedaron congelados de syncs anteriores.
 *
 * Uso:
 *   npx tsx scripts/backfill-gap-windows.ts                          # DB local (file:)
 *   $env:TURSO_DATABASE_URL=... $env:TURSO_AUTH_TOKEN=... npx tsx scripts/backfill-gap-windows.ts
 */
import { getDb } from "@/lib/db/connection"
import { query, mutate } from "@/lib/db/query"
import { BACHE_MIN_SECONDS } from "@/lib/domain/baches"
import { buildBusyIndex, gapBetweenRows, secondsOfDay } from "@/lib/services/task-sheets"

type SheetRow = { member_id: string; date: string; timestamp_start: string; timestamp_end: string }

async function main(): Promise<void> {
  const db = await getDb() // aplica la migración 040 si falta.

  const tasks = await query<{ id: string }>("SELECT id FROM tasks")
  const doneRows = await query<{ task_id: string; member_id: string; date: string }>(
    "SELECT DISTINCT task_id, member_id, date FROM task_daily_stats WHERE result = 'done'",
  )
  const doneKeys = new Set(doneRows.map((r) => `${r.task_id}|${r.member_id}|${r.date}`))

  let updated = 0
  for (const task of tasks) {
    const rows = await query<SheetRow>(
      `SELECT member_id, date, timestamp_start, timestamp_end
       FROM task_sheet_rows WHERE task_id = ?`,
      [task.id],
    )
    if (rows.length === 0) continue

    const busy = await buildBusyIndex(rows.map((r) => ({ memberId: r.member_id, date: r.date })))
    // Piso ÚNICO de 10 min (R1.3, rework-baches): el umbral legacy por tarea ya
    // no eleva el piso — mismo conjunto de baches que el overview.
    const threshold = BACHE_MIN_SECONDS

    const byKey = new Map<string, SheetRow[]>()
    for (const row of rows) {
      const key = `${row.member_id}|${row.date}`
      const arr = byKey.get(key)
      if (arr) arr.push(row)
      else byKey.set(key, [row])
    }

    for (const [key, groupRows] of byKey) {
      const [memberId, date] = key.split("|")
      if (!doneKeys.has(`${task.id}|${memberId}|${date}`)) continue

      const timed = groupRows.filter((r) => r.timestamp_start && r.timestamp_end)
      if (timed.length < 2) continue
      timed.sort((a, b) =>
        a.timestamp_start < b.timestamp_start ? -1 : a.timestamp_start > b.timestamp_start ? 1 : 0,
      )

      const busyOfDay = busy.get(`${memberId}|${date}`)
      let totalGap = 0
      let maxGap = 0
      let gapCount = 0
      const gaps: Array<{ from: string; to: string; seconds: number }> = []
      for (let i = 1; i < timed.length; i++) {
        const prev = timed[i - 1]
        const curr = timed[i]
        const gapSec = gapBetweenRows(prev.timestamp_end, curr.timestamp_start, curr.timestamp_end, busyOfDay)
        if (Number.isNaN(gapSec) || gapSec < threshold) continue
        totalGap += gapSec
        if (gapSec > maxGap) maxGap = gapSec
        gapCount += 1
        const to =
          secondsOfDay(curr.timestamp_start) > secondsOfDay(prev.timestamp_end)
            ? curr.timestamp_start
            : curr.timestamp_end
        gaps.push({ from: prev.timestamp_end, to, seconds: gapSec })
      }

      await mutate(
        `UPDATE task_daily_stats
         SET total_gap_seconds = ?, max_gap_seconds = ?, gap_count = ?, gap_windows_json = ?
         WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'`,
        [totalGap, maxGap, gapCount, JSON.stringify(gaps), task.id, memberId, date],
      )
      updated += 1
    }
  }

  console.log(`[backfill] ${updated} jornadas 'done' actualizadas con ventanas de bache.`)

  // Recompute de counts: la limpieza de duplicados cambió la cantidad de filas.
  // Mismas reglas que el sync: cada fila de result cuenta su propio result; el
  // agregado 'done' cuenta TODAS las filas del (member, date) (dateTotals).
  let countsUpdated = 0
  const statRows = await query<{ task_id: string; member_id: string; date: string; result: string }>(
    "SELECT task_id, member_id, date, result FROM task_daily_stats",
  )
  for (const s of statRows) {
    if (s.result === "done") {
      await mutate(
        `UPDATE task_daily_stats SET count = (
           SELECT COUNT(*) FROM task_sheet_rows
           WHERE task_id = ? AND member_id = ? AND date = ?
         ) WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'`,
        [s.task_id, s.member_id, s.date, s.task_id, s.member_id, s.date],
      )
    } else {
      await mutate(
        `UPDATE task_daily_stats SET count = (
           SELECT COUNT(*) FROM task_sheet_rows
           WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?
         ) WHERE task_id = ? AND member_id = ? AND date = ? AND result = ?`,
        [s.task_id, s.member_id, s.date, s.result, s.task_id, s.member_id, s.date, s.result],
      )
    }
    countsUpdated += 1
  }
  console.log(`[backfill] ${countsUpdated} stats con count recalculado.`)

  await db.close()
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
