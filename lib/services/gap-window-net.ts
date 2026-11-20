/**
 * Neto DISCOUNTABLE de una ventana de bache, en minutos (auditoría de
 * justificación 2026-09-30).
 *
 * POR QUÉ EXISTE (defecto corregido): el guard de creación y el clamp de
 * escritura (`checkStackCap` / `createJustification`) topeaban la justificación
 * con `netMinutesOfWindowHM(from, to)` — el neto del SPAN de la ventana. Con el
 * modelo "bache overtime in-tarea" eso es INCORRECTO para la ventana INTRA: su
 * `from/to` es el span completo de la fila de planilla pero sus `seconds` son el
 * REMANENTE `net − M`. El tope quedaba M minutos más alto que el bache real, así
 * que una llamada directa (o un cliente viejo) dejaba un registro de 30′ sobre un
 * bache de 27′: los totales no se rompían (el read cape con `min(minutes,
 * justificado)`) pero el REGISTRO mentía, que es justo lo que el histórico de
 * justificaciones tiene que reconstruir.
 *
 * La fórmula es la MISMA que usan los lectores, con el único insumo que la
 * ventana no lleva posto: las reuniones (`busy`).
 *
 *   inter  planilla   `effectiveGapSeconds(from, to, busy)`   = `buildGapDetails`
 *   intra  planilla   `effectiveGapSeconds(spanFila, busy) − M` = `buildIntraBacheDetails`
 *   inter/self plataforma  `netSecondsOfWindowHM − overlapBusy`  = `buildNetGaps`
 *
 * `netSecondsOfWindowHM` (span − almuerzo − breaks) es el término post-split que
 * usan las tres, así que las tres caen en la misma fórmula. Cuando la ventana no
 * matchea ninguna ventana de bache vigente devuelve `null`: el caller decide
 * (crear una justificación huérfana sigue siendo una operación válida; lo que no
 * puede es inventar un neto).
 *
 * Server-only (lee planilla / calendario). Se usa solo en el CAMINO DE ESCRITURA
 * de la justificación: los lectores ya traen el neto en su propia ventana.
 */
import {
  BACHE_MIN_SECONDS,
  bacheMinutes,
  type MeetingBusyInterval,
} from "@/lib/domain/baches"
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { toArgTime } from "@/lib/domain/date"
import {
  artDateMidnightMs,
  buildNetGaps,
  collapseSameStartSessions,
  msToArtDaySeconds,
  toInterval,
} from "@/lib/domain/seguimiento"
import { listMeetingsByPersonsAndDates } from "@/lib/db/repos/meetings-switch"
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets-switch"
import { getTaskById } from "@/lib/db/repos/tasks-switch"
import { isSupabaseTaskId } from "@/lib/db/repos/gap-justifications-switch"
import {
  getInitiativeToleranceSeconds,
  listDeliveriesByRangeAndSchema,
} from "@/lib/db/repos/initiatives-switch"
import { preloadRpcMatches } from "@/lib/db/repos/rpc-links-switch"
import {
  buildBusyIndex,
  buildGapDetails,
  effectiveGapSeconds,
  resolveIntraToleranceSeconds,
} from "@/lib/services/task-sheets"

export type WindowNetQuery = {
  taskId: string
  /** `member_id` de planilla (obligatorio en sheets, "" en Supabase). */
  memberId: string
  /** `people.id` en Supabase; ignorado en planilla. */
  personId: string | null
  gapDate: string
  /** Ventana justificada en "HH:MM" (la misma que se persiste). */
  windowFrom: string
  windowTo: string
}

/**
 * Neto discountable de la ventana en minutos canónicos (`bacheMinutes`), o
 * `null` si la ventana no es un bache vigente. Con más de una ventana que
 * matchea la misma clave devuelve el MENOR neto: nunca se autoriza a
 * justificar más que la ventana más chica que comparten.
 */
export async function resolveBacheWindowNetMinutes(query: WindowNetQuery): Promise<number | null> {
  const windowFrom = normalizeGapHM(query.windowFrom)
  const windowTo = normalizeGapHM(query.windowTo)
  if (!windowFrom || !windowTo || windowFrom === windowTo) return null
  const fromSec = hhmmToSeconds(windowFrom)
  const toSec = hhmmToSeconds(windowTo)
  if (fromSec === null || toSec === null || !(toSec > fromSec)) return null
  if (isSupabaseTaskId(query.taskId)) {
    return supabaseWindowNetMinutes(query, windowFrom, windowTo)
  }
  return sheetWindowNetMinutes(query, windowFrom, windowTo)
}

/**
 * Neto de una ventana de PLATAFORMA: recomputa el día del schema (mismas
 * entregas, colapso de sesiones, reuniones y tolerancia intra de la iniciativa)
 * y devuelve los minutos de la ventana contada que matchea `from/to`. El
 * remanente intra (`net − M`) queda así capado a lo que el lector muestra.
 */
async function supabaseWindowNetMinutes(
  query: WindowNetQuery,
  windowFrom: string,
  windowTo: string,
): Promise<number | null> {
  const personId = (query.personId ?? "").trim()
  if (!personId) return null
  const schemaId = query.taskId.slice("supabase:".length)
  if (!schemaId) return null
  const deliveries = await listDeliveriesByRangeAndSchema(query.gapDate, query.gapDate, schemaId)
  if (deliveries.length === 0) return null
  const matches = await preloadRpcMatches(
    deliveries.map((delivery) => ({
      rpcUsername: delivery.rpc_username,
      rpcFullName: delivery.rpc_full_name,
    })),
  )
  const own = deliveries.filter(
    (delivery) => matches.get(delivery.rpc_username.trim().toLowerCase())?.personId === personId,
  )
  if (own.length === 0) return null
  const intervals: Array<{
    startMs: number
    endMs: number
    key: string | null
    source: string
    initiativeName: string | null
    sessionSubmitsMs?: readonly number[]
  }> = []
  for (const delivery of collapseSameStartSessions(own)) {
    const interval = toInterval(
      delivery.submitted_at,
      delivery.duration_seconds,
      (delivery as { session_submits_ms?: readonly number[] }).session_submits_ms,
    )
    if (!interval) continue
    intervals.push({
      ...interval,
      key: delivery.schema_id ?? null,
      source: "supabase",
      initiativeName: delivery.initiative_name ?? null,
    })
  }
  if (intervals.length === 0) return null
  const tolerance = await getInitiativeToleranceSeconds(schemaId)
  const midnight = artDateMidnightMs(query.gapDate)
  const busySec = await meetingsOfPersonDay(personId, query.gapDate)
  const busy =
    midnight === null
      ? []
      : busySec.map((meeting) => ({
          fromMs: midnight + meeting.startSec * 1000,
          toMs: midnight + meeting.endSec * 1000,
        }))
  const net = buildNetGaps(intervals, {
    thresholdSeconds: BACHE_MIN_SECONDS,
    intraToleranceSeconds: tolerance,
    ...(busy.length > 0 ? { busy } : null),
  })
  let best: number | null = null
  for (const gap of net.counted) {
    const from = toArgTime(new Date(gap.fromMs))
    const to = toArgTime(new Date(gap.toMs))
    if (from !== windowFrom || to !== windowTo) continue
    const minutes = bacheMinutes(gap.seconds)
    best = best === null ? minutes : Math.min(best, minutes)
  }
  return best
}

/** Minutos de la VENTANA que el reader lista para (task, member, date). */
async function sheetWindowNetMinutes(
  query: WindowNetQuery,
  windowFrom: string,
  windowTo: string,
): Promise<number | null> {
  const memberId = (query.memberId ?? "").trim()
  if (!memberId) return null
  const rows = (await listSheetRowsByDates(query.taskId, [query.gapDate])).filter(
    (row) => row.memberId === memberId,
  )
  if (rows.length === 0) return null
  const busyByMemberDate = await buildBusyIndex(rows)
  const busy = busyByMemberDate.get(`${memberId}|${query.gapDate}`) ?? []
  const candidates: number[] = []

  // 1) Huecos INTER: los mismos que `buildGapDetails` + el filtro `>= 10 min`
  //    de `getBacheWindowsCore`.
  for (const gap of buildGapDetails(rows, 0, busyByMemberDate, Infinity, 0).get(memberId)?.get(query.gapDate) ?? []) {
    if (gap.seconds < BACHE_MIN_SECONDS) continue
    if (normalizeGapHM(gap.from) !== windowFrom || normalizeGapHM(gap.to) !== windowTo) continue
    candidates.push(bacheMinutes(Math.max(0, effectiveGapSeconds(gap.from, gap.to, busy))))
  }

  // 2) Baches INTRA: la ventana es el SPAN de la fila y el neto es el remanente
  //    `net − M` (el mismo veredicto que `buildIntraBacheDetails`).
  const task = await getTaskById(query.taskId)
  const tolerance = resolveIntraToleranceSeconds(task?.maxGapToleranceSeconds)
  const seenSpans = new Set<string>()
  for (const row of rows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    const spanKey = `${row.timestampStart}|${row.timestampEnd}`
    if (seenSpans.has(spanKey)) continue
    seenSpans.add(spanKey)
    if (normalizeGapHM(row.timestampStart) !== windowFrom || normalizeGapHM(row.timestampEnd) !== windowTo) {
      continue
    }
    const net = effectiveGapSeconds(row.timestampStart, row.timestampEnd, busy)
    if (!Number.isFinite(net) || net - tolerance < BACHE_MIN_SECONDS) continue
    candidates.push(bacheMinutes(Math.max(0, Math.round(net - tolerance))))
  }

  if (candidates.length === 0) return null
  return Math.min(...candidates)
}

/** Reuniones de la persona en el día, en segundos del día ART (para el overlap). */
async function meetingsOfPersonDay(
  personId: string | null,
  date: string,
): Promise<MeetingBusyInterval[]> {
  const clean = (personId ?? "").trim()
  if (!clean) return []
  try {
    const meetings = await listMeetingsByPersonsAndDates([clean], [date])
    const out: MeetingBusyInterval[] = []
    for (const meeting of meetings) {
      const startSec = msToArtDaySeconds(new Date(meeting.start).getTime())
      const endSec = msToArtDaySeconds(new Date(meeting.end).getTime())
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || !(endSec > startSec)) continue
      out.push({ startSec, endSec })
    }
    return out
  } catch {
    // Best-effort: sin reuniones el neto es el mayor posible (fail-open del
    // tope, nunca del descuento: el read igual capa al `seconds` de la ventana).
    return []
  }
}

/** "HH:MM" → segundos desde medianoche ART; null si no parsea o está invertido. */
function hhmmToSeconds(value: string): number | null {
  const match = value.match(/^(\d{2}):(\d{2})$/)
  if (!match) return null
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (!Number.isFinite(hours) || !Number.isFinite(minutes) || hours > 23 || minutes > 59) return null
  return hours * 3600 + minutes * 60
}
