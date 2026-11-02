/**
 * Cobertura externa PRORRATEADA (paridad baches PM ↔ supervisor, 2026-10-20).
 *
 * Fuente ÚNICA de la resta de cobertura: dado un rango [fromMs, toMs] y los
 * intervalos de trabajo de la MISMA persona en OTRAS iniciativas, parte el
 * rango en tramos CUBIERTOS y NO CUBIERTOS contiguos.
 *
 * - Solape ESTRICTO de interiores (el borde que solo toca no cubre), la misma
 *   semántica histórica de `externalCoverNames`/`isCoveredByWindows`.
 * - Los intervalos se recortan al rango pedido y se UNEN antes de restar
 *   (solapes entre dos fuentes no se descuentan dos veces).
 * - PRORRATEO (decisión usuario 2026-10-20): solo se resta el solape real. Una
 *   sesión de 15 min dentro de un bache de 92 min deja 77 min de bache; ya no
 *   se descarta la ventana entera.
 *
 * Sin dependencias de UI ni de BD: client-safe.
 */

export type CoverageInterval = {
  startMs: number
  endMs: number
  /** Nombre display de la fuente ("Captcha", título de iniciativa, etc.). */
  initiativeName?: string | null
}

export type CoveragePart = {
  fromMs: number
  toMs: number
  seconds: number
  /** Nombres de las fuentes que cubren el tramo (vacío en los no cubiertos). */
  names: string[]
}

export type CoverageSplit = {
  /** Tramos con trabajo externo real, en orden cronológico. */
  covered: CoveragePart[]
  /** Tramos sin cobertura, en orden cronológico. */
  uncovered: CoveragePart[]
  /** Solape real total (segundos), ya unido. */
  coveredSeconds: number
  /** Nombres display deduplicados, en orden de aparición. */
  names: string[]
}

export const COVERAGE_FALLBACK_LABEL = "otra iniciativa"

function labelOf(interval: CoverageInterval): string {
  const name = interval.initiativeName?.trim()
  return name ? name : COVERAGE_FALLBACK_LABEL
}

/**
 * Parte [fromMs, toMs] por cobertura externa. Rango inválido → sin tramos
 * (mismo contrato que el resto del dominio: el caller decide el fallback).
 */
export function splitRangeByCoverage(
  fromMs: number,
  toMs: number,
  intervals: ReadonlyArray<CoverageInterval>,
): CoverageSplit {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) {
    return { covered: [], uncovered: [], coveredSeconds: 0, names: [] }
  }
  const clipped: Array<{ startMs: number; endMs: number; name: string }> = []
  for (const interval of intervals) {
    if (!Number.isFinite(interval.startMs) || !Number.isFinite(interval.endMs)) continue
    if (!(interval.endMs > interval.startMs)) continue
    const start = Math.max(fromMs, interval.startMs)
    const end = Math.min(toMs, interval.endMs)
    // Solape estricto de interiores: tocar el borde no cubre.
    if (!(end > start)) continue
    clipped.push({ startMs: start, endMs: end, name: labelOf(interval) })
  }
  clipped.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs)

  const merged: Array<{ startMs: number; endMs: number; names: string[] }> = []
  for (const item of clipped) {
    const last = merged[merged.length - 1]
    if (last && item.startMs <= last.endMs) {
      last.endMs = Math.max(last.endMs, item.endMs)
      if (!last.names.includes(item.name)) last.names.push(item.name)
      continue
    }
    merged.push({ startMs: item.startMs, endMs: item.endMs, names: [item.name] })
  }

  const covered: CoveragePart[] = merged.map((item) => ({
    fromMs: item.startMs,
    toMs: item.endMs,
    seconds: (item.endMs - item.startMs) / 1000,
    names: [...item.names],
  }))
  const uncovered: CoveragePart[] = []
  let cursor = fromMs
  for (const item of merged) {
    if (item.startMs > cursor) {
      uncovered.push({
        fromMs: cursor,
        toMs: item.startMs,
        seconds: (item.startMs - cursor) / 1000,
        names: [],
      })
    }
    cursor = Math.max(cursor, item.endMs)
  }
  if (cursor < toMs) {
    uncovered.push({ fromMs: cursor, toMs, seconds: (toMs - cursor) / 1000, names: [] })
  }

  const names: string[] = []
  for (const part of covered) {
    for (const name of part.names) if (!names.includes(name)) names.push(name)
  }
  return {
    covered,
    uncovered,
    coveredSeconds: covered.reduce((sum, part) => sum + part.seconds, 0),
    names,
  }
}

/** Solape real total de la cobertura dentro de [fromMs, toMs]. */
export function coverageSecondsOf(
  fromMs: number,
  toMs: number,
  intervals: ReadonlyArray<CoverageInterval>,
): number {
  return splitRangeByCoverage(fromMs, toMs, intervals).coveredSeconds
}

/**
 * Proyecta cobertura expresada en segundos-del-día ART a ms UTC sobre la
 * medianoche del día. `null` = fecha no parseable (sin cobertura).
 */
export function coverageIntervalsFromDaySeconds(
  windows: ReadonlyArray<{ startSec: number; endSec: number; name: string }>,
  artMidnightMs: number | null,
): CoverageInterval[] {
  if (artMidnightMs === null) return []
  return windows.map((window) => ({
    startMs: artMidnightMs + window.startSec * 1000,
    endMs: artMidnightMs + window.endSec * 1000,
    initiativeName: window.name,
  }))
}

export type DayCoveragePart = {
  fromSec: number
  toSec: number
  seconds: number
  names: string[]
}

/**
 * Igual que `splitRangeByCoverage` pero en segundos-del-día ART (unidad de
 * planilla y de las ventanas HH:MM de plataforma). `midnightMs` es la
 * medianoche ART en ms UTC (`artDateMidnightMs`).
 */
export function splitDaySecondsRangeByCoverage(
  fromSec: number,
  toSec: number,
  windows: ReadonlyArray<{ startSec: number; endSec: number; name: string }>,
  midnightMs: number | null,
): { covered: DayCoveragePart[]; uncovered: DayCoveragePart[]; coveredSeconds: number; names: string[] } {
  if (midnightMs === null) {
    return { covered: [], uncovered: [], coveredSeconds: 0, names: [] }
  }
  const split = splitRangeByCoverage(
    midnightMs + fromSec * 1000,
    midnightMs + toSec * 1000,
    coverageIntervalsFromDaySeconds(windows, midnightMs),
  )
  const toDay = (part: CoveragePart): DayCoveragePart => ({
    fromSec: (part.fromMs - midnightMs) / 1000,
    toSec: (part.toMs - midnightMs) / 1000,
    seconds: part.seconds,
    names: part.names,
  })
  return {
    covered: split.covered.map(toDay),
    uncovered: split.uncovered.map(toDay),
    coveredSeconds: split.coveredSeconds,
    names: split.names,
  }
}
