/**
 * Analytics service — explota los datos de planillas que ya se persisten en
 * cada sync (task_daily_stats + task_sheet_rows) para una vista de gestión:
 * evolución diaria navegable por semana, ritmo por hora (promedio o por
 * fecha) y cobertura de jornada.
 *
 * Todas las consultas son de solo lectura y scoped por task_id.
 */
import { query } from "@/lib/db/query"

// ---------------------------------------------------------------------------
// Tipos de salida
// ---------------------------------------------------------------------------

/** Un día de la serie: totales de la tarea (done) sobre ese día. */
export type DailyPoint = {
  date: string
  doneCount: number
  totalGapSeconds: number
  avgElapsedSeconds: number | null
}

/** Ritmo por hora del día: cuántas tareas arrancan en cada hora (9-17). */
export type HourlyRhythm = {
  hour: number
  starts: number
}

/** Cobertura promedio de jornada por miembro. */
export type CoverageByMember = {
  memberId: string
  memberName: string
  avgStartSeconds: number | null
  avgEndSeconds: number | null
  daysWithCoverage: number
}

/** Cobertura cruda de un día puntual: a qué hora arrancó y finalizó. */
export type DailyCoverage = {
  memberId: string
  memberName: string
  date: string
  startSeconds: number | null
  endSeconds: number | null
}

export type TaskAnalytics = {
  /** Serie por día (result = done): el cliente navega por semanas. */
  daily: DailyPoint[]
  /** Ritmo por hora por fecha: el cliente calcula promedio o elige un día. */
  hourlyByDate: Record<string, HourlyRhythm[]>
  coverage: CoverageByMember[]
  /** Cobertura cruda por día (misma fuente que el promedio). */
  dailyCoverage: DailyCoverage[]
  /** Miembros con cobertura (para leyendas/filtros). */
  memberIds: string[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type DailyStatRow = {
  member_id: string
  date: string
  count: number
  avg_elapsed_seconds: number | null
  total_gap_seconds: number
  coverage_start: string | null
  coverage_end: string | null
}

/** "YYYY-MM-DD HH:MM:SS" → segundos dentro del día; NaN si no parsea. */
function secondsOfDay(timestamp: string | null): number | null {
  if (!timestamp) return null
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!match) return null
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

/**
 * Serie DIARIA desde task_daily_stats (result = done): un punto por fecha
 * con el total de la tarea, gaps y tiempo promedio. El cliente agrupa por
 * semana para navegar lunes-viernes. `memberIds` opcional recorta a los
 * members de una célula (analíticas por célula del supervisor).
 */
async function queryDailySeries(taskId: string, memberIds?: Set<string>): Promise<DailyPoint[]> {
  const rows = await query<DailyStatRow>(
    `SELECT member_id, date, count, avg_elapsed_seconds, total_gap_seconds
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'
     ORDER BY date ASC`,
    [taskId],
  )

  const byDate = new Map<string, DailyPoint>()
  for (const row of rows) {
    if (memberIds && !memberIds.has(row.member_id)) continue
    let point = byDate.get(row.date)
    if (!point) {
      point = { date: row.date, doneCount: 0, totalGapSeconds: 0, avgElapsedSeconds: null }
      byDate.set(row.date, point)
    }
    point.doneCount += row.count
    point.totalGapSeconds += row.total_gap_seconds
    // Promedio simple entre días-miembro (cada fila es un día-miembro).
    const avg = row.avg_elapsed_seconds
    if (avg !== null) {
      point.avgElapsedSeconds = point.avgElapsedSeconds === null ? avg : (point.avgElapsedSeconds + avg) / 2
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/** Histograma de inicios por hora del día (9-17) desde task_sheet_rows. */
const WORK_START_HOUR = 9
const WORK_END_HOUR = 17 // inclusive

async function queryHourlyByDate(taskId: string, memberIds?: Set<string>): Promise<Record<string, HourlyRhythm[]>> {
  const rows = await query<{ member_id: string; date: string; hour: number; starts: number }>(
    `SELECT member_id, date,
            CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
            COUNT(*) AS starts
     FROM task_sheet_rows
     WHERE task_id = ? AND timestamp_start IS NOT NULL
     GROUP BY member_id, date, hour
     ORDER BY date ASC, hour ASC`,
    [taskId],
  )

  const byDate = new Map<string, Map<number, number>>()
  for (const row of rows) {
    if (memberIds && !memberIds.has(row.member_id)) continue
    let byHour = byDate.get(row.date)
    if (!byHour) {
      byHour = new Map()
      byDate.set(row.date, byHour)
    }
    byHour.set(row.hour, (byHour.get(row.hour) ?? 0) + row.starts)
  }

  const result: Record<string, HourlyRhythm[]> = {}
  for (const [date, byHour] of byDate) {
    const series: HourlyRhythm[] = []
    for (let h = WORK_START_HOUR; h <= WORK_END_HOUR; h++) {
      series.push({ hour: h, starts: byHour.get(h) ?? 0 })
    }
    result[date] = series
  }
  return result
}

/** Cobertura promedio (inicio/fin de jornada) por miembro. */
async function queryCoverage(taskId: string, memberNameById: Map<string, string>, memberIds?: Set<string>): Promise<CoverageByMember[]> {
  const rows = await query<{
    member_id: string
    start_sec: number | null
    end_sec: number | null
    days: number
  }>(
    `SELECT member_id,
            AVG(CASE WHEN coverage_start IS NOT NULL
                     THEN CAST(substr(coverage_start, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_start, 15, 2) AS INTEGER) * 60
                     ELSE NULL END) AS start_sec,
            AVG(CASE WHEN coverage_end IS NOT NULL
                     THEN CAST(substr(coverage_end, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_end, 15, 2) AS INTEGER) * 60
                     ELSE NULL END) AS end_sec,
            COUNT(*) AS days
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     GROUP BY member_id
     ORDER BY member_id ASC`,
    [taskId],
  )

  return rows
    .filter((row) => !memberIds || memberIds.has(row.member_id))
    .map((row) => ({
      memberId: row.member_id,
      memberName: memberNameById.get(row.member_id) ?? "Miembro eliminado",
      avgStartSeconds: row.start_sec === null ? null : Math.round(row.start_sec),
      avgEndSeconds: row.end_sec === null ? null : Math.round(row.end_sec),
      daysWithCoverage: row.days,
    }))
}

/** Cobertura cruda día a día: para cada (miembro, fecha) el inicio y fin reales. */
async function queryDailyCoverage(taskId: string, memberNameById: Map<string, string>, memberIds?: Set<string>): Promise<DailyCoverage[]> {
  const rows = await query<{
    member_id: string
    date: string
    coverage_start: string | null
    coverage_end: string | null
  }>(
    `SELECT member_id, date, coverage_start, coverage_end
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     ORDER BY date DESC, member_id ASC`,
    [taskId],
  )
  return rows
    .filter((row) => !memberIds || memberIds.has(row.member_id))
    .map((row) => ({
      memberId: row.member_id,
      memberName: memberNameById.get(row.member_id) ?? "Miembro eliminado",
      date: row.date,
      startSeconds: secondsOfDay(row.coverage_start),
      endSeconds: secondsOfDay(row.coverage_end),
    }))
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Analíticas completas de una tarea con planilla. `members` se usa para
 * resolver nombres de miembro (el mismo mapeo que el detalle de tarea).
 * Acepta el roster GLOBAL (GlobalMember) — la cobertura consulta stats de
 * todas las células de la tarea, así que el roster per-tenant dejaría
 * "Miembro eliminado" para la gente de otros supervisores.
 *
 * `celula` opcional recorta todas las series a los members de esa célula
 * (analíticas por célula — default del supervisor: su propia célula).
 */
export async function getTaskAnalytics(
  taskId: string,
  members: Array<{ id: string; name: string; celula?: string | null }>,
  celula?: string | null,
): Promise<TaskAnalytics> {
  const memberNameById = new Map(members.map((m) => [m.id, m.name]))
  const memberIds = celula ? new Set(members.filter((m) => m.celula === celula).map((m) => m.id)) : undefined
  const [daily, hourlyByDate, coverage, dailyCoverage] = await Promise.all([
    queryDailySeries(taskId, memberIds),
    queryHourlyByDate(taskId, memberIds),
    queryCoverage(taskId, memberNameById, memberIds),
    queryDailyCoverage(taskId, memberNameById, memberIds),
  ])

  const memberIdsWithCoverage = [...new Set(coverage.map((c) => c.memberId))]

  return { daily, hourlyByDate, coverage, dailyCoverage, memberIds: memberIdsWithCoverage }
}

export { secondsOfDay }
