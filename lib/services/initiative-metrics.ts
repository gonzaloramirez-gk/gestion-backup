/**
 * Métricas por iniciativa/usuario (rework-baches T6.1–T6.3, capability
 * `initiative-user-metrics`).
 *
 * PROMEDIOS SOBRE HISTÓRICO COMPLETO (O3) desde AGREGADOS DIARIOS — nunca
 * escaneando filas crudas:
 * - Supabase: `initiative_delivery_daily` (077: done_count + sum_duration) y
 *   `initiative_daily_gap_stats` (084: bache diario).
 * - Planilla: `task_daily_stats` con `result = 'done'` (M2.2).
 *
 * El worker las recomputa ENTERAS por iniciativa en UN batch por sync (M1.1)
 * y las vistas las leen persistidas (M1.3: cero agregación al vuelo). Los
 * promedios se derivan de totales, así que re-correr con los mismos datos da
 * el mismo resultado (M3.1) y una fila faltante degrada sin romper el render
 * (M3.3).
 *
 * `initiativeId` es el schema_id de Supabase o la clave unificada de la tarea
 * (`sheets:<taskId>`), espejo del namespace de /seguimiento.
 */
import type { InitiativeDailyGapStatsRow, InitiativeDeliveryDailyRow } from "@/lib/db/schema"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import type { Task } from "@/lib/domain"
import {
  listDeliveryDailyForSchema,
  listInitiativeDailyGapStats,
} from "@/lib/db/repos/initiatives-switch"
import { listDoneStatsByTask, type TaskDoneStatRow } from "@/lib/db/repos/task-sheets-switch"
import {
  replaceInitiativeUserMetrics,
  type UpsertInitiativeUserMetricInput,
} from "@/lib/db/repos/initiative-metrics-switch"

/** Acumulador por usuario (mismo shape para ambas fuentes). */
type UserAcc = {
  tasksDone: number
  sumTaskSeconds: number
  bacheSeconds: number
  /** Días con bache > 0 (denominador del promedio de bache). */
  bacheDays: Set<string>
}

function emptyAcc(): UserAcc {
  return { tasksDone: 0, sumTaskSeconds: 0, bacheSeconds: 0, bacheDays: new Set() }
}

/** Promedio seguro (0 con denominador 0 — M3.3 no rompe con datos faltantes). */
function safeAvg(total: number, divisor: number): number {
  return divisor > 0 ? total / divisor : 0
}

function toInputs(acc: Map<string, UserAcc>, source: "sheet" | "supabase"): UpsertInitiativeUserMetricInput[] {
  return [...acc.entries()]
    .map(([userKey, entry]) => ({
      userKey,
      source,
      tasksDone: entry.tasksDone,
      sumTaskSeconds: entry.sumTaskSeconds,
      avgTaskSeconds: safeAvg(entry.sumTaskSeconds, entry.tasksDone),
      bacheSeconds: entry.bacheSeconds,
      bacheDays: entry.bacheDays.size,
      avgBacheSeconds: safeAvg(entry.bacheSeconds, entry.bacheDays.size),
    }))
    .sort((a, b) => a.userKey.localeCompare(b.userKey))
}

/**
 * Métricas de una iniciativa Supabase a partir de los agregados diarios
 * (tasks done + tiempo desde 077; bache desde 084). Puro y testeable.
 */
export function computeSupabaseUserMetrics(
  daily: readonly InitiativeDeliveryDailyRow[],
  gapStats: readonly InitiativeDailyGapStatsRow[],
): UpsertInitiativeUserMetricInput[] {
  const acc = new Map<string, UserAcc>()
  for (const row of daily) {
    const entry = acc.get(row.rpc_username) ?? emptyAcc()
    entry.tasksDone += Number(row.done_count)
    entry.sumTaskSeconds += Number(row.sum_duration)
    acc.set(row.rpc_username, entry)
  }
  for (const row of gapStats) {
    const entry = acc.get(row.rpc_username) ?? emptyAcc()
    const bache = Number(row.bache_seconds)
    entry.bacheSeconds += bache
    if (bache > 0) entry.bacheDays.add(row.art_date)
    acc.set(row.rpc_username, entry)
  }
  return toInputs(acc, "supabase")
}

/**
 * Métricas de una tarea de planilla desde `task_daily_stats` (`result = 'done'`
 * únicamente, M2.2). El tiempo total sale de `avg_elapsed_seconds ×
 * rows_with_elapsed` (los agregados no guardan la suma); el promedio por tarea
 * divide por las tareas hechas. Puro y testeable.
 */
export function computeSheetUserMetrics(
  stats: readonly TaskDoneStatRow[],
): UpsertInitiativeUserMetricInput[] {
  const acc = new Map<string, UserAcc>()
  for (const stat of stats) {
    const entry = acc.get(stat.member_id) ?? emptyAcc()
    entry.tasksDone += stat.count
    if (stat.avg_elapsed_seconds !== null && stat.rows_with_elapsed > 0) {
      entry.sumTaskSeconds += Math.round(stat.avg_elapsed_seconds * stat.rows_with_elapsed)
    }
    entry.bacheSeconds += stat.total_gap_seconds
    if (stat.total_gap_seconds > 0) entry.bacheDays.add(stat.date)
    acc.set(stat.member_id, entry)
  }
  return toInputs(acc, "sheet")
}

/**
 * Recomputa y persiste las métricas de UNA iniciativa Supabase (M1.1: 1 batch
 * por sync). Lee los agregados diarios de la iniciativa y reemplaza sus filas.
 * Devuelve la cantidad de filas persistidas.
 */
export async function refreshInitiativeMetrics(schemaId: string): Promise<number> {
  const [daily, gapStats] = await Promise.all([
    listDeliveryDailyForSchema(schemaId),
    listInitiativeDailyGapStats(schemaId),
  ])
  const inputs = computeSupabaseUserMetrics(daily, gapStats)
  await replaceInitiativeUserMetrics(schemaId, inputs)
  return inputs.length
}

/**
 * Recomputa y persiste las métricas de planilla de UNA tarea (T6.4 / O4): el
 * writer (`recomputeTaskSheetDates`) es el único punto de stats (CSV,
 * push/ingest, recompute por reuniones), así que las métricas se refrescan ahí
 * y la vista las lee persistidas. Devuelve la cantidad de filas persistidas.
 */
export async function refreshSheetInitiativeMetrics(task: Task): Promise<number> {
  const stats = await listDoneStatsByTask(task.id)
  const inputs = computeSheetUserMetrics(stats)
  await replaceInitiativeUserMetrics(sheetInitiativeKey(task.id), inputs)
  return inputs.length
}
