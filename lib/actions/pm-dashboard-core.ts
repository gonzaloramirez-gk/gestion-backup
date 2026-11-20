/**
 * Server-side core para las ventanas de bache del dashboard PM.
 *
 * Extraído del wrapper `"use server"` para poder testearlo sin contexto de
 * Next (cookies()/revalidatePath) — mismo patrón que reorder-core. El action
 * en `lib/actions/pm-dashboard.ts` solo delega acá.
 */
import { queryOne } from "@/lib/db/query-switch"
import { BACHE_MIN_SECONDS, accumulateCortitoBucketsByMemberDate, bacheMinutes, clampedExcessJustificationSeconds, netRangesOfGapSec, parseBacheDaySeconds, type ExcessBucket, type ExcessPeriod, type MeetingWindowMs, type PauseCutReason } from "@/lib/domain/baches"
import { eachDateInRange, isISODate, toArgTime } from "@/lib/domain/date"
import type { TaskGapDetail } from "@/lib/domain/sheet"
import { platformDayExcessGapRanges } from "@/lib/domain/delivery-daily"
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets-switch"
import { listMeetingsByPersonsAndDates } from "@/lib/db/repos/meetings-switch"
import { listDeliveriesByRangeAndSchema } from "@/lib/db/repos/initiatives-switch"
import { getInitiativeToleranceSeconds } from "@/lib/db/repos/initiatives-switch"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { loadExternalWorkByPersonByDate } from "@/lib/services/seguimiento"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { buildNetGaps, collapseSameStartSessions, msToArtDaySeconds, toInterval } from "@/lib/domain/seguimiento"
import { artDateMidnightMs, parseSheetRangeMs, parseSheetTimestampMs, unionCoverage, unionCoverNames } from "@/lib/domain/seguimiento"
import {
  gapExcessJustificationKey,
  gapJustificationKey,
  listActiveExcessForTaskMember,
  listActiveExcessForTaskPerson,
  listActiveForTaskMember,
  listActiveForTaskPerson,
  listVoidedForTaskMember,
  listVoidedForTaskPerson,
  type GapJustification,
} from "@/lib/db/repos/gap-justifications-switch"
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { buildBusyIndex, buildGapDetails, buildIntraBacheDetails, buildIntraExcessRanges, gapBetweenRows, intraBacheWindowsByMemberDate, isCoveredByWindows, loadSheetCoverageForMembers, resolveIntraToleranceSeconds, secondsOfDay, type BusyInterval } from "@/lib/services/task-sheets"
import { loadProductivityWindowsByPersonDay } from "@/lib/services/productivity-hours-windows"
import { computeSheetExcessBuckets } from "@/lib/services/gap-excess"


export type BacheWindow = {
  /** Jornada (fecha de task_sheet_rows, wall-clock local). */
  date: string
  /** Inicio del bache (HH:00) — fin de la tarea anterior. */
  from: string
  /** Fin del bache (HH:00) — inicio de la tarea siguiente. */
  to: string
  minutes: number
  /**
   * Origen canónico Supabase (2026-09-14): "self" = en-tarea (tarea abierta
   * net>=10min), "gap" = entre-tareas (espera neta>=10min). Solo Supabase lo
   * setea (viene de `buildNetGaps` kind); planilla queda undefined (su
   * `buildGapDetails`/`computeBacheWindows` no taggea intra vs inter).
   * La UI pinta "En tarea"/"Entre tareas" solo cuando está definido.
   */
  kind?: "self" | "gap"
  /**
   * Cortes UI anti-sesgo (2026-09-14, SOLO render, solo Supabase self):
   * tramos netos cuando el bache cruza una pausa. La ventana sigue siendo UNA
   * entrada (totales intactos); el diálogo pinta el header
   * ("corta en almuerzo" / "corta en break …") + subfilas por tramo. Ausente
   * en Sheets y en gap/self sin cruce. Cada pieza lleva `cuts`; el padre
   * lleva `cuts` para el header.
   */
  pieces?: Array<{ from: string; to: string; minutes: number; cuts?: PauseCutReason[] }>
  /** Motivos de las pausas que cortaron el self (para el header). */
  cuts?: PauseCutReason[]
  /**
   * Transición A→B del gap inter (rotación 2026-09-14, informativa): nombres
   * display + isRotation (el destino ya apareció en el día) + crossSource
   * (planilla↔Supabase). Solo Supabase la setea (viene de `buildNetGaps`
   * transition); planilla queda undefined. La UI la etiqueta
   * "Rotación: X → Y" (+ "vuelve a X") y "Planilla → Supabase" sin tocar
   * totales.
   */
  fromInitiative?: string | null
  toInitiative?: string | null
  isRotation?: boolean
  crossSource?: boolean
  /**
   * Ventana PADRE del hueco partido por una pausa (almuerzo/break, HH:MM):
   * `buildNetGaps` emite los tramos como ventanas hijas y la justificación se
   * guarda sobre el PADRE que ve el usuario. El match de justificaciones cae a
   * esta clave cuando la exacta no matchea (paridad con `buildNetGaps` y
   * `buildSingleModalGaps`). Ausente en self y en planilla.
   */
  gapGroupFrom?: string
  gapGroupTo?: string
}

/**
 * Justificación activa anclada a la ventana (misma tupla task/member|person/
 * fecha/desde/hasta) + permisos del viewer, resueltos en el server. La PM
 * siempre recibe canJustify/canVoid en false (solo lectura).
 */
export type VoidedBacheJustification = {
  id: string
  motive: string
  link: string | null
  authorName: string | null
  createdAt: string
  voidedAt: string | null
}

export type JustifiedBacheWindow = BacheWindow & {
  justification: {
    id: string
    motive: string
    link: string | null
    authorUserId: string
    authorName: string | null
    createdAt: string
    /** Minutos de ESTA fila (la primaria es la más nueva del apilado). */
    minutes: number
  } | null
  /**
   * Parciales activos apilados en ESTA ventana (orden creación ASC, aditivo:
   * el display/void existente que lee `justification` sigue funcionando).
   */
  justifications: Array<{
    id: string
    motive: string
    link: string | null
    authorUserId: string
    authorName: string | null
    createdAt: string
    minutes: number
  }>
  /** Suma apilada capeada al neto de la ventana. */
  justifiedMinutes: number
  /** Neto pendiente = `minutes` − `justifiedMinutes` (≥ 0). */
  pendingMinutes: number
  /** Anuladas de la MISMA ventana (ciclos justificar→anular→justificar), solo lectura. */
  voidedJustifications: VoidedBacheJustification[]
  canJustify: boolean
  canVoid: boolean
}

/**
 * Hueco cubierto por trabajo en OTRA iniciativa (cambio de iniciativa): NO es
 * bache, así que viaja aparte de `windows` (fuera de todo total) para que el
 * diálogo pueda explicar el porqué. `coveredBy` son nombres display.
 */
export type BacheSwitchWindow = {
  date: string
  from: string
  to: string
  seconds: number
  coveredBy: string[]
  /**
   * Extremos EXACTOS (ms UTC) de la envolvente. `from`/`to` están truncados al
   * minuto para el display; la cobertura del diálogo necesita los ms exactos,
   * si no redondea de más y su total no cierra con el header (27 s de deriva en
   * el caso Maria Moyano 2026-11-03). Ausente = se deriva de `from`/`to`.
   */
  fromMs?: number
  toMs?: number
  /**
   * Tramos EXACTOS que componen el switch (prorrateo 2026-10-20). El `from/to`
   * del switch es la envolvente para el display; la cobertura del diálogo usa
   * estos tramos para no sobre-cubrir los huecos intermedios.
   */
  parts?: Array<{ from: string; to: string; seconds: number; fromMs?: number; toMs?: number }>
}

/**
 * Justificación activa HUÉRFANA: la fila de planilla es trabajo, así que su
 * ventana ya no es un bache. La justificación guardada (creada cuando el
 * modal listaba la ventana intra-tarea) no aplica a ninguna ventana vigente:
 * viaja aparte, NO suma a ningún total y solo puede anularse. Mismo gate de
 * autoría que las ventanas (`canVoid` = supervisor autor).
 */
export type OrphanBacheJustification = {
  id: string
  /** Jornada de la justificación (YYYY-MM-DD). */
  date: string
  /** Extremo desde de la ventana huérfana (HH:MM). */
  from: string
  /** Extremo hasta de la ventana huérfana (HH:MM). */
  to: string
  /** Minutos registrados de la fila. */
  minutes: number
  motive: string
  link: string | null
  authorName: string | null
  createdAt: string
  canVoid: boolean
}

/**
 * Pieza del audit "Ver cortitos" servida por el server (fix PM 2026-10-11):
 * las MISMAS piezas que alimentan los buckets (post-gates de cobertura y
 * clasificación), para que el diálogo arme el desplegable con
 * `groupTimelineGapsByExcessBucket` — la misma agrupación que las superficies
 * con timeline cargada. Las cubiertas por otra iniciativa NO se emiten (son
 * switches, no exceso).
 */
export type BacheAuditGapPiece = {
  /** Jornada de la pieza (fecha ART). */
  date: string
  fromIso: string
  toIso: string
  seconds: number
  /** "self" = remanente intra (en tarea), "gap" = hueco entre tareas. */
  kind: "self" | "gap"
  /** Remanente intra (`net − M`): el tope de tarea YA está descontado. */
  alreadyNetted?: boolean
  /**
   * Inicio del REMANENTE para asignar el período del bucket (el remanente
   * puede empezar después del inicio de la tarea). Solo intra. La ventana
   * visible sigue siendo `fromIso`/`toIso` (span completo de la tarea).
   */
  periodFromIso?: string
  /**
   * Neto post-pausas del hueco PADRE (gate R4.3 del agrupador): un tramo
   * sub-10-min de un padre bache (≥ 10 min) no lista — misma semántica que la
   * timeline del cliente. Ausente = tramo único.
   */
  parentNetSeconds?: number
  /** Ventana (o su padre) con justificación de ventana activa. */
  justified?: boolean
}

export type BacheWindowsResult =
  | {
      ok: true
      data: {
        windows: JustifiedBacheWindow[]
        /** Huecos cubiertos por otra iniciativa (no son baches, no totalizan). */
        switches: BacheSwitchWindow[]
        /**
         * Justificaciones activas cuyo anclaje no matchea ninguna ventana
         * vigente (hoy: las creadas sobre el bache intra-tarea de una fila,
         * que dejó de ser bache). Se listan aparte, NO suman a `totalMinutes`
         * y son anulables por su autor.
         */
        orphanJustifications: OrphanBacheJustification[]
        /**
         * Exceso acumulado por período (rework-baches T4.3/T5.2, R2/R6.1/R7):
         * piezas sub-10-min por encima del máximo tolerable de la tarea,
         * acumuladas dentro de los períodos de trabajo y capeadas a 1 h por
         * período. `justifiedMinutes`/`pendingMinutes`/`canJustify` ya reflejan
         * las justificaciones de exceso (083) con el clamp O2.
         */
        excess: BacheExcessWindow[]
        /**
         * Piezas del audit "Ver cortitos" (fix PM 2026-10-11): la MISMA
         * extracción que alimenta los buckets, con cobertura ya filtrada. El
         * diálogo las agrupa por período con `groupTimelineGapsByExcessBucket`
         * cuando no recibe un audit pre-construido (superficies PM sin
         * timeline cargada).
         */
        auditGaps: BacheAuditGapPiece[]
        /** Máximo tolerable (M) usado en las piezas: etiqueta del tope. */
        auditToleranceSeconds: number
        /**
         * Reuniones de Calendar del rango (ms UTC + fecha ART), ya restadas de
         * `windows`/`excess`. El diálogo las reenvía a `buildSingleModalGaps`
         * para que su lista ≥10′ use la MISMA exclusión (paridad header ↔ modal:
         * un bache con reunión no cuenta). Ausente/`[]` = sin reuniones.
         */
        meetings?: BacheMeetingWindow[]
        totalMinutes: number
        thresholdMinutes: number
      }
    }
  | { ok: false; error: string }

/** Reunión de Calendar de la persona en una fecha ART (ms UTC). */
export type BacheMeetingWindow = { date: string; fromMs: number; toMs: number }

/**
 * Fila ACTIVA de justificación de exceso (083) que compone un bucket: lo que
 * el diálogo necesita para pintar motivo/link y ANULAR por id (el server ya
 * soporta create y void). `authorUserId` viaja para el gate `canVoid` del
 * viewer, igual que en las justificaciones de ventana.
 */
export type BacheExcessJustification = {
  id: string
  minutes: number
  motive: string
  link: string | null
  authorUserId: string
  authorName: string | null
  createdAt: string
}

/**
 * Exceso de UN período de la persona en la tarea (fecha + período). `seconds`
 * ya viene capeado a 1 h por (persona, tarea, fecha, período) (R2).
 */
export type BacheExcessWindow = {
  /** Jornada del exceso (YYYY-MM-DD, wall-clock local). */
  date: string
  /** Período del bucket: mañana 09:15–13:00 / tarde 14:00–17:00 ART. */
  period: ExcessPeriod
  /** Segundos de exceso del período (post-tope). */
  seconds: number
  /**
   * Minutos justificados del período: suma apilada de las filas activas
   * `anchor_kind='excess'` (083), capeada al bucket con el clamp O2.
   */
  justifiedMinutes: number
  /** Minutos pendientes = `seconds` − justificado (≥ 0, R6.2/R7.3). */
  pendingMinutes: number
  /** El viewer (supervisor dueño) puede justificar este bucket si queda pendiente. */
  canJustify: boolean
  /** El viewer (supervisor autor) puede anular alguna fila activa del bucket. */
  canVoid: boolean
  /**
   * Filas activas apiladas del bucket (orden creación ASC): motivo/link para
   * render y `id` para anular. El diálogo ya no tiene que re-consultar.
   */
  justifications: BacheExcessJustification[]
}

/** Viewer resuelto por el action wrapper desde la sesión (null = sin sesión). */
export type BacheViewer = { userId: string; role: string } | null

type RowStamp = {
  memberId: string
  date: string
  timestampStart: string
  timestampEnd: string
}

/**
 * Ventanas de bache desde las rows ya cargadas — delega al splitter canónico
 * (`gapBetweenRows` → `splitGapByWindows`, fin→inicio, lote, almuerzo/breaks
 * con gracia/exactos, reuniones como input aditivo) con AGRUPACIÓN POR DÍA:
 * la jornada termina a las 18:00 y el gap entre la última tarea de un día y
 * la primera del siguiente NUNCA es un bache. Piso canónico
 * `thresholdSeconds` 10 min (el umbral por tarea solo aplica si es mayor).
 */
export function computeBacheWindows(
  rows: Array<{ start: string; end: string | null }>,
  memberId: string,
  thresholdSeconds: number,
  busy: ReadonlyMap<string, BusyInterval[]> = new Map(),
): BacheWindow[] {
  const effectiveThreshold = Math.max(thresholdSeconds, BACHE_MIN_SECONDS)
  const stamps: RowStamp[] = rows
    .filter((row) => row.start && row.end)
    .map((row) => ({
      memberId,
      date: row.start.slice(0, 10),
      timestampStart: row.start,
      timestampEnd: row.end as string,
    }))

  const byDate = new Map<string, RowStamp[]>()
  for (const stamp of stamps) {
    const list = byDate.get(stamp.date)
    if (list) list.push(stamp)
    else byDate.set(stamp.date, [stamp])
  }

  const windows: BacheWindow[] = []
  for (const [date, group] of byDate) {
    if (group.length < 2) continue
    group.sort((a, b) =>
      a.timestampStart < b.timestampStart ? -1 : a.timestampStart > b.timestampStart ? 1 : 0,
    )
    const busyOfDay = busy.get(`${memberId}|${date}`)
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1]
      const curr = group[i]
      const seconds = gapBetweenRows(prev.timestampEnd, curr.timestampStart, curr.timestampEnd, busyOfDay)
      if (Number.isNaN(seconds) || seconds < effectiveThreshold) continue
      // Fin de la ventana: en el caso lote (OVERLAP real, `curr.start <
      // prev.finish`) el gap real va del finish anterior al finish actual; con
      // `curr.start === prev.finish` (filas que se tocan) el `to` es el propio
      // inicio → ventana de ancho cero. MISMA regla que `buildGapDetails`.
      const to =
        secondsOfDay(curr.timestampStart) >= secondsOfDay(prev.timestampEnd)
          ? curr.timestampStart
          : curr.timestampEnd
      windows.push({
        date,
        from: prev.timestampEnd.slice(11, 16),
        to: to.slice(11, 16),
        minutes: bacheMinutes(seconds),
      })
    }
  }
  windows.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))
  return windows
}

/**
 * Ventanas Supabase de una persona en una iniciativa: delega al builder
 * canónico (`buildNetGaps` + piso `thresholdSeconds` 10 min, raw preservado).
 * No toca planillas ni busy-index de sheets. Persona vía `preloadRpcMatches`
 * compartido (rpc_username → email → manual). PM siempre read-only
 * (canJustify=false para rol no-supervisor; el supervisor conserva su gate).
 */
async function getSupabaseBacheWindows(
  taskId: string,
  personId: string,
  desde: string,
  hasta: string,
  viewer: BacheViewer,
): Promise<BacheWindowsResult> {
  const schemaId = taskId.slice("supabase:".length)
  if (!schemaId || !personId.trim() || !isISODate(desde) || !isISODate(hasta)) {
    return { ok: false, error: "Parámetros inválidos." }
  }
  const cleanPersonId = personId.trim()
  const deliveries = await listDeliveriesByRangeAndSchema(desde, hasta, schemaId)
  // Tolerancia intra de la iniciativa (085): modelo planilla — el remanente
  // `net − M` de cada tarea es el bache/cortito; los primeros M son trabajo.
  const toleranceSeconds = await getInitiativeToleranceSeconds(schemaId)
  // Sin entregas NO hay early-return: aunque no haya ventanas, el rango puede
  // tener justificaciones activas cuya ventana dejó de ser bache (el flujo se
  // movió a otra fuente/día) — se leen y se exponen como huérfanas anulables,
  // nunca silenciadas. El resto del builder con `byDay` vacío es no-op.
  const matches = await preloadRpcMatches(
    deliveries.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
  )
  // Colapso de sesiones con el MISMO arranque derivado (2026-10-15): la
  // plataforma puede emitir dos task_id para la misma sesión; sin colapso el
  // self-bache de la franja se cuenta dos veces (caso ext_reynoale).
  const own = collapseSameStartSessions(
    deliveries.filter((d) => matches.get(d.rpc_username.trim().toLowerCase())?.personId === cleanPersonId),
  )
  const byDay = new Map<string, typeof own>()
  for (const delivery of own) {
    const list = byDay.get(delivery.art_date)
    if (list) list.push(delivery)
    else byDay.set(delivery.art_date, [delivery])
  }

  // Ventana + segundos exactos en PAR (el sort posterior no debe desalinearlos:
  // el permitido flexible cape a la ventana y una permutación cruzaría los
  // segundos entre ventanas).
  const built: Array<{ window: JustifiedBacheWindow; seconds: number }> = []
  // Tramos EXACTOS cubiertos (prorrateo): se coalescen recién para el display.
  const switchHits: Array<{
    date: string
    fromMs: number
    toMs: number
    seconds: number
    names: string[]
    groupFromMs?: number
    groupToMs?: number
  }> = []
  // Huecos del modelo de EXCESO por día (rework-baches F6.5, R9.1): los mismos
  // intervalos/busy que el bache, extraídos con el canónico compartido.
  const excessGapsByDay = new Map<string, ReturnType<typeof platformDayExcessGapRanges>>()
  // Intervalos PROPIOS por día (ms, sin dedupe): contexto del día para el
  // predicado compartido `unionCoverNames` (idle-filter de la cobertura).
  const ownMsByDay = new Map<string, Array<{ startMs: number; endMs: number }>>()
  // Reuniones de la persona en el rango en UNA query (exclusión total
  // 2026-09-16): el bache con reunión no cuenta en el diálogo Supabase
  // (espejo del overview; lunch primero en el splitter, meeting después).
  const busyByDay = new Map<string, MeetingWindowMs[]>()
  try {
    const dayArts = [...byDay.keys()].filter((d) => d >= desde && d <= hasta)
    if (dayArts.length > 0) {
      const meetings = await listMeetingsByPersonsAndDates([cleanPersonId], dayArts)
      for (const m of meetings) {
        const fromMs = new Date(m.start).getTime()
        const toMs = new Date(m.end).getTime()
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) continue
        const list = busyByDay.get(m.dateArt)
        if (list) list.push({ fromMs, toMs })
        else busyByDay.set(m.dateArt, [{ fromMs, toMs }])
      }
    }
  } catch {
    // Best-effort: sin reuniones, las ventanas quedan como antes.
  }
  // Cobertura externa (decisión 2026-10-20): MISMA fuente que la timeline y el
  // PM overview — otros schemas + trabajo de PLANILLA + captcha, con idle-spans
  // excluidos por el loader compartido. Antes el modal del servidor solo veía
  // otros schemas/captcha y divergía del PM cuando había cobertura de planilla.
  const coverByDay = new Map<string, Array<{ startSec: number; endSec: number; name: string }>>()
  if (byDay.size > 0) {
    const roster = await listMembersGlobalWithPerson()
    const externalByDate = await loadExternalWorkByPersonByDate(
      desde,
      hasta,
      schemaId,
      new Set([cleanPersonId]),
      undefined,
      undefined,
      roster,
    )
    for (const [date, byPerson] of externalByDate) {
      const intervals = byPerson.get(cleanPersonId) ?? []
      const entries: Array<{ startSec: number; endSec: number; name: string }> = []
      for (const interval of intervals) {
        const startSec = msToArtDaySeconds(interval.startMs)
        const endSec = msToArtDaySeconds(interval.endMs)
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
        entries.push({
          startSec,
          endSec,
          name: interval.initiativeName?.trim() ? interval.initiativeName : "otra iniciativa",
        })
      }
      if (entries.length > 0) coverByDay.set(date, entries)
    }
  }

  // Horas de productividad declaradas (migración 124): misma exclusión que una
  // reunión de Calendar en el motor de este dashboard.
  const productivityByDay = new Map<string, MeetingWindowMs[]>()
  try {
    const windows = await loadProductivityWindowsByPersonDay([cleanPersonId], desde, hasta)
    for (const [key, list] of windows) {
      const date = key.slice(cleanPersonId.length + 1)
      if (date) productivityByDay.set(date, list)
    }
  } catch {
    productivityByDay.clear()
  }

  for (const [artDay, rows] of byDay) {
    if (artDay < desde || artDay > hasta) continue
    const intervals = rows
      .map((r) => {
        const iv = toInterval(r.submitted_at, r.duration_seconds, (r as { session_submits_ms?: readonly number[] }).session_submits_ms)
        if (!iv) return null
        // Key/nombre para la transición canónica (mismo schema en este
        // grupo: sin rotación intra-grupo, passthrough cableado sin totales).
        return { ...iv, key: r.schema_id, source: "supabase", initiativeName: r.initiative_name ?? null }
      })
      .filter((iv): iv is { startMs: number; endMs: number; key: string; source: string; initiativeName: string | null; sessionSubmitsMs?: readonly number[] } => iv !== null)
      .sort((a, b) => a.startMs - b.startMs)
    // Contexto del día para `unionCoverNames` (idle-filter): los intervalos
    // PROPIOS de la persona, en ms, tal cual (sin dedupe).
    ownMsByDay.set(artDay, intervals.map((iv) => ({ startMs: iv.startMs, endMs: iv.endMs })))
    const busy = [...(busyByDay.get(artDay) ?? []), ...(productivityByDay.get(artDay) ?? [])]
    const midnight = artDateMidnightMs(artDay)
    const dayCover = coverByDay.get(artDay) ?? []
    const coverage = midnight === null || dayCover.length === 0
      ? []
      : dayCover.map((cover) => ({
          startMs: midnight + cover.startSec * 1000,
          endMs: midnight + cover.endSec * 1000,
          initiativeName: cover.name,
        }))
    const net = buildNetGaps(intervals, {
      thresholdSeconds: BACHE_MIN_SECONDS,
      intraToleranceSeconds: toleranceSeconds,
      ...(busy.length > 0 ? { busy } : null),
      ...(coverage.length > 0 ? { coverage } : null),
    })
    for (const hit of net.coverageHits) {
      switchHits.push({
        date: artDay,
        fromMs: hit.fromMs,
        toMs: hit.toMs,
        seconds: hit.seconds,
        names: [...hit.names],
        ...(hit.groupFromMs !== undefined ? { groupFromMs: hit.groupFromMs } : null),
        ...(hit.groupToMs !== undefined ? { groupToMs: hit.groupToMs } : null),
      })
    }
    excessGapsByDay.set(artDay, platformDayExcessGapRanges(intervals, busy, toleranceSeconds))
    for (const gap of net.counted) {
      built.push({
        window: {
          date: artDay,
          from: toArgTime(new Date(gap.fromMs)),
          to: toArgTime(new Date(gap.toMs)),
          minutes: bacheMinutes(gap.seconds),
          justification: null,
          justifications: [],
          justifiedMinutes: 0,
          pendingMinutes: bacheMinutes(gap.seconds),
          voidedJustifications: [],
          canJustify: false,
          canVoid: false,
          // Origen visible (self = en-tarea, gap = entre-tareas): viaja hasta
          // la UI para el badge; las piezas heredan la etiqueta del padre.
          kind: gap.kind,
          // Transición A→B (rotación/crossover, informativa): viaja hasta la
          // UI para "Rotación: X → Y" + "Planilla → Supabase" (totales intactos).
          ...(gap.transition
            ? {
                fromInitiative: gap.transition.fromInitiative,
                toInitiative: gap.transition.toInitiative,
                isRotation: gap.transition.isRotation,
                crossSource: gap.transition.crossSource,
              }
            : null),
          // Cortes UI (una sola ventana contada): self que cruza una pausa
          // (+ motivos para el header "corta en almuerzo" / "corta en break").
          ...(gap.kind === "self" && gap.pieces && gap.pieces.length > 1
            ? {
                pieces: gap.pieces.map((p) => ({
                  from: toArgTime(new Date(p.fromMs)),
                  to: toArgTime(new Date(p.toMs)),
                  minutes: bacheMinutes(p.seconds),
                  cuts: [...p.cuts],
                })),
                ...(gap.cuts && gap.cuts.length > 0 ? { cuts: [...gap.cuts] } : { cuts: [...(gap.pieces[0]?.cuts ?? [])] }),
              }
            : null),
          // Ventana PADRE del hueco (identity para el match justificación
          // padre↔tramo): viaja en HH:MM como el resto de la ventana.
          ...(gap.gapGroupFromMs !== undefined && gap.gapGroupToMs !== undefined
            ? {
                gapGroupFrom: toArgTime(new Date(gap.gapGroupFromMs)),
                gapGroupTo: toArgTime(new Date(gap.gapGroupToMs)),
              }
            : null),
        },
        seconds: gap.seconds,
      })
    }
  }
  built.sort((a, b) => b.window.date.localeCompare(a.window.date) || b.window.from.localeCompare(a.window.from))

  const windows: JustifiedBacheWindow[] = built.map((item) => item.window)
  // Huecos cubiertos por otra iniciativa (prorrateados): van APARTE (no son
  // baches, no totalizan). Se agrupan por ventana padre: el switch muestra la
  // envolvente + segundos reales, y `parts` conserva los tramos exactos para
  // que el diálogo no sobre-cubra los huecos intermedios.
  const switchGroups = new Map<string, typeof switchHits>()
  for (const hit of switchHits) {
    const key = `${hit.date}|${hit.groupFromMs ?? hit.fromMs}|${hit.groupToMs ?? hit.toMs}`
    const list = switchGroups.get(key)
    if (list) list.push(hit)
    else switchGroups.set(key, [hit])
  }
  const switches: BacheSwitchWindow[] = []
  for (const hits of switchGroups.values()) {
    hits.sort((a, b) => a.fromMs - b.fromMs)
    const seconds = hits.reduce((sum, hit) => sum + hit.seconds, 0)
    const names: string[] = []
    for (const hit of hits) for (const name of hit.names) if (!names.includes(name)) names.push(name)
    switches.push({
      date: hits[0]!.date,
      from: toArgTime(new Date(hits[0]!.fromMs)),
      to: toArgTime(new Date(hits[hits.length - 1]!.toMs)),
      seconds,
      // Extremos exactos: el display va truncado al minuto, la cobertura del
      // diálogo necesita los ms (ver `BacheSwitchWindow.fromMs`).
      fromMs: hits[0]!.fromMs,
      toMs: hits[hits.length - 1]!.toMs,
      coveredBy: names,
      ...(hits.length > 1
        ? {
            parts: hits.map((hit) => ({
              from: toArgTime(new Date(hit.fromMs)),
              to: toArgTime(new Date(hit.toMs)),
              seconds: hit.seconds,
              fromMs: hit.fromMs,
              toMs: hit.toMs,
            })),
          }
        : null),
    })
  }
  switches.sort(
    (a, b) =>
      b.date.localeCompare(a.date) ||
      a.from.localeCompare(b.from),
  )
  const totalSeconds = built.reduce((sum, item) => sum + item.seconds, 0)

  // Exceso de plataforma (modelo bache-overtime-in-tarea 2026-09-30, R9.1):
  // buckets por (fecha, período) con el piso M (`G <= M` transición, `M < G <
  // 600` cortito = `G` completo), el gate por hueco (R4.3) y la cobertura
  // cross-schema (`coverByDay` = trabajo de la persona en OTROS schemas ese día:
  // un hueco cubierto es un cambio, no tiempo muerto). MISMO acumulador que
  // planilla, con la tolerancia PROPIA de la iniciativa (085, no la constante).
  // Veredicto de cobertura del exceso (cubierto = cambio, no tiempo muerto):
  // MISMO predicado para los buckets y para el audit "Ver cortitos".
  const isExcessCovered = (_personKey: string, date: string, fromSec: number, toSec: number): boolean => {
    const dayCover = coverByDay.get(date) ?? []
    if (dayCover.length === 0) return false
    const midnight = artDateMidnightMs(date)
    if (midnight === null) return isCoveredByWindows(fromSec, toSec, dayCover)
    return (
      unionCoverNames(
        midnight + fromSec * 1000,
        midnight + toSec * 1000,
        dayCover.map((cover) => ({
          startMs: midnight + cover.startSec * 1000,
          endMs: midnight + cover.endSec * 1000,
          initiativeName: cover.name,
        })),
        ownMsByDay.get(date) ?? [],
      ).length > 0
    )
  }
  const excessByDate =
    accumulateCortitoBucketsByMemberDate(
      new Map([[cleanPersonId, excessGapsByDay]]),
      {
        maxToleranceSeconds: toleranceSeconds,
        isCovered: isExcessCovered,
      },
    ).get(cleanPersonId) ?? new Map<string, ExcessBucket[]>()
  const hasExcess = excessByDate.size > 0
  // Cualquier supervisor justifica cualquier célula (2026-10-28): el alcance
  // depende sólo del rol, no de compartir célula con la persona. Sin query
  // extra — el gate de célula anterior hacía 2-3 round-trips por diálogo.
  const isSupervisorViewer = viewer?.role === "supervisor"

  // Activas + anuladas del (task, person) en el rango: se leen SIEMPRE, haya o
  // no ventanas vigentes — una justificación puede quedar huérfana (su ventana
  // dejó de ser bache) y el diálogo tiene que poder mostrarla y anularla.
  const [active, voided] = await Promise.all([
    listActiveForTaskPerson(taskId, cleanPersonId, desde, hasta),
    listVoidedForTaskPerson(taskId, cleanPersonId, desde, hasta),
  ])
  // Apilado de parciales (spec baches-partial-justify 2026-09-21): la
  // MISMA clave puede traer varias filas activas — se agrupan, no se
  // pisa con la última.
  const byKey = new Map<string, typeof active>()
  for (const j of active) {
    const key = gapJustificationKey(j.taskId, j.memberId, j.gapDate, j.windowFrom, j.windowTo, j.personId)
    const list = byKey.get(key)
    if (list) list.push(j)
    else byKey.set(key, [j])
  }
  // Anuladas por ventana — misma clave de anclaje que las activas; los
  // extremos pasan por normalizeGapHM (idempotente en HH:MM) para reusar
  // LA MISMA normalización que el pintado barra ↔ justificación.
  const voidedByKey = new Map<string, VoidedBacheJustification[]>()
  for (const j of voided) {
    const key = gapJustificationKey(
      j.taskId,
      j.memberId,
      j.gapDate,
      normalizeGapHM(j.windowFrom),
      normalizeGapHM(j.windowTo),
      j.personId,
    )
    const list = voidedByKey.get(key)
    const entry: VoidedBacheJustification = {
      id: j.id,
      motive: j.motive,
      link: j.link,
      authorName: j.authorName,
      createdAt: j.createdAt,
      voidedAt: j.voidedAt,
    }
    if (list) list.push(entry)
    else voidedByKey.set(key, [entry])
  }
  // Audit "Ver cortitos" (fix PM 2026-10-11): piezas del exceso con el MISMO
  // veredicto de cobertura que los buckets y los MISMOS gates del acumulador
  // (`cortitoRangesOfGap`: un padre bache ≥ 10 min o una transición ≤ M no
  // aportan). El diálogo las agrupa por período con
  // `groupTimelineGapsByExcessBucket` (misma función que las superficies con
  // timeline cargada).
  const activeWindowKeys = new Set(
    active.map((j) => `${j.gapDate}|${normalizeGapHM(j.windowFrom)}|${normalizeGapHM(j.windowTo)}`),
  )
  const auditGaps: BacheAuditGapPiece[] = []
  const floorSeconds = Number.isFinite(toleranceSeconds) && toleranceSeconds > 0 ? toleranceSeconds : null
  for (const [artDay, ranges] of excessGapsByDay) {
    const midnight = artDateMidnightMs(artDay)
    if (midnight === null) continue
    for (const range of ranges) {
      // Gates del hueco PADRE (los mismos que `cortitoRangesOfGap`).
      if (!Number.isFinite(range.netSeconds) || range.netSeconds >= BACHE_MIN_SECONDS) continue
      // Remanente intra ya neto (net − M): el piso M no se re-aplica (un
      // remanente de 138 s con M=180 es cortito, no un micro ignorado).
      const netted = range.alreadyNetted === true
      if (!netted && floorSeconds !== null && range.netSeconds <= floorSeconds) continue
      if (isExcessCovered(cleanPersonId, artDay, range.fromSec, range.toSec)) continue
      const parentFrom = toArgTime(new Date(midnight + range.fromSec * 1000))
      const parentTo = toArgTime(new Date(midnight + range.toSec * 1000))
      // Intra (remanente `net − M`): UNA fila con el SPAN COMPLETO de la tarea
      // (inicio → fin) y el remanente como aporte. El usuario ve cuánto duraba
      // la tarea y cuánto de eso quedó por encima de la tolerancia; la cola
      // exacta (trabajo al inicio) no es la ventana que se justifica.
      if (netted) {
        const seconds = Math.max(0, range.netSeconds)
        if (bacheMinutes(seconds) <= 0) continue
        const justified = activeWindowKeys.has(`${artDay}|${parentFrom}|${parentTo}`)
        auditGaps.push({
          date: artDay,
          fromIso: new Date(midnight + range.fromSec * 1000).toISOString(),
          toIso: new Date(midnight + range.toSec * 1000).toISOString(),
          seconds,
          kind: "self",
          alreadyNetted: true,
          ...(range.ranges.length > 0
            ? { periodFromIso: new Date(midnight + range.ranges[0]!.fromSec * 1000).toISOString() }
            : null),
          parentNetSeconds: range.netSeconds,
          ...(justified ? { justified: true } : null),
        })
        continue
      }
      for (const piece of range.ranges) {
        const seconds = Math.max(0, piece.toSec - piece.fromSec)
        if (seconds <= 0) continue
        const pieceFrom = new Date(midnight + piece.fromSec * 1000)
        const pieceTo = new Date(midnight + piece.toSec * 1000)
        const justified =
          activeWindowKeys.has(`${artDay}|${parentFrom}|${parentTo}`) ||
          activeWindowKeys.has(`${artDay}|${toArgTime(pieceFrom)}|${toArgTime(pieceTo)}`)
        auditGaps.push({
          date: artDay,
          fromIso: pieceFrom.toISOString(),
          toIso: pieceTo.toISOString(),
          seconds,
          kind: "gap",
          // Neto del hueco PADRE: el piso M del agrupador se evalúa ahí, no por
          // tramo (paridad con planilla, que ya lo manda). Sin esto, un hueco
          // cortito partido por reuniones listaba 0 filas aunque el bucket
          // contara sus minutos.
          parentNetSeconds: range.netSeconds,
          ...(justified ? { justified: true } : null),
        })
      }
    }
  }
  // Claves de anclaje VIGENTES por ventana: la exacta del tramo + la PADRE
  // (`gapGroupFrom/To`, la que el usuario justificó cuando el hueco quedó
  // partido por una pausa). Lo que no matchea ninguna es huérfano.
  const windowKeys = new Set<string>()
  for (const window of windows) {
    windowKeys.add(
      gapJustificationKey(taskId, "", window.date, normalizeGapHM(window.from), normalizeGapHM(window.to), cleanPersonId),
    )
    if (window.gapGroupFrom && window.gapGroupTo) {
      windowKeys.add(
        gapJustificationKey(
          taskId,
          "",
          window.date,
          normalizeGapHM(window.gapGroupFrom),
          normalizeGapHM(window.gapGroupTo),
          cleanPersonId,
        ),
      )
    }
  }
  for (const window of windows) {
    const exactKey = gapJustificationKey(taskId, "", window.date, window.from, window.to, cleanPersonId)
    // Fallback a la ventana PADRE (paridad con buildNetGaps/buildSingleModalGaps):
    // la justificación se guarda sobre el hueco padre, así que un tramo hijo
    // hereda su justificado en vez de quedar pendiente.
    const parentKey =
      window.gapGroupFrom && window.gapGroupTo
        ? gapJustificationKey(
            taskId,
            "",
            window.date,
            normalizeGapHM(window.gapGroupFrom),
            normalizeGapHM(window.gapGroupTo),
            cleanPersonId,
          )
        : null
    const matches = byKey.get(exactKey) ?? (parentKey ? byKey.get(parentKey) : undefined) ?? []
    const ordered = [...matches].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const stacked = ordered.reduce((sum, j) => sum + Number(j.minutes), 0)
    // Primaria = la más nueva (el display/void existente que lee
    // `justification` sigue funcionando sin cambios).
    const primary = ordered.length > 0 ? ordered[ordered.length - 1] : null
    const justified = Math.min(window.minutes, stacked)
    window.justification = primary
      ? {
          id: primary.id,
          motive: primary.motive,
          link: primary.link,
          authorUserId: primary.authorUserId,
          authorName: primary.authorName,
          createdAt: primary.createdAt,
          minutes: Number(primary.minutes),
        }
      : null
    window.justifications = ordered.map((j) => ({
      id: j.id,
      motive: j.motive,
      link: j.link,
      authorUserId: j.authorUserId,
      authorName: j.authorName,
      createdAt: j.createdAt,
      minutes: Number(j.minutes),
    }))
    window.justifiedMinutes = justified
    window.pendingMinutes = Math.max(0, window.minutes - justified)
    window.voidedJustifications =
      voidedByKey.get(
        gapJustificationKey(taskId, "", window.date, normalizeGapHM(window.from), normalizeGapHM(window.to), cleanPersonId),
      ) ??
      (parentKey ? voidedByKey.get(parentKey) : undefined) ??
      []
    // Parcial sigue accionable mientras quede neto pendiente.
    window.canJustify = isSupervisorViewer && window.pendingMinutes > 0
    window.canVoid =
      viewer?.role === "supervisor" && ordered.some((j) => j.authorUserId === viewer.userId)
  }

  // Justificaciones HUÉRFANAS (paridad con el path de planilla): su anclaje
  // (exacto o padre) ya no matchea ninguna ventana vigente → se listan aparte,
  // NO suman a `totalMinutes` y son anulables por su autor. Nunca se silencian.
  const orphanJustifications: OrphanBacheJustification[] = []
  const orphanByKey = new Map<string, typeof active>()
  for (const j of active) {
    const key = gapJustificationKey(j.taskId, j.memberId, j.gapDate, j.windowFrom, j.windowTo, j.personId)
    if (windowKeys.has(key)) continue
    const list = orphanByKey.get(key)
    if (list) list.push(j)
    else orphanByKey.set(key, [j])
  }
  for (const [, rows] of orphanByKey) {
    const ordered = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const primary = ordered[ordered.length - 1]!
    const stacked = ordered.reduce((sum, j) => sum + Number(j.minutes), 0)
    orphanJustifications.push({
      id: primary.id,
      date: primary.gapDate,
      from: normalizeGapHM(primary.windowFrom),
      to: normalizeGapHM(primary.windowTo),
      minutes: stacked,
      motive: primary.motive,
      link: primary.link,
      authorName: primary.authorName,
      createdAt: primary.createdAt,
      canVoid: viewer?.role === "supervisor" && primary.authorUserId === viewer.userId,
    })
  }
  orphanJustifications.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))

  // Exceso por período → shape del diálogo (mismo shape que planilla): fecha
  // DESC y, dentro del día, mañana → tarde. El justificado es la suma apilada
  // de las filas activas `anchor_kind='excess'` (083) capeada al bucket con el
  // clamp O2; bache y exceso justifican INDEPENDIENTES (R7.4). Las filas viajan
  // con su id para anular desde el slider (Fase 7).
  const excessJustifications = hasExcess
    ? await listActiveExcessForTaskPerson(taskId, cleanPersonId, desde, hasta)
    : []
  const excess = buildExcessWindows(
    excessByDate,
    (date, period) => gapExcessJustificationKey(taskId, "", date, period, cleanPersonId),
    excessJustifications,
    viewer,
    isSupervisorViewer,
  )

  return {
    ok: true,
    data: {
      windows,
      switches,
      excess,
      // Audit "Ver cortitos" (fix PM 2026-10-11): piezas que componen los
      // buckets, listas para que el diálogo arme el desplegable.
      auditGaps,
      auditToleranceSeconds: toleranceSeconds,
      // Huérfanas del anclaje por persona: cualquier justificación activa
      // cuyo anclaje (exacto o padre) dejó de matchear una ventana vigente.
      orphanJustifications,
      // Reuniones del día (Calendar): el cliente las reenvía a
      // `buildSingleModalGaps` para que su lista ≥10′ aplique la MISMA exclusión
      // que el header/timeline (un bache con reunión no cuenta). Ya estaban
      // leídas arriba para estas ventanas → 0 queries nuevas.
      meetings: [...busyByDay.entries()]
        .filter(([date]) => date >= desde && date <= hasta)
        .flatMap(([date, windows]) => windows.map((window) => ({ date, fromMs: window.fromMs, toMs: window.toMs }))),
      totalMinutes: bacheMinutes(totalSeconds),
      thresholdMinutes: bacheMinutes(BACHE_MIN_SECONDS),
    },
  }
}

/**
 * Convierte los buckets de exceso (fecha → buckets) + las filas activas del
 * rango en el shape del diálogo (rework-baches Fase 7). `keyOf` ancla cada
 * bucket con la MISMA clave con la que se agruparon las filas (member para
 * planilla, person para plataforma): el clamp O2 y el armado motivo/link/id
 * son compartidos entre las dos fuentes. Las filas viajan con su `id` para que
 * el slider pueda anular (el server ya soporta create y void).
 */
function buildExcessWindows(
  excessByDate: Map<string, ExcessBucket[]>,
  keyOf: (date: string, period: ExcessPeriod) => string,
  activeJustifications: ReadonlyArray<GapJustification & { authorName: string | null }>,
  viewer: BacheViewer,
  isSupervisorViewer: boolean,
): BacheExcessWindow[] {
  const rowsByKey = new Map<string, BacheExcessJustification[]>()
  const stackedByKey = new Map<string, number>()
  for (const justification of activeJustifications) {
    const key = gapExcessJustificationKey(
      justification.taskId,
      justification.memberId,
      justification.excessDate ?? justification.gapDate,
      justification.excessPeriod ?? "morning",
      justification.personId,
    )
    const row: BacheExcessJustification = {
      id: justification.id,
      minutes: Number(justification.minutes),
      motive: justification.motive,
      link: justification.link,
      authorUserId: justification.authorUserId,
      authorName: justification.authorName,
      createdAt: justification.createdAt,
    }
    const list = rowsByKey.get(key)
    if (list) list.push(row)
    else rowsByKey.set(key, [row])
    stackedByKey.set(key, (stackedByKey.get(key) ?? 0) + Number(justification.minutes))
  }
  return [...excessByDate.entries()]
    .sort(([a], [b]) => b.localeCompare(a))
    .flatMap(([date, buckets]) =>
      buckets
        .filter((bucket) => bucket.excessSeconds > 0)
        .map((bucket) => {
          const bucketMinutes = bacheMinutes(bucket.excessSeconds)
          const anchorKey = keyOf(date, bucket.period)
          const stacked = stackedByKey.get(anchorKey) ?? 0
          const rows = rowsByKey.get(anchorKey) ?? []
          // O2: la suma apilada se capea al bucket (min(pedido, bucket)).
          const justifiedMinutes = bacheMinutes(clampedExcessJustificationSeconds(stacked, bucket.excessSeconds))
          const pendingMinutes = Math.max(0, bucketMinutes - justifiedMinutes)
          return {
            date,
            period: bucket.period,
            seconds: bucket.excessSeconds,
            justifiedMinutes,
            pendingMinutes,
            canJustify: isSupervisorViewer && pendingMinutes > 0,
            canVoid: viewer?.role === "supervisor" && rows.some((row) => row.authorUserId === viewer.userId),
            justifications: rows,
          }
        }),
    )
}

export async function getBacheWindowsCore(
  taskId: string,
  memberId: string,
  desde: string,
  hasta: string,
  viewer: BacheViewer = null,
  personId?: string | null,
): Promise<BacheWindowsResult> {
  if (taskId.startsWith("supabase:")) {
    return getSupabaseBacheWindows(taskId, (personId ?? "").trim(), desde, hasta, viewer)
  }
  if (!taskId || !memberId || !isISODate(desde) || !isISODate(hasta)) {
    return { ok: false, error: "Parámetros inválidos." }
  }

  const task = await queryOne<{ tolerance: number }>(
    "SELECT max_gap_tolerance_seconds AS tolerance FROM tasks WHERE id = ?",
    [taskId],
  )
  // Piso ÚNICO de 10 min (R1.3, rework-baches T4.1/T4.3): `gap_threshold_seconds`
  // dejó de elevar el umbral; el máximo tolerable de la tarea alimenta el
  // modelo de EXCESO (no el conteo de baches).
  const toleranceSeconds = Math.max(0, Number(task?.tolerance ?? 0))

  // Recompute desde las filas con la MISMA lógica que el sync (inter ≥ umbral
  // + intra ≥ 15 min con ventanas solapadas mergeadas): no se leen las
  // ventanas persistidas (gap_windows_json) porque quedan viejas hasta el
  // próximo recompute del sync y mostraban los baches del lote sin merge.
  // Sin capar por día (el diálogo lista TODAS las ventanas como el overview).
  // Piso 0 (T4.3): la MISMA extracción sirve a los baches (≥ 10 min, filtrados
  // abajo) y al exceso (< 10 min).
  const dates = eachDateInRange(desde, hasta)
  const rows = (await listSheetRowsByDates(taskId, dates)).filter((row) => row.memberId === memberId)
  const busyByMemberDate = await buildBusyIndex(rows)
  const gapDetails = buildGapDetails(rows, 0, busyByMemberDate, Infinity, 0)
  // Cobertura cross-task/cross-source (misma regla que el overview y que el
  // writer de stats): el hueco que pisa trabajo en otra iniciativa es un
  // cambio, no un bache — viaja en `switches` fuera de todo total.
  const coverageByMemberDate = await loadSheetCoverageForMembers(taskId, [memberId], dates)
  // Baches INTRA (modelo baches-overtime-in-tarea 2026-09-30): el remanente
  // `net − M` de cada fila. MISMA extracción que el header de planilla
  // (`buildIntraBacheDetails`) y MISMO veredicto de cobertura que sus pausas
  // contadas (`externalCoverageToSec` + `isCoveredByWindows`, la semántica de
  // `intraCoveragePredicates`): el modal lista la ventana que el header cuenta
  // — sin una segunda contabilidad. Un intra cubierto por otra iniciativa es
  // un switch (cambio), no un bache: no totaliza.
  const intraBaches = buildIntraBacheDetails(rows, toleranceSeconds, busyByMemberDate)
  // Intervalos PROPIOS por día (ms, sin dedupe): contexto del día para el
  // predicado compartido `unionCoverNames` (idle-filter de la cobertura).
  const ownMsByDate = new Map<string, Array<{ startMs: number; endMs: number }>>()
  for (const row of rows) {
    const range = parseSheetRangeMs(row.timestampStart, row.timestampEnd)
    if (!range) continue
    const list = ownMsByDate.get(row.date) ?? []
    list.push({ startMs: range.startMs, endMs: range.endMs })
    ownMsByDate.set(row.date, list)
  }
  // Exceso por (fecha, período) del (task, member): piezas sub-10-min por
  // encima del máximo tolerable, capeadas a 1 h por período (R2–R5). Un hueco
  // cubierto por otra iniciativa no aporta exceso (es un cambio, no inactividad).
  // Veredicto de cobertura del exceso de planilla (cubierto = cambio, no
  // tiempo muerto): MISMO predicado para los buckets y para el audit.
  const isSheetExcessCovered = (coveredMemberId: string, date: string, fromSec: number, toSec: number): boolean => {
    const coverage = coverageByMemberDate.get(`${coveredMemberId}|${date}`)
    if (!coverage || coverage.length === 0) return false
    const midnight = artDateMidnightMs(date)
    if (midnight === null) {
      return coverage.some((work) =>
        isCoveredByWindows(fromSec, toSec, [
          { startSec: msToArtDaySeconds(work.startMs), endSec: msToArtDaySeconds(work.endMs) },
        ]),
      )
    }
    return (
      unionCoverNames(
        midnight + fromSec * 1000,
        midnight + toSec * 1000,
        coverage,
        ownMsByDate.get(date) ?? [],
      ).length > 0
    )
  }
  const excessByDate =
    computeSheetExcessBuckets({
      gapsByMemberDate: gapDetails,
      intraRows: rows,
      busyByMemberDate,
      maxToleranceSeconds: toleranceSeconds,
      isCovered: isSheetExcessCovered,
    }).get(memberId) ?? new Map<string, ExcessBucket[]>()

  // Ventana + segundos exactos en PAR (mismo motivo que el path Supabase).
  const built: Array<{ window: JustifiedBacheWindow; seconds: number }> = []
  // Huecos cubiertos por otra iniciativa (no son baches, no totalizan).
  const switches: BacheSwitchWindow[] = []
  const seenSwitches = new Set<string>()
  const byDate = gapDetails.get(memberId)
  if (byDate) {
    for (const [date, details] of byDate) {
      for (const gap of details) {
        // Hueco sub-10-min: no es bache (su aporte, si lo hay, es exceso y
        // viaja en `excess`). El conteo de baches no cambia por el exceso (R6.3).
        if (gap.seconds < BACHE_MIN_SECONDS) continue
        const coverage = coverageByMemberDate.get(`${memberId}|${date}`)
        let remainingSeconds = gap.seconds
        if (coverage && coverage.length > 0) {
          const fromMs = parseSheetTimestampMs(gap.from)
          const toMs = parseSheetTimestampMs(gap.to)
          if (fromMs !== null && toMs !== null) {
            // Cobertura PRORRATEADA (2026-10-20): el tramo cubierto real va a
            // switches; el remanente sigue como bache con la MISMA ventana.
            const split = unionCoverage(fromMs, toMs, coverage, ownMsByDate.get(date) ?? [])
            remainingSeconds = Math.max(0, gap.seconds - Math.min(gap.seconds, split.coveredSeconds))
            const parts = split.covered.filter((part) => part.seconds > 0).sort((a, b) => a.fromMs - b.fromMs)
            const coveredTotal = parts.reduce((sum, part) => sum + part.seconds, 0)
            if (parts.length > 0 && coveredTotal >= 60) {
              const names: string[] = []
              for (const part of parts) for (const name of part.names) if (!names.includes(name)) names.push(name)
              const key = `${date}|${toArgTime(new Date(parts[0]!.fromMs))}|${toArgTime(new Date(parts[parts.length - 1]!.toMs))}`
              if (!seenSwitches.has(key)) {
                seenSwitches.add(key)
                switches.push({
                  date,
                  from: toArgTime(new Date(parts[0]!.fromMs)),
                  to: toArgTime(new Date(parts[parts.length - 1]!.toMs)),
                  seconds: coveredTotal,
                  coveredBy: names,
                })
              }
            }
          }
        }
        if (remainingSeconds < BACHE_MIN_SECONDS) continue
        built.push({
          window: {
            date,
            from: gap.from.slice(11, 16),
            to: gap.to.slice(11, 16),
            minutes: bacheMinutes(remainingSeconds),
            justification: null,
            justifications: [],
            justifiedMinutes: 0,
            pendingMinutes: bacheMinutes(remainingSeconds),
            voidedJustifications: [],
            canJustify: false,
            canVoid: false,
          },
          seconds: remainingSeconds,
        })
      }
    }
  }
  // Ventanas INTRA-tarea: la ventana es el SPAN de la fila (el bache vive
  // dentro) y sus segundos el REMANENTE `net − M` — la misma forma que emite
  // la timeline unificada (`kind: "self"`, from/to = bounds del item). El
  // header de planilla las cuenta en su término bache cuando el remanente
  // ≥ 10 min: el modal tiene que listarlas para que `Σ ventanas + Σ exceso`
  // cierre con el header.
  const intraByDate = intraBaches.get(memberId)
  if (intraByDate) {
    for (const [date, details] of intraByDate) {
      for (const gap of details) {
        const fromSec = parseBacheDaySeconds(gap.from)
        const toSec = parseBacheDaySeconds(gap.to)
        if (fromSec === null || toSec === null) continue
        const fromMs = parseSheetTimestampMs(gap.from)
        const toMs = parseSheetTimestampMs(gap.to)
        const msCoverage = coverageByMemberDate.get(`${memberId}|${date}`) ?? []
        let remainingSeconds = gap.seconds
        if (fromMs !== null && toMs !== null && msCoverage.length > 0) {
          // Cobertura PRORRATEADA del intra (2026-10-20): solo el solape real
          // resta; el resto del remanente `net − M` sigue siendo bache.
          const split = unionCoverage(fromMs, toMs, msCoverage, [])
          remainingSeconds = Math.max(0, gap.seconds - Math.min(gap.seconds, split.coveredSeconds))
          const parts = split.covered.filter((part) => part.seconds > 0).sort((a, b) => a.fromMs - b.fromMs)
          const coveredTotal = parts.reduce((sum, part) => sum + part.seconds, 0)
          if (parts.length > 0 && coveredTotal >= 60) {
            const names: string[] = []
            for (const part of parts) for (const name of part.names) if (!names.includes(name)) names.push(name)
            const key = `${date}|${toArgTime(new Date(parts[0]!.fromMs))}|${toArgTime(new Date(parts[parts.length - 1]!.toMs))}`
            if (!seenSwitches.has(key)) {
              seenSwitches.add(key)
              switches.push({
                date,
                from: toArgTime(new Date(parts[0]!.fromMs)),
                to: toArgTime(new Date(parts[parts.length - 1]!.toMs)),
                seconds: coveredTotal,
                coveredBy: names,
              })
            }
          }
        }
        if (remainingSeconds <= 0) continue
        built.push({
          window: {
            date,
            from: gap.from.slice(11, 16),
            to: gap.to.slice(11, 16),
            minutes: bacheMinutes(remainingSeconds),
            // Origen visible: en tarea (remanente del span de una fila). Mismo
            // tag que el path Supabase para el badge "En tarea" del modal.
            kind: "self",
            justification: null,
            justifications: [],
            justifiedMinutes: 0,
            pendingMinutes: bacheMinutes(remainingSeconds),
            voidedJustifications: [],
            canJustify: false,
            canVoid: false,
          },
          seconds: remainingSeconds,
        })
      }
    }
  }
  built.sort((a, b) => b.window.date.localeCompare(a.window.date) || b.window.from.localeCompare(a.window.from))
  const windows: JustifiedBacheWindow[] = []
  let totalSeconds = 0
  for (const item of built) {
    windows.push(item.window)
    totalSeconds += item.seconds
  }

  const hasExcess = excessByDate.size > 0
  // Misma regla que el path Supabase: el permiso es por ROL (cualquier
  // supervisor, cualquier célula), sin resolver la célula del member.
  const isSupervisorViewer = viewer?.role === "supervisor"

  // Justificaciones activas del (task, member) en el rango — UNA query, match
  // en memoria por la tupla (fecha, desde, hasta). Las ancladas se pintan
  // azul; las anuladas viajan en `voidedJustifications` (UNA query extra,
  // mismo alcance, sin N+1) para el trazo informativo del diálogo. Se leen
  // SIEMPRE que el anclaje sea válido (aunque no haya ventanas): un día puede
  // tener justificaciones huérfanas (la ventana dejó de ser bache) y el
  // diálogo tiene que poder mostrarlas y anularlas. Igual son 2 queries
  // acotadas por rango.
  const [active, voided] = await Promise.all([
    listActiveForTaskMember(taskId, memberId, desde, hasta),
    listVoidedForTaskMember(taskId, memberId, desde, hasta),
  ])
  // Apilado de parciales (spec baches-partial-justify 2026-09-21): la
  // MISMA clave puede traer varias filas activas — se agrupan, no se
  // pisa con la última.
  const byKey = new Map<string, typeof active>()
  for (const j of active) {
    const key = gapJustificationKey(j.taskId, j.memberId, j.gapDate, j.windowFrom, j.windowTo, j.personId)
    const list = byKey.get(key)
    if (list) list.push(j)
    else byKey.set(key, [j])
  }
  const voidedByKey = new Map<string, VoidedBacheJustification[]>()
  for (const j of voided) {
    const key = gapJustificationKey(
      j.taskId,
      j.memberId,
      j.gapDate,
      normalizeGapHM(j.windowFrom),
      normalizeGapHM(j.windowTo),
      j.personId,
    )
    const list = voidedByKey.get(key)
    const entry: VoidedBacheJustification = {
      id: j.id,
      motive: j.motive,
      link: j.link,
      authorName: j.authorName,
      createdAt: j.createdAt,
      voidedAt: j.voidedAt,
    }
    if (list) list.push(entry)
    else voidedByKey.set(key, [entry])
  }
  // Audit "Ver cortitos" (fix PM 2026-10-11): piezas INTER (entre tareas,
  // floor-0) + INTRA (remanente `net − M`) con los MISMOS gates y veredicto de
  // cobertura que los buckets (`buildExcessRangesByMemberDate` +
  // `accumulateCortitoBucketsByMemberDate`): un inter que pisa un intra-bache
  // padre no aporta (R4), un bache ≥ 10 min tampoco, y las piezas cubiertas
  // por otra iniciativa son switches. El diálogo las agrupa por período con
  // `groupTimelineGapsByExcessBucket` (misma función que las superficies con
  // timeline cargada).
  const activeWindowKeys = new Set(
    active.map((j) => `${j.gapDate}|${normalizeGapHM(j.windowFrom)}|${normalizeGapHM(j.windowTo)}`),
  )
  const sheetToleranceSeconds = resolveIntraToleranceSeconds(toleranceSeconds)
  const auditGaps: BacheAuditGapPiece[] = []
  const intraWindows = intraBacheWindowsByMemberDate(intraBaches)
  const intraRanges = buildIntraExcessRanges(rows, toleranceSeconds, busyByMemberDate)
  // ¿La pieza pisa la ventana de un intra-bache padre (R4)? Mismo predicado
  // que el accumulate (`isCoveredWithIntra` de `computeSheetExcessBuckets`).
  const overlapsIntraBache = (date: string, fromSec: number, toSec: number): boolean => {
    const windows = intraWindows.get(`${memberId}|${date}`) ?? []
    return windows.length > 0 && isCoveredByWindows(fromSec, toSec, windows)
  }
  for (const [date, details] of gapDetails.get(memberId) ?? new Map<string, TaskGapDetail[]>()) {
    const midnight = artDateMidnightMs(date)
    if (midnight === null) continue
    const busy = busyByMemberDate.get(`${memberId}|${date}`) ?? []
    for (const gap of details) {
      // Gates del inter (`buildExcessRangesByMemberDate`): M < G < 600.
      if (gap.seconds <= sheetToleranceSeconds || gap.seconds >= BACHE_MIN_SECONDS) continue
      const fromSec = parseBacheDaySeconds(gap.from)
      const toSec = parseBacheDaySeconds(gap.to)
      if (fromSec === null || toSec === null) continue
      if (overlapsIntraBache(date, fromSec, toSec)) continue
      if (isSheetExcessCovered(memberId, date, fromSec, toSec)) continue
      // Piezas = TRAMOS post-pausas del hueco (la unidad que acumula el bucket
      // y la que lista la timeline del supervisor): un hueco partido por
      // almuerzo/break lista una fila por tramo, con el neto del padre para el
      // gate R4.3 (`parentNetSeconds`, misma semántica del cliente). fromIso/toIso
      // = instantes REALES (medianoche ART + segundos del día): el agrupador
      // clasifica el período con `msToArtDaySeconds` sobre el instante.
      const pieces = netRangesOfGapSec(fromSec, toSec, busy)
      if (pieces.length === 0) continue
      const parentNetSeconds = pieces.reduce((sum, piece) => sum + (piece.toSec - piece.fromSec), 0)
      const parentJustified = activeWindowKeys.has(
        `${date}|${gap.from.slice(11, 16)}|${gap.to.slice(11, 16)}`,
      )
      for (const piece of pieces) {
        const seconds = Math.max(0, piece.toSec - piece.fromSec)
        if (seconds <= 0) continue
        const pieceFrom = new Date(midnight + piece.fromSec * 1000)
        const pieceTo = new Date(midnight + piece.toSec * 1000)
        const justified =
          parentJustified || activeWindowKeys.has(`${date}|${toArgTime(pieceFrom)}|${toArgTime(pieceTo)}`)
        auditGaps.push({
          date,
          fromIso: pieceFrom.toISOString(),
          toIso: pieceTo.toISOString(),
          seconds,
          kind: "gap",
          parentNetSeconds,
          ...(justified ? { justified: true } : null),
        })
      }
    }
  }
  for (const [date, ranges] of intraRanges.get(memberId) ?? new Map()) {
    const midnight = artDateMidnightMs(date)
    if (midnight === null) continue
    for (const range of ranges) {
      const seconds = Math.max(0, Math.round(range.netSeconds))
      if (seconds <= 0) continue
      if (overlapsIntraBache(date, range.fromSec, range.toSec)) continue
      if (isSheetExcessCovered(memberId, date, range.fromSec, range.toSec)) continue
      const pieceFrom = new Date(midnight + range.fromSec * 1000)
      const pieceTo = new Date(midnight + range.toSec * 1000)
      const justified = activeWindowKeys.has(`${date}|${toArgTime(pieceFrom)}|${toArgTime(pieceTo)}`)
      auditGaps.push({
        date,
        fromIso: pieceFrom.toISOString(),
        toIso: pieceTo.toISOString(),
        seconds,
        kind: "self",
        alreadyNetted: true,
        ...(justified ? { justified: true } : null),
      })
    }
  }
  // Claves de las ventanas vigentes: lo que NO matchea acá es huérfano.
  const windowKeys = new Set<string>()
  for (const window of windows) {
    const key = gapJustificationKey(
      taskId,
      memberId,
      window.date,
      normalizeGapHM(window.from),
      normalizeGapHM(window.to),
    )
    windowKeys.add(key)
    const matches = byKey.get(gapJustificationKey(taskId, memberId, window.date, window.from, window.to)) ?? []
    const ordered = [...matches].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    const stacked = ordered.reduce((sum, j) => sum + Number(j.minutes), 0)
    // Primaria = la más nueva (el display/void existente que lee
    // `justification` sigue funcionando sin cambios).
    const primary = ordered.length > 0 ? ordered[ordered.length - 1] : null
    const justified = Math.min(window.minutes, stacked)
    window.justification = primary
      ? {
          id: primary.id,
          motive: primary.motive,
          link: primary.link,
          authorUserId: primary.authorUserId,
          authorName: primary.authorName,
          createdAt: primary.createdAt,
          minutes: Number(primary.minutes),
        }
      : null
    window.justifications = ordered.map((j) => ({
      id: j.id,
      motive: j.motive,
      link: j.link,
      authorUserId: j.authorUserId,
      authorName: j.authorName,
      createdAt: j.createdAt,
      minutes: Number(j.minutes),
    }))
    window.justifiedMinutes = justified
    window.pendingMinutes = Math.max(0, window.minutes - justified)
    window.voidedJustifications =
      voidedByKey.get(
        gapJustificationKey(taskId, memberId, window.date, normalizeGapHM(window.from), normalizeGapHM(window.to)),
      ) ?? []
    // Parcial sigue accionable mientras quede neto pendiente.
    window.canJustify = isSupervisorViewer && window.pendingMinutes > 0
    window.canVoid =
      viewer?.role === "supervisor" && ordered.some((j) => j.authorUserId === viewer.userId)
  }
  // Justificaciones HUÉRFANAS (decisión 2026-09-25): estas ventanas ya no
  // tienen bache (la fila de planilla es trabajo) — se listan aparte, NO
  // suman a `totalMinutes` y son anulables por su autor. Solo el supervisor
  // autor puede anular (`canVoid`), igual que en las ventanas vigentes.
  const orphanJustifications: OrphanBacheJustification[] = []
  if (active.length > 0) {
    const orphanByKey = new Map<string, typeof active>()
    for (const j of active) {
      const key = gapJustificationKey(j.taskId, j.memberId, j.gapDate, j.windowFrom, j.windowTo, j.personId)
      if (windowKeys.has(key)) continue
      const list = orphanByKey.get(key)
      if (list) list.push(j)
      else orphanByKey.set(key, [j])
    }
    for (const [, rows] of orphanByKey) {
      const ordered = [...rows].sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      // Apilado: cada fila se anula individualmente; el modal muestra la
      // más nueva con el total registrado del apilado (mismo criterio que la
      // primaria de una ventana).
      const primary = ordered[ordered.length - 1]!
      const stacked = ordered.reduce((sum, j) => sum + Number(j.minutes), 0)
      orphanJustifications.push({
        id: primary.id,
        date: primary.gapDate,
        from: normalizeGapHM(primary.windowFrom),
        to: normalizeGapHM(primary.windowTo),
        minutes: stacked,
        motive: primary.motive,
        link: primary.link,
        authorName: primary.authorName,
        createdAt: primary.createdAt,
        canVoid: viewer?.role === "supervisor" && primary.authorUserId === viewer.userId,
      })
    }
    orphanJustifications.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))
  }

  // Exceso por período → shape del diálogo. Orden: fecha DESC (como las
  // ventanas) y, dentro del día, mañana → tarde. El justificado es la suma
  // apilada de las filas activas `anchor_kind='excess'` (083), capeada al
  // bucket con el clamp O2 (min(pedido, bucket)): el pendiente nunca queda
  // negativo (R7.3). El exceso y el bache justifican INDEPENDIENTES (R7.4).
  // Las filas viajan con su id para anular desde el slider (Fase 7).
  const excessJustifications = hasExcess
    ? await listActiveExcessForTaskMember(taskId, memberId, desde, hasta)
    : []
  const excess = buildExcessWindows(
    excessByDate,
    (date, period) => gapExcessJustificationKey(taskId, memberId, date, period),
    excessJustifications,
    viewer,
    isSupervisorViewer,
  )

  return {
    ok: true,
    data: {
      windows,
      switches,
      excess,
      auditGaps,
      auditToleranceSeconds: sheetToleranceSeconds,
      orphanJustifications,
      totalMinutes: bacheMinutes(totalSeconds),
      thresholdMinutes: bacheMinutes(BACHE_MIN_SECONDS),
    },
  }
}
