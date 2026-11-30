/**
 * Productivity hours ("Horas de productividad") — pure interval math.
 *
 * A productivity window is a self-declared busy block: while it covers a range,
 * the bache engine must not flag gaps inside it. It behaves like a calendar
 * meeting (exclusion), never like effective work, so callers subtract it from
 * gap seconds without adding it to net time.
 *
 * All values are UTC milliseconds, matching `buildNetGaps` and `overlapMeetingMs`.
 * Invalid input is dropped, never thrown: intervals come from user input and a
 * malformed row must not take a whole report down.
 */

import { argWallClockToEpochMs } from "./date"

export type ProductivityWindow = { fromMs: number; toMs: number }

/** Remaining sub-range after subtracting productivity windows. */
export type ProductivityRemainder = { fromMs: number; toMs: number; seconds: number }

function isValidWindow(w: ProductivityWindow): boolean {
  return Number.isFinite(w.fromMs) && Number.isFinite(w.toMs) && w.toMs > w.fromMs
}

/**
 * Sorts, merges and deduplicates windows. Overlapping and adjacent ranges are
 * collapsed so every consumer sees the same union and seconds are never
 * counted twice when two activations touch or overlap.
 */
export function normalizeProductivityWindows(
  windows: ReadonlyArray<ProductivityWindow> | null | undefined,
): ProductivityWindow[] {
  if (!windows || windows.length === 0) return []
  const sorted = windows.filter(isValidWindow).sort((a, b) => a.fromMs - b.fromMs)
  const merged: ProductivityWindow[] = []
  for (const w of sorted) {
    const last = merged[merged.length - 1]
    if (last && w.fromMs <= last.toMs) {
      if (w.toMs > last.toMs) last.toMs = w.toMs
      continue
    }
    merged.push({ fromMs: w.fromMs, toMs: w.toMs })
  }
  return merged
}

/**
 * Overlap between [fromMs, toMs] and the normalized windows, in milliseconds.
 * Each instant counts once even when the input windows overlap.
 */
export function productivityOverlapMs(
  fromMs: number,
  toMs: number,
  windows: ReadonlyArray<ProductivityWindow> | null | undefined,
): number {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) return 0
  let total = 0
  let cursor = fromMs
  for (const w of normalizeProductivityWindows(windows)) {
    if (w.toMs <= cursor || w.fromMs >= toMs) continue
    const start = Math.max(cursor, w.fromMs)
    const end = Math.min(toMs, w.toMs)
    if (end > start) total += end - start
    cursor = Math.max(cursor, end)
  }
  return total
}

/**
 * Splits [fromMs, toMs] into the sub-ranges NOT covered by productivity
 * windows. A fully covered range yields `[]`; a gap straddling an activation
 * keeps only its real remainders, which is what keeps a partial clawback
 * honest.
 */
export function subtractProductivityWindows(
  fromMs: number,
  toMs: number,
  windows: ReadonlyArray<ProductivityWindow> | null | undefined,
): ProductivityRemainder[] {
  if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) return []
  const out: ProductivityRemainder[] = []
  let cursor = fromMs
  for (const w of normalizeProductivityWindows(windows)) {
    if (w.toMs <= cursor) continue
    if (w.fromMs >= toMs) break
    if (w.fromMs > cursor) {
      const end = Math.min(w.fromMs, toMs)
      out.push({ fromMs: cursor, toMs: end, seconds: (end - cursor) / 1000 })
    }
    cursor = Math.max(cursor, Math.min(w.toMs, toMs))
    if (cursor >= toMs) break
  }
  if (cursor < toMs) out.push({ fromMs: cursor, toMs, seconds: (toMs - cursor) / 1000 })
  return out
}

/** Total declared productivity time in seconds (union, no double counting). */
export function declaredProductivitySeconds(
  windows: ReadonlyArray<ProductivityWindow> | null | undefined,
): number {
  return normalizeProductivityWindows(windows).reduce((sum, w) => sum + (w.toMs - w.fromMs) / 1000, 0)
}

/**
 * Corte duro del modo: 17:35 ART.
 *
 * Decisión de producto: las horas de productividad son una ventana de la tarde.
 * Si alguien deja el switch abierto, el tramo se corta a las 17:35 y NUNCA se
 * extiende hasta la noche: un intervalo olvidado no puede inventar horas. El
 * mismo instante se usa para el corte automático, el barrido diario y el clamp
 * de lectura, así los números no dependen de cuándo corre el job.
 */
export const PRODUCTIVITY_WINDOW_END_HOUR = 17
export const PRODUCTIVITY_WINDOW_END_MINUTE = 35

/** "17:35" — etiqueta única para la UI y los mensajes de error. */
export const PRODUCTIVITY_WINDOW_END_LABEL = `${String(PRODUCTIVITY_WINDOW_END_HOUR).padStart(2, "0")}:${String(PRODUCTIVITY_WINDOW_END_MINUTE).padStart(2, "0")}`

/** 17:35:00 ART del día indicado, como timestamp ISO UTC. */
export function endOfProductivityDayIso(date: string): string {
  const hour = String(PRODUCTIVITY_WINDOW_END_HOUR).padStart(2, "0")
  const minute = String(PRODUCTIVITY_WINDOW_END_MINUTE).padStart(2, "0")
  const ms = argWallClockToEpochMs(`${date} ${hour}:${minute}:00`)
  if (ms === null) throw new Error("Fecha inválida para el cierre del día.")
  return new Date(ms).toISOString()
}
