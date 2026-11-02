/**
 * Plegados puros de la vista de tiempos por iniciativa (/analytics) — puros y
 * client-safe (sin BD ni node:fs):
 *
 * - Horario típico (S5): promedio de las horas de inicio/fin por día DEL
 *   USUARIO EN LA INICIATIVA. La rotación diaria entre iniciativas no entra:
 *   cada día aporta la primera tarea y la última entrega de ESA iniciativa.
 * - Cascada de tiempo (S4/S6): bruto − pendiente(bache − justificado, clamp 0)
 *   = neto (clamp 0), por usuario y agregado.
 */
import { msToArtDaySeconds } from "./seguimiento"

/** Segundos del día ART (0..86399) de un ISO UTC; null si no parsea. */
export function artSecondsOfIsoUtc(iso: string | null | undefined): number | null {
  if (!iso) return null
  const ms = new Date(iso).getTime()
  if (!Number.isFinite(ms)) return null
  return clampSecondsOfDay(msToArtDaySeconds(ms))
}

const SHEET_WALL_PATTERN = /^\d{4}-\d{2}-\d{2} (\d{2}):(\d{2}):(\d{2})/

/**
 * Segundos del día de un timestamp de PLANILLA "YYYY-MM-DD HH:MM:SS" — su wall
 * time YA es local ART (no se convierte zona); null si el formato no matchea.
 */
export function sheetWallSecondsOfDay(value: string | null | undefined): number | null {
  if (!value) return null
  const match = value.trim().match(SHEET_WALL_PATTERN)
  if (!match) return null
  const hour = Number(match[1])
  const minute = Number(match[2])
  const second = Number(match[3])
  if (hour > 23 || minute > 59 || second > 59) return null
  return clampSecondsOfDay(hour * 3600 + minute * 60 + second)
}

function clampSecondsOfDay(seconds: number): number {
  if (!Number.isFinite(seconds)) return 0
  return Math.min(86399, Math.max(0, Math.trunc(seconds)))
}

/** Promedio (redondeado al segundo) de segundos-del-día; null sin valores. */
export function averageSecondsOfDay(values: ReadonlyArray<number>): number | null {
  if (values.length === 0) return null
  const sum = values.reduce((acc, value) => acc + value, 0)
  return Math.round(sum / values.length)
}

/** "HH:MM" (minuto redondeado, clamp a 23:59) de segundos-del-día; "—" con null. */
export function formatSecondsOfDayHm(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds)) return "—"
  const minutes = Math.min(23 * 60 + 59, Math.max(0, Math.round(seconds / 60)))
  const hh = String(Math.floor(minutes / 60)).padStart(2, "0")
  const mm = String(minutes % 60).padStart(2, "0")
  return `${hh}:${mm}`
}

/** Fila mínima por usuario para la cascada (S4). */
export type InitiativeTimeUser = {
  brutoSeconds: number
  /**
   * Base del neto: bruto MENOS almuerzo/breaks (migración 114). Ausente o
   * undefined = se usa `brutoSeconds` (filas viejas sin neto calculado).
   */
  netBaseSeconds?: number
  bacheSeconds: number
  /**
   * Justificado de VENTANAS de bache (anchor 'window'), en segundos.
   */
  justSeconds: number
  /** Exceso bruto del rango (buckets 082 post-tope). Ausente = 0. */
  excesoSeconds?: number
  /**
   * Exceso PENDIENTE ya neteado: el caller resta por bucket el justificado de
   * exceso capeado a los segundos del bucket (misma regla del overview de
   * baches) y pasa el remanente acá. Ausente = 0.
   */
  excesoPendienteSeconds?: number
}

export type InitiativeUserTimeValues = {
  /** Bache pendiente (clamp ≥ 0) + exceso pendiente. */
  pendienteSeconds: number
  /** Base neta (sin almuerzo/breaks) − pendiente (clamp ≥ 0). */
  netoSeconds: number
}

/**
 * Pendiente/neto de UN usuario con los mismos clamps en todas las
 * superficies: `pendiente = max(0, bache − justificadoVentanas) +
 * excesoPendiente` (el exceso ya viene neteado por bucket del caller) y
 * `neto = max(0, baseNeta − pendiente)`.
 *
 * `baseNeta` es el bruto SIN almuerzo/breaks cuando el caller la conoce
 * (`netBaseSeconds`); si no, cae al bruto histórico. El conjunto bache+exceso
 * es el "bache diario" canónico de /members/baches.
 */
export function computeUserTimeValues(user: InitiativeTimeUser): InitiativeUserTimeValues {
  const bruto = Math.max(0, user.netBaseSeconds ?? user.brutoSeconds)
  const pendienteBache = Math.max(0, Math.max(0, user.bacheSeconds) - Math.max(0, user.justSeconds))
  const pendienteExceso = Math.max(0, user.excesoPendienteSeconds ?? 0)
  const pendiente = pendienteBache + pendienteExceso
  return { pendienteSeconds: pendiente, netoSeconds: Math.max(0, bruto - pendiente) }
}

export type InitiativeTimeTotals = {
  brutoSeconds: number
  /** Almuerzo + breaks incluidos en el bruto (bruto − base neta). */
  pausasSeconds: number
  bacheSeconds: number
  justSeconds: number
  /** Exceso bruto post-tope de los usuarios del scope. */
  excesoSeconds: number
  pendienteSeconds: number
  netoSeconds: number
}

/** Totales de la iniciativa: suma de los valores por usuario (mismos clamps). */
export function computeInitiativeTimeTotals(users: ReadonlyArray<InitiativeTimeUser>): InitiativeTimeTotals {
  const totals: InitiativeTimeTotals = {
    brutoSeconds: 0,
    pausasSeconds: 0,
    bacheSeconds: 0,
    justSeconds: 0,
    excesoSeconds: 0,
    pendienteSeconds: 0,
    netoSeconds: 0,
  }
  for (const user of users) {
    const { pendienteSeconds, netoSeconds } = computeUserTimeValues(user)
    totals.brutoSeconds += Math.max(0, user.brutoSeconds)
    totals.pausasSeconds += Math.max(0, Math.max(0, user.brutoSeconds) - Math.max(0, user.netBaseSeconds ?? user.brutoSeconds))
    totals.bacheSeconds += Math.max(0, user.bacheSeconds)
    totals.justSeconds += Math.max(0, user.justSeconds)
    totals.excesoSeconds += Math.max(0, user.excesoSeconds ?? 0)
    totals.pendienteSeconds += pendienteSeconds
    totals.netoSeconds += netoSeconds
  }
  return totals
}

// ---------------------------------------------------------------------------
// Unión de intervalos (vista por usuario: "que no se pisen")
// ---------------------------------------------------------------------------

/** Intervalo en ms UTC (mismo shape que `TaskInterval`). */
export type SecondsInterval = { startMs: number; endMs: number }

function mergeIntervals(intervals: ReadonlyArray<SecondsInterval>): SecondsInterval[] {
  if (intervals.length === 0) return []
  const ordered = [...intervals].sort((a, b) => a.startMs - b.startMs)
  const merged: SecondsInterval[] = [{ startMs: ordered[0].startMs, endMs: ordered[0].endMs }]
  for (let i = 1; i < ordered.length; i += 1) {
    const last = merged[merged.length - 1]
    const item = ordered[i]
    if (item.startMs > last.endMs) merged.push({ startMs: item.startMs, endMs: item.endMs })
    else if (item.endMs > last.endMs) last.endMs = item.endMs
  }
  return merged
}

/** Segundos de la UNIÓN de intervalos (los solapados cuentan una sola vez). */
export function unionIntervalSeconds(intervals: ReadonlyArray<SecondsInterval>): number {
  const merged = mergeIntervals(intervals)
  let totalMs = 0
  for (const item of merged) totalMs += Math.max(0, item.endMs - item.startMs)
  return totalMs / 1000
}

/**
 * Segundos de `intervals` cubiertos por la UNIÓN de `others` (intersección
 * medida) — el "solapado" de una iniciativa contra las demás.
 */
export function overlapIntervalSeconds(
  intervals: ReadonlyArray<SecondsInterval>,
  others: ReadonlyArray<SecondsInterval>,
): number {
  if (intervals.length === 0 || others.length === 0) return 0
  const selfMerged = mergeIntervals(intervals)
  const otherMerged = mergeIntervals(others)
  let totalMs = 0
  let cursor = 0
  for (const self of selfMerged) {
    while (cursor < otherMerged.length && otherMerged[cursor].endMs <= self.startMs) cursor += 1
    let probe = cursor
    while (probe < otherMerged.length && otherMerged[probe].startMs < self.endMs) {
      totalMs += Math.max(
        0,
        Math.min(self.endMs, otherMerged[probe].endMs) - Math.max(self.startMs, otherMerged[probe].startMs),
      )
      probe += 1
    }
  }
  return totalMs / 1000
}
