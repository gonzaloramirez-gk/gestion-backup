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

type MsInterval = { startMs: number; endMs: number }

/**
 * Fusiona tramos en MILISEGUNDOS. Es el paso previo del tiempo efectivo: si se
 * redondea cada entrega por separado, dos entregas que terminan y arrancan con
 * menos de un segundo de diferencia quedan a 1 s de distancia (`…54000` y
 * `54001`) y la fusión no las une. Acá se une el tramo real y recién después se
 * redondean los extremos de la corrida.
 */
function mergeMsIntervals(intervals: ReadonlyArray<MsInterval>, gapMs = 0): MsInterval[] {
  const ordered = intervals.filter((item) => item.endMs > item.startMs).sort((a, b) => a.startMs - b.startMs)
  if (ordered.length === 0) return []
  const merged: MsInterval[] = [{ startMs: ordered[0].startMs, endMs: ordered[0].endMs }]
  for (let i = 1; i < ordered.length; i += 1) {
    const last = merged[merged.length - 1]
    const item = ordered[i]
    if (item.startMs > last.endMs + gapMs) merged.push({ startMs: item.startMs, endMs: item.endMs })
    else if (item.endMs > last.endMs) last.endMs = item.endMs
  }
  return merged
}

/**
 * El payload se persiste en SEGUNDOS: un hueco menor o igual a 1 s queda en la
 * resolución del payload y se absorbe. El crudo ya trae huecos de 1 s entre
 * entregas contiguas (cada extremo se redondea por separado), así que sin esta
 * tolerancia el recorte fragmentaría el día en cientos de tramos de 1 s.
 */
const PAYLOAD_RESOLUTION_MS = 1000

/** Mismas pausas que `PAUSE_WINDOWS_SEC`, ancladas al día ART del tramo (epoch ms). */
function pauseWindowsMsOf(dayStartMs: number): MsInterval[] {
  return PAUSE_WINDOWS_SEC.map((window) => ({
    startMs: dayStartMs + window.startSec * 1000,
    endMs: dayStartMs + window.endSec * 1000,
  })).sort((a, b) => a.startMs - b.startMs)
}

/**
 * Resta a un tramo los tramos YA reclamados (semiabierto). `claimed` debe venir
 * ordenado y fusionado. Devuelve las partes libres, que pueden ser varias.
 */
function subtractMsIntervals(interval: MsInterval, claimed: ReadonlyArray<MsInterval>): MsInterval[] {
  const out: MsInterval[] = []
  let cursor = interval.startMs
  for (const item of claimed) {
    if (item.endMs <= cursor) continue
    if (item.startMs >= interval.endMs) break
    if (item.startMs > cursor) out.push({ startMs: cursor, endMs: Math.min(item.startMs, interval.endMs) })
    cursor = Math.max(cursor, item.endMs)
    if (cursor >= interval.endMs) break
  }
  if (cursor < interval.endMs) out.push({ startMs: cursor, endMs: interval.endMs })
  return out
}

function toRowFromMs(
  source: "sheet" | "supabase",
  scopeId: string,
  userKey: string,
  artDate: string,
  msIntervals: ReadonlyArray<MsInterval>,
): UserDayTimeRow | null {
  const merged = mergeMsIntervals(msIntervals, PAYLOAD_RESOLUTION_MS)
  if (merged.length === 0) return null
  // Los escalares se calculan sobre los tramos en MS (no sumando los redondeados):
  // con una cadena densa, redondear cada frontera perdía minutos de jornada.
  // Las ventanas de pausa van ancladas al día ART (los tramos vienen en epoch ms).
  const dayStartMs = merged[0].startMs - msToArtDaySeconds(merged[0].startMs) * 1000
  const pauseWindows = pauseWindowsMsOf(dayStartMs)
  const netParts: MsInterval[] = []
  for (const interval of merged) netParts.push(...subtractMsIntervals(interval, pauseWindows))
  const net = mergeMsIntervals(netParts, PAYLOAD_RESOLUTION_MS)
  return {
    artDate,
    source,
    scopeId,
    userKey,
    unionSeconds: Math.round(merged.reduce((sum, item) => sum + (item.endMs - item.startMs), 0) / 1000),
    intervalsJson: JSON.stringify(merged.map(toSecondInterval).map((item) => [item.start, item.end])),
    netSeconds: Math.round(net.reduce((sum, item) => sum + (item.endMs - item.startMs), 0) / 1000),
    netIntervalsJson: JSON.stringify(net.map(toSecondInterval).map((item) => [item.start, item.end])),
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

/**
 * Plataforma: tiempo EFECTIVO por (día, iniciativa, usuario).
 *
 * Una persona no trabaja dos tareas en paralelo: el inicio de cada entrega se
 * recorta al fin de la última entrega de esa persona en el día (cualquier
 * iniciativa, incluida la propia) que terminó antes. Eso elimina el doble
 * conteo cuando una tarea queda abierta mientras se entrega en otra iniciativa
 * — el caso 20/10 `ext_gusalced`: una entrega de Search 1P con 3 h 50 de
 * duración arrancaba a las 10:57 mientras la persona entregaba en M6.
 *
 * El resultado usa el mismo shape que la unión cruda, pero con los tramos ya
 * recortados. Los tramos se fusionan en ms (ver `mergeMsIntervals`).
 */
export function foldEffectiveUserDayUnion(
  rows: ReadonlyArray<DeliveryDailyRawRow>,
): UserDayTimeRow[] {
  type Delivery = MsInterval & { artDate: string; schemaId: string; userKey: string }
  const deliveries: Delivery[] = []
  // Dedupe con el MISMO alcance que el fold crudo: por (día, iniciativa,
  // usuario). Global por (schema, task) borraría una entrega repetida en OTRO
  // día cuando se procesan varios días juntos (el backfill).
  const rowsByDayScope = new Map<string, DeliveryDailyRawRow[]>()
  for (const row of rows) {
    const userKey = normalizeDeliveryUsername(row.rpc_username)
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${userKey}`
    const group = rowsByDayScope.get(key)
    if (group) group.push(row)
    else rowsByDayScope.set(key, [row])
  }
  for (const groupRows of rowsByDayScope.values()) {
    for (const row of dedupeDeliveries(groupRows)) {
      const interval = toInterval(row.submitted_at, Number(row.duration_seconds))
      if (interval === null) continue
      deliveries.push({
        artDate: row.art_date,
        schemaId: row.schema_id,
        userKey: normalizeDeliveryUsername(row.rpc_username),
        startMs: interval.startMs,
        endMs: interval.endMs,
      })
    }
  }

  // Barrido por (persona, día) ordenado por FIN: cada entrega reclama los
  // segundos que ninguna entrega anterior (que terminó antes) ya reclamó. Una
  // tarea larga que contiene a otra conserva sus partes libres — el prefijo no
  // cubierto no se pierde — y la franja disputada queda para la entrega que la
  // cerró primero (la que tiene la entrega adentro). A igual fin gana el tramo
  // más largo, así el tiempo no se pierde por el orden de llegada.
  const byUserDay = new Map<string, Delivery[]>()
  for (const delivery of deliveries) {
    const key = `${delivery.artDate}\u0000${delivery.userKey}`
    const group = byUserDay.get(key)
    if (group) group.push(delivery)
    else byUserDay.set(key, [delivery])
  }
  const effective: Delivery[] = []
  for (const group of byUserDay.values()) {
    group.sort((a, b) => a.endMs - b.endMs || a.startMs - b.startMs)
    let claimed: MsInterval[] = []
    for (const delivery of group) {
      for (const piece of subtractMsIntervals(delivery, claimed)) {
        effective.push({ ...delivery, startMs: piece.startMs, endMs: piece.endMs })
      }
      claimed = mergeMsIntervals(
        [...claimed, { startMs: delivery.startMs, endMs: delivery.endMs }],
        PAYLOAD_RESOLUTION_MS,
      )
    }
  }

  // Agrupa por (día, iniciativa, usuario) y fusiona en ms antes de redondear.
  // El grupo se crea SIEMPRE, aunque el recorte lo deje vacío: la fila existe
  // igual en el crudo y su efectivo es 0, no "sin dato".
  type Group = { artDate: string; schemaId: string; userKey: string; intervals: MsInterval[] }
  const groups = new Map<string, Group>()
  for (const delivery of deliveries) {
    const key = `${delivery.artDate}\u0000${delivery.schemaId}\u0000${delivery.userKey}`
    if (!groups.has(key)) {
      groups.set(key, { artDate: delivery.artDate, schemaId: delivery.schemaId, userKey: delivery.userKey, intervals: [] })
    }
  }
  for (const delivery of effective) {
    const key = `${delivery.artDate}\u0000${delivery.schemaId}\u0000${delivery.userKey}`
    groups.get(key)?.intervals.push({ startMs: delivery.startMs, endMs: delivery.endMs })
  }

  const out: UserDayTimeRow[] = []
  for (const group of groups.values()) {
    const row = toRowFromMs("supabase", group.schemaId, group.userKey, group.artDate, group.intervals)
    out.push(
      row ?? {
        artDate: group.artDate,
        source: "supabase",
        scopeId: group.schemaId,
        userKey: group.userKey,
        unionSeconds: 0,
        intervalsJson: "[]",
        netSeconds: 0,
        netIntervalsJson: "[]",
      },
    )
  }
  return out
}

/** Tramos del payload (segundos ART) → intervalos en ms para unión/solapado. */
export function parseDayIntervals(json: string): Array<{ startMs: number; endMs: number }> {  return parseDaySecondIntervals(json).map((pair) => ({ startMs: pair.start * 1000, endMs: pair.end * 1000 }))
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

/**
 * Neto EFECTIVO (migración 116): sin doble conteo entre iniciativas. Si la fila
 * todavía no tiene el cálculo (NULL) cae al neto crudo — el fix no depende del
 * backfill para leerse.
 */
export function rowEffectiveSeconds(row: {
  net_effective_seconds?: number | null
  net_seconds: number | null
  intervals_json: string
}): number {
  if (row.net_effective_seconds !== null && row.net_effective_seconds !== undefined) {
    return Math.max(0, Number(row.net_effective_seconds))
  }
  return rowNetSeconds(row)
}

/** Tramos netos efectivos, con el mismo fallback que {@link rowEffectiveSeconds}. */
export function rowEffectiveIntervalsJson(row: {
  net_effective_intervals_json?: string | null
  net_intervals_json: string | null
  intervals_json: string
}): string {
  if (row.net_effective_intervals_json) return row.net_effective_intervals_json
  return rowNetIntervalsJson(row)
}
