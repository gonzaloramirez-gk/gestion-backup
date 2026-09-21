/**
 * Remediation de filas duplicadas del ORIGEN (spec 2026-09-07).
 *
 * La planilla M6 exporta CADA fila física DOS veces (mismo
 * GLOBAL_USER_PRODUCT_ID, misma ventana; difieren solo en posición). El
 * sistema importaba ambas copias y los baches intra-tarea se duplicaban.
 *
 * Este script:
 *   1. Borra las copias extra de la fecha objetivo (default: HOY ART) —
 *      conserva UNA fila por grupo de contenido completo (mismo task, member,
 *      date, result, timestamps, elapsed, detail/offering/rival). NO toca
 *      días viejos (el usuario confirmó: lo viejo no importa).
 *   2. Recalcula stats/gaps/ventanas de las tareas afectadas desde la BD
 *      acumulada (syncTaskSheet con forceRecomputeDates: no depende de que el
 *      CSV traiga filas "nuevas", y el dedupe por producto del sync evita que
 *      la copia vuelva a entrar).
 *
 * Uso (requiere TURSO_DATABASE_URL + TURSO_AUTH_TOKEN, igual que el worker):
 *   npx tsx scripts/remediate-dup-rows.ts            # hoy ART
 *   npx tsx scripts/remediate-dup-rows.ts --date=2026-09-07
 *
 * Seguridad: antes de borrar muestra el conteo por tarea y pide confirmación
 * (--yes lo salta). Verificado en la copia local: los grupos duplicados de la
 * fecha son 100% de M6 y ninguno tiene firmas de Price Validation.
 */
import { query, mutate } from "../lib/db/query"
import { getDb } from "../lib/db/connection"
import { recomputeHourlyStartsForDates } from "../lib/db/repos/task-sheets"
import { syncTaskSheet } from "../lib/services/task-sheets"
import { toArgDate } from "../lib/domain/date"

const DATE_ARG = process.argv.find((a) => a.startsWith("--date="))?.slice("--date=".length)
const YES = process.argv.includes("--yes")
/** Solo recompute de stats (sin borrar): para re-correr con un fix de cálculo. */
const RECOMPUTE_ONLY = process.argv.includes("--recompute-only")
const targetDate = DATE_ARG ?? toArgDate(new Date().toISOString())

async function main(): Promise<void> {
  if (process.env.TURSO_DATABASE_URL && !process.env.TURSO_AUTH_TOKEN) {
    console.error("[remediate] Falta TURSO_AUTH_TOKEN.")
    process.exit(1)
  }
  if (!process.env.TURSO_DATABASE_URL) {
    console.warn("[remediate] Sin TURSO_DATABASE_URL: opera sobre la BD LOCAL (data/tracker.db).")
  }
  await getDb()

  const groups = await query<{ task_id: string; title: string; groups: number; extra_rows: number }>(
    `SELECT d.task_id, t.title, COUNT(*) AS groups, SUM(c - 1) AS extra_rows FROM (
       SELECT task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds,
              detail_json, offering_att_valor_decision, rival_att_valor_decision, COUNT(*) AS c
       FROM task_sheet_rows
       WHERE date = ?
       GROUP BY task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds,
                detail_json, offering_att_valor_decision, rival_att_valor_decision
       HAVING c > 1
     ) d JOIN tasks t ON t.id = d.task_id
     GROUP BY d.task_id
     ORDER BY extra_rows DESC`,
    [targetDate],
  )

  if (groups.length === 0 && !RECOMPUTE_ONLY) {
    console.log(`[remediate] ${targetDate}: sin grupos duplicados. Nada que hacer.`)
    process.exit(0)
  }

  console.log(`[remediate] ${targetDate}: ${groups.length} tarea(s) con duplicados:`)
  for (const g of groups) {
    console.log(`  - ${g.title}: ${g.groups} grupos, ${g.extra_rows} filas extra`)
  }

  if (!YES) {
    console.log("[remediate] Confirmá con --yes para borrar y recalcular (solo la fecha indicada).")
    process.exit(1)
  }

  // Modo recompute-only: sin borrar nada — recalcula todas las tareas con
  // filas de la fecha (para re-correr con un fix de cálculo). No requiere
  // que existan duplicados.
  if (RECOMPUTE_ONLY) {
    const tasksWithRows = await query<{ task_id: string }>(
      "SELECT DISTINCT task_id FROM task_sheet_rows WHERE date = ?",
      [targetDate],
    )
    console.log(`[remediate] recompute-only: ${tasksWithRows.length} tarea(s) con filas en ${targetDate}`)
    for (const { task_id } of tasksWithRows) {
      try {
        await syncTaskSheet(task_id, { forceRecomputeDates: [targetDate] })
        console.log(`[remediate] stats recalculadas: ${task_id}`)
      } catch (error) {
        console.error(`[remediate] falló recompute de ${task_id}:`, error instanceof Error ? error.message : error)
      }
    }
    console.log("[remediate] listo.")
    process.exit(0)
  }

  // 1. Borrar las copias extra (conservar MIN(id) por grupo de contenido).
  const deleted = await mutate(
    `DELETE FROM task_sheet_rows
     WHERE date = ? AND id NOT IN (
       SELECT MIN(id) FROM task_sheet_rows WHERE date = ?
       GROUP BY task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds,
                detail_json, offering_att_valor_decision, rival_att_valor_decision
     )`,
    [targetDate, targetDate],
  )
  console.log(`[remediate] filas borradas: ${deleted}`)

  // Keep the hourly aggregate in sync: the deleted copies changed the
  // histogram of the target date, so rebuild those (task, date) buckets from
  // the surviving rows before the stats recompute below.
  for (const g of groups) {
    try {
      await recomputeHourlyStartsForDates(g.task_id, [targetDate])
    } catch (error) {
      console.error(
        `[remediate] falló recompute hourly de ${g.title}:`,
        error instanceof Error ? error.message : error,
      )
    }
  }

  // 2. Recompute de stats/gaps de cada tarea afectada (desde la BD acumulada;
  //    el dedupe por producto del sync evita que la copia vuelva).
  for (const g of groups) {
    try {
      await syncTaskSheet(g.task_id, { forceRecomputeDates: [targetDate] })
      console.log(`[remediate] stats recalculadas: ${g.title}`)
    } catch (error) {
      console.error(`[remediate] falló recompute de ${g.title}:`, error instanceof Error ? error.message : error)
    }
  }

  console.log("[remediate] listo.")
}

main().catch((error) => {
  console.error("[remediate] fatal:", error)
  process.exit(1)
})