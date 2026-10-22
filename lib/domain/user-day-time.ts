/**
 * Unión de tiempos por (día, iniciativa, usuario) — plegados puros compartidos
 * por los writers (recompute de plataforma, writer único de planilla y los
 * backfills de boot) y por los lectores de /analytics.
 *
 * Los tramos se serializan FUSIONADOS y en segundos ART del día ([startSec,
 * endSec]): una tarea válida de plataforma nunca cruza la medianoche ART
 * (regla `toInterval`) y las filas de planilla viven dentro de su fecha, así
 * que un día se representa con pares del día.
 *
 * DOS medidas por fila:
 * - `union_seconds` / `intervals_json`: unión de la actividad. INCLUYE el
 *   almuerzo y los breaks que caen dentro de los tramos (tiempo "con la app
 *   abierta").
 * - `net_seconds` / `net_intervals_json`: la misma unión MENOS el almuerzo
 *   (12:55–14:05, con gracia) y los breaks fijos (11:00–11:15, 16:00–16:15) —
 *   la lógica canónica de baches (`lib/domain/baches.ts`, fuente única).
 *
 * El neto es el número que consumen /analytics y las exclusiones: sin esto una
 * jornada de 6 h con almuerzo adentro se reportaba como 7:30.
 */
import {
  dedupeDeliveries,
  msToArtDaySeconds,
  normalizeDeliveryUsername,
  parseSheetTimestampMs,
  toInterval,
} from "./seguimiento"
import { deliveryMsOf, type DeliveryDailyRawRow } from "./delivery-daily"
import { unionIntervalSeconds } from "./initiative-times"
import { BREAK_WINDOWS_SEC, LUNCH_GRACE_END_SEC, LUNCH_GRACE_START_SEC } from "./baches"

export type UserDayTimeRow = {
  artDate: string
  source: "sheet" | "supabase"
  /** schema_id (plataforma) o taskId (planilla). */
  scopeId: string
  /** Username normalizado (plataforma) o memberId (planilla). */
  userKey: string
  /** Unión cruda (incluye almuerzo/breaks). */
  unionSeconds: number
  /** Tramos fusionados del día en segundos ART: `[[startSec,endSec],…]`. */
  intervalsJson: string
  /** Unión neta de almuerzo + breaks. */
  netSeconds: number
  /** Tramos netos: `[[startSec,endSec],…]` (sub-tramos de `intervalsJson`). */
  netIntervalsJson: string
}

type SecondInterval = { start: number; end: number }

/** Ventana fija del día (segundos desde medianoche ART). */
export type DayPauseWindow = { startSec: number; endSec: number }

/**
 * Pausas que NO son trabajo: almuerzo con gracia (12:55–14:05) + breaks fijos.
 * Fuente única: las constantes de baches — no duplicar horarios acá.
 */
export const PAUSE_WINDOWS_SEC: readonly DayPauseWindow[] = [
  { startSec: LUNCH_GRACE_START_SEC, endSec: LUNCH_GRACE_END_SEC },
  ...BREAK_WINDOWS_SEC,
]

/** Fusiona tramos de un día (segundos) descartando los inválidos. */
function mergeSecondIntervals(intervals: ReadonlyArray<SecondInterval>): SecondInterval[] {
  const ordered = intervals.filter((item) => item.end > item.start).sort((a, b) => a.start - b.start)
  if (ordered.length === 0) return []
  const merged: SecondInterval[] = [{ start: ordered[0].start, end: ordered[0].end }]
  for (let i = 1; i < ordered.length; i += 1) {
    const last = merged[merged.length - 1]
    const item = ordered[i]
    if (item.start > last.end) merged.push({ start: item.start, end: item.end })
    else if (item.end > last.end) last.end = item.end
  }
  return merged
}

/**
 * Resta ventanas fijas de tramos ya fusionados. Devuelve los sub-tramos que
 * sobreviven (pueden ser varios por tramo). Tolera ventanas solapadas entre sí
 * sin restar dos veces: el cursor avanza al máximo fin visto.
 */
export function subtractWindows(
  intervals: ReadonlyArray<SecondInterval>,
  windows: ReadonlyArray<DayPauseWindow>,
): SecondInterval[] {
  const orderedWindows = [...windows]
    .filter((window) => window.endSec > window.startSec)
    .sort((a, b) => a.startSec - b.startSec)
  const out: SecondInterval[] = []
  for (const interval of intervals) {
    if (interval.end <= interval.start) continue
    let cursor = interval.start
    for (const window of orderedWindows) {
      if (window.endSec <= cursor) continue
      if (window.startSec >= interval.end) break
      if (window.startSec > cursor) {
        out.push({ start: cursor, end: Math.min(window.startSec, interval.end) })
      }
      cursor = Math.max(cursor, window.endSec)
      if (cursor >= interval.end) break
    }
    if (cursor < interval.end) out.push({ start: cursor, end: interval.end })
  }
  return out
}

function toSecondInterval(interval: { startMs: number; endMs: number }): SecondInterval {
  return {
    start: Math.round(msToArtDaySeconds(interval.startMs)),
    end: Math.round(msToArtDaySeconds(interval.endMs)),
  }
}

function sumSeconds(intervals: ReadonlyArray<SecondInterval>): number {
  return intervals.reduce((sum, item) => sum + Math.max(0, item.end - item.start), 0)
}

function toRow(
  source: "sheet" | "supabase",
  scopeId: string,
  userKey: string,
  artDate: string,
  merged: SecondInterval[],
): UserDayTimeRow | null {
  if (merged.length === 0) return null
  // El neto se calcula sobre los tramos YA fusionados: restar ventanas de una
  // unión es equivalente a restarlas de cada tramo (las pausas no se solapan).
  const net = subtractWindows(merged, PAUSE_WINDOWS_SEC)
  return {
    artDate,
    source,
    scopeId,
    userKey,
    unionSeconds: sumSeconds(merged),
    intervalsJson: JSON.stringify(merged.map((item) => [item.start, item.end])),
    netSeconds: sumSeconds(net),
    netIntervalsJson: JSON.stringify(net.map((item) => [item.start, item.end])),
  }
}

/** Plataforma: unión por (día, schema, usuario) desde las filas crudas. */
export function foldDeliveryUserDayUnion(rows: ReadonlyArray<DeliveryDailyRawRow>): UserDayTimeRow[] {
  type Group = { artDate: string; schemaId: string; userKey: string; rows: DeliveryDailyRawRow[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${username}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { artDate: row.art_date, schemaId: row.schema_id, userKey: username, rows: [row] })
  }

  const out: UserDayTimeRow[] = []
  for (const group of groups.values()) {
    const ordered = [...group.rows].sort((a, b) => deliveryMsOf(a.submitted_at) - deliveryMsOf(b.submitted_at))
    const intervals: SecondInterval[] = []
    for (const winner of dedupeDeliveries(ordered)) {
      const interval = toInterval(winner.submitted_at, winner.duration_seconds)
      if (interval !== null) intervals.push(toSecondInterval(interval))
    }
    const row = toRow("supabase", group.schemaId, group.userKey, group.artDate, mergeSecondIntervals(intervals))
    if (row) out.push(row)
  }
  return out
}

/** Fila mínima del writer de planilla para la unión por día. */
export type SheetUnionInputRow = {
  taskId: string
  memberId: string
  date: string
  timestampStart: string | null
  timestampEnd: string | null
  elapsedSeconds: number | null
}

/** Planilla: unión por (día, tarea, miembro) desde las filas crudas. */
export function foldSheetUserDayUnion(rows: ReadonlyArray<SheetUnionInputRow>): UserDayTimeRow[] {
  type Group = { date: string; taskId: string; memberId: string; intervals: SecondInterval[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const startMs = parseSheetTimestampMs(row.timestampStart)
    if (startMs === null) continue
    const endFromStamp = parseSheetTimestampMs(row.timestampEnd)
    const endMs =
      endFromStamp !== null && endFromStamp > startMs
        ? endFromStamp
        : row.elapsedSeconds !== null && row.elapsedSeconds > 0
          ? startMs + row.elapsedSeconds * 1000
          : null
    if (endMs === null) continue
    const key = `${row.date}\u0000${row.taskId}\u0000${row.memberId}`
    const group = groups.get(key)
    if (group) group.intervals.push(toSecondInterval({ startMs, endMs }))
    else groups.set(key, { date: row.date, taskId: row.taskId, memberId: row.memberId, intervals: [toSecondInterval({ startMs, endMs })] })
  }

  const out: UserDayTimeRow[] = []
  for (const group of groups.values()) {
    const row = toRow("sheet", group.taskId, group.memberId, group.date, mergeSecondIntervals(group.intervals))
    if (row) out.push(row)
  }
  return out
}

/** Tramos del payload (segundos ART) → intervalos en ms para unión/solapado. */
export function parseDayIntervals(json: string): Array<{ startMs: number; endMs: number }> {
  return parseDaySecondIntervals(json).map((pair) => ({ startMs: pair.start * 1000, endMs: pair.end * 1000 }))
}

/** Tramos del payload en SEGUNDOS del día ([[start,end],…]). */
export function parseDaySecondIntervals(json: string): SecondInterval[] {
  try {
    const pairs = JSON.parse(json) as Array<[number, number]>
    if (!Array.isArray(pairs)) return []
    return pairs
      .filter((pair) => Array.isArray(pair) && pair.length === 2)
      .map(([start, end]) => ({ start: Number(start), end: Number(end) }))
      .filter((pair) => Number.isFinite(pair.start) && Number.isFinite(pair.end) && pair.end > pair.start)
  } catch {
    return []
  }
}

/** Segundos de un payload de tramos (los fusionados no se solapan). */
export function serializedUnionSeconds(json: string): number {
  return unionIntervalSeconds(parseDayIntervals(json))
}

/** Segundos netos de un payload CRUDO de tramos (sin almuerzo/breaks). */
export function serializedNetSeconds(json: string): number {
  return sumSeconds(subtractWindows(parseDaySecondIntervals(json), PAUSE_WINDOWS_SEC))
}

/**
 * Neto de una fila persistida. `null` = fila previa a la migración 114: se
 * deriva de `intervals_json` al vuelo para que el fix no dependa del backfill.
 */
export function rowNetSeconds(row: { net_seconds: number | null; intervals_json: string }): number {
  if (row.net_seconds !== null && row.net_seconds !== undefined) return Math.max(0, Number(row.net_seconds))
  return serializedNetSeconds(row.intervals_json)
}

/** Tramos netos de una fila persistida, con el mismo fallback que el neto. */
export function rowNetIntervalsJson(row: { net_intervals_json: string | null; intervals_json: string }): string {
  if (row.net_intervals_json) return row.net_intervals_json
  const net = subtractWindows(parseDaySecondIntervals(row.intervals_json), PAUSE_WINDOWS_SEC)
  return JSON.stringify(net.map((item) => [item.start, item.end]))
}
