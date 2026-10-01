/**
 * Pure domain types — hojas de Google Sheets vinculadas a tareas.
 *
 * Una tarea puede tener una hoja pública: el server baja el CSV
 * periódicamente, traduce los usuarios a miembros (task_sheet_members) y
 * agrega conteos diarios por resultado (task_daily_stats). Los objetivos de
 * hoja miden tareas 'done' por miembro dentro de un período.
 */

import { SHEET_GOAL_TYPES, SHEET_RESULTS, type SheetGoalType, type SheetResult } from "@/lib/db/schema"
// `seguimiento.ts` solo nos importa como TIPO (`TaskWindow`), así que no hay
// ciclo de runtime: acá importamos los helpers puros del walk de pausas.
import { netTaskSeconds, parseSheetRangeMs } from "@/lib/domain/seguimiento"

export type { SheetGoalType, SheetResult }
export { SHEET_GOAL_TYPES, SHEET_RESULTS }

export const SHEET_RESULT_LABELS: Record<SheetResult, string> = {
  done: "Hechas",
  found: "Found",
  hard_match: "Hard match",
  soft_match: "Soft match",
  not_found: "Not found",
  no_match: "No match",
  other: "Otros",
}

export const SHEET_GOAL_TYPES_LABELS: Record<SheetGoalType, string> = {
  daily: "Diario",
  weekly: "Semanal",
  monthly: "Mensual",
}

/** Vínculo miembro ↔ usuario en la planilla (ej: miembro Eduardo → ext_cardedua). */
export type TaskSheetMember = {
  taskId: string
  memberId: string
  sheetUser: string
}

export type TaskDayStat = {
  taskId: string
  memberId: string
  /** ISO date (YYYY-MM-DD) — la columna FECHA de la planilla. */
  date: string
  result: SheetResult
  count: number
  /** Elapsed-time metrics (seconds). Only present when rows_with_elapsed > 0. */
  avgElapsedSeconds?: number
  minElapsedSeconds?: number
  maxElapsedSeconds?: number
  rowsWithElapsed?: number
  /** Gap (free time) metrics. Only present on result="done" rows with gap_count > 0. */
  totalGapSeconds?: number
  maxGapSeconds?: number
  gapCount?: number
  coverageStart?: string
  coverageEnd?: string
}

/** Un gap individual: ventana de tiempo sin tareas entre dos filas. */
export type TaskGapDetail = {
  /** Fin de la tarea anterior — donde empieza el tiempo libre ("YYYY-MM-DD HH:MM:SS"). */
  from: string
  /** Inicio de la tarea siguiente — donde termina el tiempo libre. */
  to: string
  /** Duración del gap en segundos. */
  seconds: number
  /**
   * Cambio de iniciativa (2026-09-16, hacia adelante): nombres display de las
   * OTRAS tareas/iniciativas que cubren este hueco (la persona trabajó ahí, así
   * que NO es inactividad). Solo lo setea el writer de planilla sobre las
   * fechas re-sincronizadas; ausente = como siempre (no se inventa).
   */
  coveredBy?: string[]
}

/** Una ventana de trabajo individual (task block con timestamps). */
export type TaskWindow = {
  /** "YYYY-MM-DD HH:MM:SS" */
  start: string
  /** "YYYY-MM-DD HH:MM:SS" */
  end: string
}

/** ¿Hueco cubierto por otra iniciativa (cambio, no es bache)? */
export function isCoveredGapDetail(gap: Pick<TaskGapDetail, "coveredBy">): boolean {
  return (gap.coveredBy?.length ?? 0) > 0
}

/**
 * Ventanas que siguen siendo bache (cubiertas afuera): la misma cuenta neta
 * del overview (`netCount` sin justificados — el detalle de planilla no
 * netea justificados en el header por diseño).
 */
export function countPendingGapDetails(
  gaps: ReadonlyArray<Pick<TaskGapDetail, "coveredBy" | "seconds">>,
): number {
  return gaps.filter((gap) => !isCoveredGapDetail(gap)).length
}

/**
 * Trabajo aportado por UNA fila de planilla (baches-overtime-in-tarea
 * 2026-09-30): `min(net, M)`, NUNCA la duración cruda. `net` es la duración
 * NETA de pausas (almuerzo + breaks) vía `netTaskSeconds`: una fila que cruza
 * el break NO atribuye el tramo de pausa como trabajo. El remanente `net − M`
 * es el cortito/bache de la fila y tampoco cuenta como trabajo (una fila de
 * 110 min netos = 3 min de trabajo (M=180) + 107 min de bache). Sin `M`
 * explícito (callers sin tolerancia de tarea) el aporte es el net completo.
 */
export function calcRowWorkSeconds(window: Pick<TaskWindow, "start" | "end">, maxToleranceSeconds?: number | null): number {
  const range = parseSheetRangeMs(window.start, window.end)
  if (!range) return 0
  const net = netTaskSeconds(range.startMs, range.endMs)
  const tolerance =
    Number.isFinite(maxToleranceSeconds as number) && (maxToleranceSeconds as number) > 0
      ? (maxToleranceSeconds as number)
      : null
  return tolerance === null ? net : Math.min(net, tolerance)
}

/**
 * Intensidad de trabajo de un día: porcentaje de segundos de trabajo
 * (suma de ventanas) sobre el total con pausas (trabajo + gap). Es PURA y
 * compartida: el server la precalcula por (miembro, día) para no embarcar
 * todas las ventanas de la planilla en el payload, y la timeline del
 * cliente usa las ventanas reales traídas bajo demanda.
 *
 * `maxToleranceSeconds` (baches-overtime-in-tarea 2026-09-30, opcional): con M
 * cada ventana aporta `min(net, M)` (`calcRowWorkSeconds`) — el intra
 * exceso/bache deja de contar como trabajo. Ausente = net completo.
 */
export function calcIntensity(
  windows: TaskWindow[],
  totalGapSeconds: number,
  maxToleranceSeconds?: number | null,
): number {
  const workSeconds = windows.reduce((sum, w) => sum + calcRowWorkSeconds(w, maxToleranceSeconds), 0)
  const total = workSeconds + totalGapSeconds
  if (total === 0) return 100
  return Math.round((workSeconds / total) * 100)
}

/** Individual CSV row imported from a sheet task — preserves import order. */
export type TaskSheetRow = {
  id: number
  taskId: string
  memberId: string
  date: string
  result: SheetResult
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number | null
  sortOrder: number
  /** Decisiones de la planilla 1688: Detail crudo y atributos elegidos. */
  detailJson?: string | null
  offeringAttValorDecision?: string | null
  rivalAttValorDecision?: string | null
  /**
   * GLOBAL_USER_PRODUCT_ID del CSV (migración 057). NULL en filas previas o
   * planillas sin la columna. Dedupe de duplicados del origen: mismo
   * (task, member, date, product_id) → se ignora la segunda copia.
   */
  productId?: string | null
}

/**
 * Narrow read projection of `task_sheet_rows` for the gap/coverage render
 * path: the fields `buildGapDetails` and the cross-task coverage map actually
 * consume, plus `productId` for product-aware dedupe (baches-overtime-in-tarea
 * 2026-09-30: same product + identical start/end counts once; empty/null
 * product falls back to span-only). It is a structural subset of
 * `TaskSheetRow`, so every consumer keeps working unchanged while the SQL stops
 * materializing the wide payload nobody reads (read-audit 2026-09-28).
 */
export type TaskSheetRowSpan = Pick<TaskSheetRow, "memberId" | "date" | "timestampStart" | "timestampEnd"> & {
  productId?: string | null
}

/** Same projection plus `taskId`, for batched cross-task reads. */
export type TaskSheetRowSpanWithTask = TaskSheetRowSpan & { taskId: string }

export type TaskGoal = {
  id: string
  userId: string
  taskId: string
  name: string
  /** Meta diaria/semanal/mensual POR USUARIO. */
  target: number
  type: SheetGoalType
  status: "active" | "archived"
  /** Members this goal applies to. Empty array = all mapped members. */
  memberIds: string[]
  /**
   * Período snapshot (rollover diario): el día archivado conserva su rango
   * fijo; los objetivos creados por rollover nacen con startDate = endDate =
   * hoy. Null en objetivos pre-migración 023 (usan ancla dinámica).
   */
  startDate: string | null
  endDate: string | null
  createdAt: string
}
