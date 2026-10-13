/**
 * Sheet aggregated report assembly (paridad planilla/plataforma, rework-baches
 * 2026-09-24) — server-only.
 *
 * `getSheetRangeReport` turns ONE `getTaskSheetView` result (same fetch as the
 * sheet detail, plus the range justifications/holidays) into a
 * `SupervisorRangeReport` via the pure `buildSheetRangeReport` fold — so the
 * sheet view mounts the SAME `SeguimientoRangeReport` component as platform
 * with the SAME shared math, and no parallel fetch breaks the streaming
 * (everything resolves inside the sheet `<Suspense>` section).
 *
 * Returns null without scoped rows (`reportRows` only exists on the scoped
 * branch, i.e. ranges <= 7 days): large ranges stay detail-only.
 */

import { getActiveExcessForRange, getActiveForRange } from "@/lib/db/repos/gap-justifications-switch"
import { buildJustifiedMinutesMap, type JustifiedGapRef } from "@/lib/domain/gap-justification-keys"
import { computeSheetInitiativeDayHeader, type InitiativeDayHeader } from "@/lib/domain/initiative-day-header"
import type { InitiativeHourlyTasks } from "@/lib/domain/initiative-hourly-tasks"
import type { MeetingWindowMs } from "@/lib/domain/baches"
import { artDateMidnightMs } from "@/lib/domain/seguimiento"
import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report"
import { getHolidaysByRange } from "@/lib/db/repos/holidays-switch"
import type { SupervisorRangeReport } from "@/lib/services/seguimiento"
import {
  buildBusyIndex,
  createSheetReadContext,
  getTaskSheetReportBusy,
  type SheetReadContext,
  buildTaskWindows,
  getTaskSheetView,
  scopedSheetRangeDates,
  type SheetViewer,
  type TaskSheetView,
} from "@/lib/services/task-sheets"

export async function getSheetRangeReport(args: {
  detail: TaskSheetView
  desde: string
  hasta: string
  readContext?: SheetReadContext
}): Promise<SupervisorRangeReport | null> {
  const { detail, desde, hasta } = args
  const rows = detail.reportRows
  if (!rows || !detail.task.sheetUrl) return null
  const visibleIds = new Set(detail.members.map((member) => member.memberId))

  // Reuniones de Calendar del rango (paridad con el modal/stats de planilla):
  // `buildBusyIndex` resuelve member→person y trae las reuniones en UNA query
  // (mismo helper que la plataforma y el detalle de planilla). Se convierten a
  // ms UTC por día para la timeline unificada.
  const rawBusy = getTaskSheetReportBusy(detail) ?? await buildBusyIndex(rows)
  const busyByMemberDate = new Map<string, MeetingWindowMs[]>()
  for (const [key, list] of rawBusy) {
    const date = key.slice(key.indexOf("|") + 1)
    const midnight = artDateMidnightMs(date)
    if (midnight === null) continue
    busyByMemberDate.set(
      key,
      list.map((b) => ({ fromMs: midnight + b.startSec * 1000, toMs: midnight + b.endSec * 1000 })),
    )
  }

  const loadAnnotations = () => Promise.all([
    getActiveForRange(desde, hasta),
    getActiveExcessForRange(desde, hasta),
    getHolidaysByRange(desde, hasta),
  ])
  const [windowRows, excessRows, holidays] = await (args.readContext
    ? args.readContext.read(`annotations:${desde}:${hasta}`, loadAnnotations)
    : loadAnnotations())

  const windowRefs: JustifiedGapRef[] = []
  for (const row of windowRows) {
    if (row.anchorKind !== "window" || row.taskId !== detail.task.id || !visibleIds.has(row.memberId)) continue
    windowRefs.push({ date: row.gapDate, from: row.windowFrom, to: row.windowTo, minutes: row.minutes })
  }
  const windowJustified = buildJustifiedMinutesMap(windowRefs)

  const excessJustified = new Map<string, number>()
  for (const row of excessRows) {
    if (row.anchorKind !== "excess" || row.taskId !== detail.task.id) continue
    if (!row.memberId || !visibleIds.has(row.memberId)) continue
    if (!row.excessDate || !row.excessPeriod || row.excessDate < desde || row.excessDate > hasta) continue
    const key = `${row.memberId}|${row.taskId}|${row.excessDate}|${row.excessPeriod}`
    excessJustified.set(key, (excessJustified.get(key) ?? 0) + Math.max(0, Math.round(row.minutes)))
  }

  const doneByMemberDate = new Map<string, Map<string, number>>()
  for (const [memberId, byDate] of detail.stats) {
    for (const [date, day] of byDate) {
      const done = day.done ?? 0
      if (done <= 0) continue
      let byDateOut = doneByMemberDate.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        doneByMemberDate.set(memberId, byDateOut)
      }
      byDateOut.set(date, done)
    }
  }

  const elapsedByMemberDate = new Map<string, Map<string, { avgSeconds: number; rows: number }>>()
  for (const [memberId, byDate] of detail.elapsed) {
    for (const [date, day] of byDate) {
      if (!(day.rowsWithElapsed > 0)) continue
      let byDateOut = elapsedByMemberDate.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        elapsedByMemberDate.set(memberId, byDateOut)
      }
      byDateOut.set(date, { avgSeconds: day.avgElapsedSeconds, rows: day.rowsWithElapsed })
    }
  }

  const ultimaByMemberDate = new Map<string, Map<string, string>>()
  for (const row of rows) {
    if (!row.timestampEnd || !visibleIds.has(row.memberId)) continue
    let byDate = ultimaByMemberDate.get(row.memberId)
    if (!byDate) {
      byDate = new Map()
      ultimaByMemberDate.set(row.memberId, byDate)
    }
    const current = byDate.get(row.date)
    if (!current || row.timestampEnd > current) byDate.set(row.date, row.timestampEnd)
  }

  // Conteos de macheo por (miembro, fecha) desde la matriz `stats` YA cargada
  // de `getTaskSheetView` (0 queries nuevas): hard_match / soft_match /
  // not_found del día. Solo se setean cuando hay algún conteo > 0 para no
  // inflar el payload de miembros sin resultados de macheo.
  const matchByMemberDate = new Map<string, Map<string, { hardMatch: number; softMatch: number; notFound: number }>>()
  for (const [memberId, byDate] of detail.stats) {
    if (!visibleIds.has(memberId)) continue
    for (const [date, day] of byDate) {
      const hardMatch = day.hard_match ?? 0
      const softMatch = day.soft_match ?? 0
      const notFound = day.not_found ?? 0
      if (hardMatch <= 0 && softMatch <= 0 && notFound <= 0) continue
      let byDateOut = matchByMemberDate.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        matchByMemberDate.set(memberId, byDateOut)
      }
      byDateOut.set(date, { hardMatch, softMatch, notFound })
    }
  }

  // Conteos canónicos de pausas (mismo fold que el header de planilla, parte 2):
  // viajan al reporte para que la timeline muestre los MISMOS números que las
  // filas/stats — el cliente no re-cuenta nada.
  const pauseCountsByMemberDate = new Map<
    string,
    Map<string, { count: number; excessCount: number; bacheCount: number }>
  >()
  for (const [memberId, byDate] of detail.pauseTotals ?? []) {
    if (!visibleIds.has(memberId)) continue
    const out = new Map<string, { count: number; excessCount: number; bacheCount: number }>()
    for (const [date, totals] of byDate) {
      out.set(date, { count: totals.count, excessCount: totals.excessCount, bacheCount: totals.bacheCount })
    }
    if (out.size > 0) pauseCountsByMemberDate.set(memberId, out)
  }

  const source: SheetReportSource = {
    taskId: detail.task.id,
    taskTitle: detail.task.title,
    maxToleranceSeconds: detail.task.maxGapToleranceSeconds,
    members: detail.members.map((member) => ({ memberId: member.memberId, memberName: member.memberName, celula: member.celula ?? null, picture: member.picture ?? null })),
    doneByMemberDate,
    elapsedByMemberDate,
    ultimaByMemberDate,
    windowsByMemberDate: buildTaskWindows(rows),
    ...(busyByMemberDate.size > 0 ? { busyByMemberDate } : null),
    ...(detail.reportCoverage && detail.reportCoverage.size > 0 ? { coverageByMemberDate: detail.reportCoverage } : null),
    bachesByMemberDate: detail.bacheWindows ?? new Map(),
    excessByMemberDate: detail.excessBuckets ?? new Map(),
    windowJustified,
    excessJustified,
    ...(pauseCountsByMemberDate.size > 0 ? { pauseCountsByMemberDate } : null),
    matchByMemberDate,
    holidays: new Map(holidays.map((h) => [h.date, h.name])),
    desde,
    hasta,
  }
  return buildSheetRangeReport(source)
}

/**
 * Encabezado "Promedio del día" de planilla con alcance GLOBAL (2026-09-24):
 * TODOS los usuarios de TODAS las células que trabajaron ese día en la
 * iniciativa, sin filtro de célula. La vista scoped (Día en línea, Focos)
 * sigue con la célula vista — solo el encabezado es global.
 *
 * Lectura extra acotada solo para el header (rango chico ≤ 7 días, mismos
 * índices que la vista): trae la vista SIN filtro de célula y la pliega con
 * la MISMA capa canónica (`getSheetRangeReport` + `computeInitiativeDayHeader`).
 * El supervisor levanta además su restricción de roster propio
 * (`globalRoster`) para el header; la PM ya ve todo sin célula.
 *
 * Retorna null cuando el fetch extra es innecesario (la vista scoped YA es
 * global: shipping unificado, rango grande unscoped, o PM sin célula) o
 * cuando falla (best-effort: el caller usa la derivación scoped como
 * fallback y la vista nunca rompe). Con movimiento global vacío retorna un
 * header vacío (el caller pinta ceros/"sin datos").
 *
 * Devuelve TAMBIÉN el `hourlyTasks` del MISMO pliegue global (2026-09-25): el
 * gráfico por franja reusa este fetch ya existente para que "promedio
 * iniciativa" y las series por célula cubran la iniciativa entera aunque la
 * vista esté acotada a una célula (0 queries nuevas).
 */
export type SheetGlobalHeaderResult = {
  headers: Record<string, InitiativeDayHeader>
  hourlyTasks: InitiativeHourlyTasks | undefined
}

export async function getSheetGlobalDayHeaders(args: {
  viewer: SheetViewer
  taskId: string
  desde: string
  hasta: string
  /** Célula usada en la vista scoped (null = sin filtro). */
  scopedCelula: string | null
  isShipping?: boolean
  readContext?: SheetReadContext
}): Promise<SheetGlobalHeaderResult | null> {
  const { viewer, taskId, desde, hasta, scopedCelula, isShipping = false } = args
  // La vista scoped ya es global: sin fetch extra.
  if (isShipping) return null
  if (scopedSheetRangeDates(desde, hasta) === null) return null
  if (!scopedCelula && viewer.role !== "supervisor") return null
  try {
    const globalDetail = await getTaskSheetView(viewer, taskId, null, {
      desde,
      hasta,
      readContext: args.readContext,
      ...(viewer.role === "supervisor" ? { globalRoster: true } : null),
    })
    const globalRange = await getSheetRangeReport({ detail: globalDetail, desde, hasta, readContext: args.readContext })
    if (!globalRange) return { headers: {}, hourlyTasks: undefined }
    const headers: Record<string, InitiativeDayHeader> = {}
    for (const day of globalRange.days) {
      // Día = misma capa canónica de siempre; los tramos (mañana/tarde) se
      // derivan de las timelines YA cargadas del MISMO pliegue (0 queries).
      headers[day.artDate] = computeSheetInitiativeDayHeader(day)
    }
    return { headers, hourlyTasks: globalRange.hourlyTasks }
  } catch (err) {
    console.warn(`[sheet-range-report] global day headers fallback task=${taskId}:`, err)
    return null
  }
}


/** Same independent canonical folds; only their immutable inputs are shared. */
export async function getSheetSeguimientoReport(args: {
  viewer: SheetViewer
  taskId: string
  celula: string | null
  desde: string
  hasta: string
  isShipping?: boolean
}): Promise<{ detail: TaskSheetView; range: SupervisorRangeReport | null; globalReport: SheetGlobalHeaderResult | null }> {
  const { viewer, taskId, celula, desde, hasta, isShipping = false } = args
  const readContext = createSheetReadContext()
  const scoped = scopedSheetRangeDates(desde, hasta) !== null
  const detail = await getTaskSheetView(viewer, taskId, scoped ? celula : null, scoped
    ? { desde, hasta, readContext, ...(isShipping ? { globalRoster: true } : null) }
    : { unscoped: true, readContext })
  const range = await getSheetRangeReport({ detail, desde, hasta, readContext })
  // Keep the previous early return: an empty scoped report must not load a
  // global header. In particular an unknown cell does not widen the query.
  const globalReport = range?.days.length
    ? await getSheetGlobalDayHeaders({ viewer, taskId, desde, hasta, scopedCelula: celula, isShipping, readContext })
    : null
  return { detail, range, globalReport }
}
