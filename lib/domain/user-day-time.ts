/**
 * Unión de tiempos por (día, iniciativa, usuario) — plegados puros compartidos
 * por los writers (recompute de plataforma, writer único de planilla y los
 * backfills de boot) y por los lectores de /analytics.
 *
 * Los tramos se serializan FUSIONADOS y en segundos ART del día ([startSec,
 * endSec]): una tarea válida de plataforma nunca cruza la medianoche ART
 * (regla `toInterval`) y las filas de planilla viven dentro de su fecha, así
 * que un día se representa con pares del día. `union_seconds` es la suma de
 * esos tramos fusionados.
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

export type UserDayTimeRow = {
  artDate: string
  source: "sheet" | "supabase"
  /** schema_id (plataforma) o taskId (planilla). */
  scopeId: string
  /** Username normalizado (plataforma) o memberId (planilla). */
  userKey: string
  unionSeconds: number
  /** Tramos fusionados del día en segundos ART: `[[startSec,endSec],…]`. */
  intervalsJson: string
}

type SecondInterval = { start: number; end: number }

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

function toSecondInterval(interval: { startMs: number; endMs: number }): SecondInterval {
  return {
    start: Math.round(msToArtDaySeconds(interval.startMs)),
    end: Math.round(msToArtDaySeconds(interval.endMs)),
  }
}

function toRow(
  source: "sheet" | "supabase",
  scopeId: string,
  userKey: string,
  artDate: string,
  merged: SecondInterval[],
): UserDayTimeRow | null {
  if (merged.length === 0) return null
  const unionSeconds = merged.reduce((sum, item) => sum + (item.end - item.start), 0)
  return {
    artDate,
    source,
    scopeId,
    userKey,
    unionSeconds,
    intervalsJson: JSON.stringify(merged.map((item) => [item.start, item.end])),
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
  try {
    const pairs = JSON.parse(json) as Array<[number, number]>
    if (!Array.isArray(pairs)) return []
    return pairs
      .filter((pair) => Array.isArray(pair) && pair.length === 2)
      .map(([start, end]) => ({ startMs: Number(start) * 1000, endMs: Number(end) * 1000 }))
  } catch {
    return []
  }
}

/** Segundos de un payload de tramos (los fusionados no se solapan). */
export function serializedUnionSeconds(json: string): number {
  return unionIntervalSeconds(parseDayIntervals(json))
}
