/**
 * Analytics service — explota los datos de planillas que ya se persisten en
 * cada sync (task_daily_stats + task_sheet_rows) para una vista de gestión:
 * evolución semanal, ritmo por hora, cobertura de jornada y tareas colgadas.
 *
 * Todas las consultas son de solo lectura y scoped por task_id.
 */
import { query } from "@/lib/db/query"
import type { Member } from "@/lib/domain"

// ---------------------------------------------------------------------------
// Tipos de salida
// ---------------------------------------------------------------------------

/** Una fila de la serie semanal: done, gaps y tiempo promedio por semana ISO. */
export type WeeklyPoint = {
  week: string
  doneCount: number
  totalGapSeconds: number
  avgElapsedSeconds: number | null
  daysWithData: number
}

/** Ritmo por hora del día: cuántas tareas arrancan en cada hora (0-23). */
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

/** Tarea con tiempo muy por encima del promedio del miembro. */
export type OutlierTask = {
  memberId: string
  memberName: string
  date: string
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number
  memberAvgSeconds: number
}

export type TaskAnalytics = {
  weekly: WeeklyPoint[]
  hourly: HourlyRhythm[]
  coverage: CoverageByMember[]
  outliers: OutlierTask[]
  /** Miembros con al menos una fila con tiempo (para filtros/leyenda). */
  memberIds: string[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type DailyStatRow = {
  date: string
  count: number
  avg_elapsed_seconds: number | null
  total_gap_seconds: number
  coverage_start: string | null
  coverage_end: string | null
}

type SheetRowRow = {
  member_id: string
  date: string
  timestamp_start: string | null
  timestamp_end: string | null
  elapsed_seconds: number | null
}

/** Semana ISO "YYYY-Www" a partir de una fecha YYYY-MM-DD (naive, sin TZ). */
function isoWeek(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  const date = new Date(Date.UTC(y, m - 1, d))
  const dayNum = date.getUTCDay() || 7
  date.setUTCDate(date.getUTCDate() + 4 - dayNum)
  const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1))
  const week = Math.ceil(((date.getTime() - yearStart.getTime()) / 86400000 + 1) / 7)
  return `${date.getUTCFullYear()}-W${String(week).padStart(2, "0")}`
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

/** Serie semanal desde task_daily_stats (result = done, el agregado real). */
async function queryWeekly(taskId: string): Promise<WeeklyPoint[]> {
  const rows = await query<DailyStatRow>(
    `SELECT date, count, avg_elapsed_seconds, total_gap_seconds
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'
     ORDER BY date ASC`,
    [taskId],
  )

  const byWeek = new Map<string, WeeklyPoint>()
  for (const row of rows) {
    const week = isoWeek(row.date)
    let point = byWeek.get(week)
    if (!point) {
      point = { week, doneCount: 0, totalGapSeconds: 0, avgElapsedSeconds: null, daysWithData: 0 }
      byWeek.set(week, point)
    }
    point.doneCount += row.count
    point.totalGapSeconds += row.total_gap_seconds
    point.daysWithData += 1
    // Promedio ponderado por día (cada fila es un día-miembro).
    const avg = row.avg_elapsed_seconds
    if (avg !== null) {
      point.avgElapsedSeconds =
        point.avgElapsedSeconds === null
          ? avg
          : (point.avgElapsedSeconds + avg) / 2
    }
  }
  return [...byWeek.values()].sort((a, b) => a.week.localeCompare(b.week))
}

/** Histograma de inicios por hora del día desde task_sheet_rows. */
async function queryHourlyRhythm(taskId: string): Promise<HourlyRhythm[]> {
  const rows = await query<{ hour: number; starts: number }>(
    `SELECT CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour, COUNT(*) AS starts
     FROM task_sheet_rows
     WHERE task_id = ? AND timestamp_start IS NOT NULL
     GROUP BY hour
     ORDER BY hour ASC`,
    [taskId],
  )
  // Serie completa 0-23 (las horas sin datos quedan en 0 para el gráfico).
  const byHour = new Map(rows.map((r) => [r.hour, r.starts]))
  const result: HourlyRhythm[] = []
  for (let h = 0; h < 24; h++) result.push({ hour: h, starts: byHour.get(h) ?? 0 })
  return result
}

/** Cobertura promedio (inicio/fin de jornada) por miembro. */
async function queryCoverage(taskId: string, memberNameById: Map<string, string>): Promise<CoverageByMember[]> {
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

  return rows.map((row) => ({
    memberId: row.member_id,
    memberName: memberNameById.get(row.member_id) ?? "Miembro eliminado",
    avgStartSeconds: row.start_sec === null ? null : Math.round(row.start_sec),
    avgEndSeconds: row.end_sec === null ? null : Math.round(row.end_sec),
    daysWithCoverage: row.days,
  }))
}

/**
 * Tareas colgadas: filas con elapsed muy por encima del promedio del propio
 * miembro (>= 2x) y con un mínimo absoluto (5 min) para filtrar ruido.
 */
async function queryOutliers(taskId: string, memberNameById: Map<string, string>): Promise<OutlierTask[]> {
  const rows = await query<SheetRowRow>(
    `SELECT member_id, date, timestamp_start, timestamp_end, elapsed_seconds
     FROM task_sheet_rows
     WHERE task_id = ? AND elapsed_seconds IS NOT NULL
     ORDER BY elapsed_seconds DESC`,
    [taskId],
  )

  // Promedio por miembro (solo filas con tiempo).
  const avgByMember = new Map<string, number>()
  const sumByMember = new Map<string, { sum: number; count: number }>()
  for (const row of rows) {
    const acc = sumByMember.get(row.member_id) ?? { sum: 0, count: 0 }
    acc.sum += row.elapsed_seconds!
    acc.count += 1
    sumByMember.set(row.member_id, acc)
  }
  for (const [memberId, acc] of sumByMember) {
    avgByMember.set(memberId, acc.sum / acc.count)
  }

  const MIN_ABSOLUTE_SECONDS = 5 * 60
  const outliers: OutlierTask[] = []
  for (const row of rows) {
    const avg = avgByMember.get(row.member_id)
    if (avg === undefined) continue
    if (row.elapsed_seconds! < MIN_ABSOLUTE_SECONDS) continue
    if (row.elapsed_seconds! < avg * 2) continue
    outliers.push({
      memberId: row.member_id,
      memberName: memberNameById.get(row.member_id) ?? "Miembro eliminado",
      date: row.date,
      timestampStart: row.timestamp_start,
      timestampEnd: row.timestamp_end,
      elapsedSeconds: row.elapsed_seconds!,
      memberAvgSeconds: Math.round(avg),
    })
  }
  return outliers.sort((a, b) => b.elapsedSeconds - a.elapsedSeconds)
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Analytics completas de una tarea con planilla. `members` se usa para
 * resolver nombres de miembro (el mismo mapeo que el detalle de tarea).
 */
export async function getTaskAnalytics(taskId: string, members: Member[]): Promise<TaskAnalytics> {
  const memberNameById = new Map(members.map((m) => [m.id, m.name]))
  const [weekly, hourly, coverage, outliers] = await Promise.all([
    queryWeekly(taskId),
    queryHourlyRhythm(taskId),
    queryCoverage(taskId, memberNameById),
    queryOutliers(taskId, memberNameById),
  ])

  const memberIds = [...new Set([...coverage.map((c) => c.memberId), ...outliers.map((o) => o.memberId)])]

  return { weekly, hourly, coverage, outliers, memberIds }
}

export { secondsOfDay }
