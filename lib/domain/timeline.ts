/**
 * Pure timeline helpers (design D8) — lane packing y popover de día del
 * LeaveTimeline v2. Sin dependencias de framework/I/O: se testean offline con
 * node:test y los componentes client las importan sin arrastrar el server.
 */
import type { TimeOffEntry } from "./timeoff"

export type TimelineSegment = {
  /** 1-based day of view where the visible segment starts. */
  startDay: number
  /** 1-based day of view where the visible segment ends. */
  endDay: number
}

/**
 * Assigns a non-overlapping lane index to each segment (greedy packing).
 * Segments that do not overlap share the lowest lane whose last segment ended
 * before they start; overlapping segments get distinct lanes. Returns one lane
 * per input segment, in input order.
 */
export function packLanes(segments: TimelineSegment[]): number[] {
  const sorted = segments
    .map((segment, index) => ({ segment, index }))
    .sort((a, b) => a.segment.startDay - b.segment.startDay || a.segment.endDay - b.segment.endDay)
  const laneEnds: number[] = []
  const lanes = new Array<number>(segments.length)
  for (const { segment, index } of sorted) {
    let lane = laneEnds.findIndex((end) => end < segment.startDay)
    if (lane === -1) {
      lane = laneEnds.length
      laneEnds.push(segment.endDay)
    } else {
      laneEnds[lane] = segment.endDay
    }
    lanes[index] = lane
  }
  return lanes
}

/** Entries that cover a specific ISO day (the day popover "quién/por qué"). */
export function entriesForDay(entries: TimeOffEntry[], iso: string): TimeOffEntry[] {
  return entries.filter((entry) => entry.startDate <= iso && entry.endDate >= iso)
}

/** Columnas de la vista semanal del LeaveTimeline (lunes a domingo). */
export const DAYS_IN_VIEW = 7

const MONTHS_ES_SHORT = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"] as const

function parseISODate(iso: string): { year: number; month: number; day: number } {
  const [year, month, day] = iso.split("-").map(Number)
  return { year, month, day }
}

function formatISODateUTC(ms: number): string {
  const d = new Date(ms)
  const year = d.getUTCFullYear()
  const month = String(d.getUTCMonth() + 1).padStart(2, "0")
  const day = String(d.getUTCDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

/**
 * Suma días calendario a un ISO YYYY-MM-DD con aritmética UTC (sin TZ local):
 * nunca se corre un día por horario de verano/zona del server.
 */
export function addDaysISO(iso: string, days: number): string {
  const { year, month, day } = parseISODate(iso)
  return formatISODateUTC(Date.UTC(year, month - 1, day + Math.trunc(days)))
}

/**
 * Lunes ISO de la semana que contiene `iso` (lunes = inicio, domingo = fin).
 */
export function mondayOfWeekISO(iso: string): string {
  const { year, month, day } = parseISODate(iso)
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay()
  const diff = (dow + 6) % 7 // lun 0 … dom 6
  return addDaysISO(iso, -diff)
}

/** Domingo ISO que cierra la semana iniciada en `weekStart` (lunes). */
export function weekEndISO(weekStart: string): string {
  return addDaysISO(weekStart, DAYS_IN_VIEW - 1)
}

/** Índice 0-based de `iso` dentro de la semana (`weekStart` + 0..6). */
export function dayIndexInWeek(iso: string, weekStart: string): number {
  const a = parseISODate(iso)
  const b = parseISODate(weekStart)
  const ms = Date.UTC(a.year, a.month - 1, a.day) - Date.UTC(b.year, b.month - 1, b.day)
  return Math.round(ms / 86_400_000)
}

/**
 * Recorta una ausencia al rango semanal [weekStart, weekEnd] en índices
 * 1-based de SEMANA (para packLanes/posición de barras). null = no solapa.
 */
export function clipEntryToWeek(
  entry: { startDate: string; endDate: string },
  weekStart: string,
): { startDay: number; endDay: number } | null {
  const weekEnd = weekEndISO(weekStart)
  if (entry.endDate < weekStart || entry.startDate > weekEnd) return null
  const startDay = entry.startDate <= weekStart ? 1 : dayIndexInWeek(entry.startDate, weekStart) + 1
  const endDay = entry.endDate >= weekEnd ? DAYS_IN_VIEW : dayIndexInWeek(entry.endDate, weekStart) + 1
  return { startDay, endDay }
}

/**
 * Label del rango semanal ("8–14 sep"; cruce de mes "29 sep – 5 oct") —
 * mismo formato que licensesWeekRangeLabel del dashboard PM.
 */
export function weekRangeLabel(weekStart: string): string {
  const weekEnd = weekEndISO(weekStart)
  const firstDay = Number(weekStart.slice(8, 10))
  const firstMonth = Number(weekStart.slice(5, 7))
  const lastDay = Number(weekEnd.slice(8, 10))
  const lastMonth = Number(weekEnd.slice(5, 7))
  if (firstMonth === lastMonth) return `${firstDay}–${lastDay} ${MONTHS_ES_SHORT[firstMonth - 1]}`
  return `${firstDay} ${MONTHS_ES_SHORT[firstMonth - 1]} – ${lastDay} ${MONTHS_ES_SHORT[lastMonth - 1]}`
}