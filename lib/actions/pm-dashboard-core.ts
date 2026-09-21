/**
 * Server-side core para las ventanas de bache del dashboard PM.
 *
 * Extraído del wrapper `"use server"` para poder testearlo sin contexto de
 * Next (cookies()/revalidatePath) — mismo patrón que reorder-core. El action
 * en `lib/actions/pm-dashboard.ts` solo delega acá.
 */
import { queryOne } from "@/lib/db/query"
import { BACHE_MIN_SECONDS, bacheMinutes, parseBacheDaySeconds, type MeetingWindowMs, type PauseCutReason } from "@/lib/domain/baches"
import { eachDateInRange, isISODate, toArgTime } from "@/lib/domain/date"
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets"
import { listMeetingsByPersonsAndDates } from "@/lib/db/repos/meetings"
import { listDeliveriesByRange, listDeliveriesByRangeAndSchema } from "@/lib/db/repos/initiatives"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { buildNetGaps, isIdleSpan, msToArtDaySeconds, toInterval } from "@/lib/domain/seguimiento"
import { externalCoverNames, parseSheetTimestampMs } from "@/lib/domain/seguimiento"
import {
  gapJustificationKey,
  listActiveForTaskMember,
  listActiveForTaskPerson,
  listVoidedForTaskMember,
  listVoidedForTaskPerson,
} from "@/lib/db/repos/gap-justifications"
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { isSupervisorOwnerOfMember, isSupervisorOwnerOfPerson } from "./gap-justifications-core"
import { buildBusyIndex, buildGapDetails, gapBetweenRows, isCoveredByWindows, loadSheetCoverageForMembers, secondsOfDay, type BusyInterval } from "@/lib/services/task-sheets"
import { applyFlexBreaks, type BacheItem } from "@/lib/services/baches-overview"

export type BacheWindow = {
  /** Jornada (fecha de task_sheet_rows, wall-clock local). */
  date: string
  /** Inicio del bache (HH:00) — fin de la tarea anterior. */
  from: string
  /** Fin del bache (HH:00) — inicio de la tarea siguiente. */
  to: string
  minutes: number
  /**
   * Break flexible (regla 2026-09-16, MISMO permitido que el overview): true
   * cuando la ventana consumió el permitido de su franja (primer bache ≥10
   * min por ventana/persona/día/tarea). La ventana sigue listada con sus
   * `minutes` crudos (la UI la marca con badge, espejo del justificado);
   * `autoBreakSeconds` resta en `totalMinutes`. Los parciales siguen siendo
   * bache (el agregado excluye del conteo solo los 100 % cubiertos; el
   * diálogo no lleva conteo propio, solo el total neto).
   */
  autoBreak: boolean
  /**
   * Segundos automáticos de ESTA ventana: min(900, segundos-en-ventana netos
   * de almuerzo) capeado a la ventana. Ausente = 0.
   */
  autoBreakSeconds?: number
  /**
   * Origen canónico Supabase (2026-09-14): "self" = en-tarea (tarea abierta
   * net>=10min), "gap" = entre-tareas (espera neta>=10min). Solo Supabase lo
   * setea (viene de `buildNetGaps` kind); planilla queda undefined (su
   * `buildGapDetails`/`computeBacheWindows` no taggea intra vs inter).
   * La UI pinta "En tarea"/"Entre tareas" solo cuando está definido.
   */
  kind?: "self" | "gap"
  /**
   * Cortes UI anti-sesgo almuerzo (2026-09-14, SOLO render, solo Supabase
   * self; lunch-only desde la regla flexible 2026-09-16): tramos netos
   * cuando el bache cruza el almuerzo. La ventana sigue siendo UNA entrada
   * (totales intactos); el diálogo pinta el header ("corta en almuerzo") +
   * subfilas por tramo. Ausente en Sheets y en gap/self sin cruce. Cada
   * pieza lleva `cuts`; el padre lleva `cuts` para el header. El break
   * flexible NO corta piezas (va con badge propio en la ventana).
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
}

export type BacheWindowsResult =
  | {
      ok: true
      data: {
        windows: JustifiedBacheWindow[]
        /** Huecos cubiertos por otra iniciativa (no son baches, no totalizan). */
        switches: BacheSwitchWindow[]
        totalMinutes: number
        thresholdMinutes: number
      }
    }
  | { ok: false; error: string }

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
 * (`gapBetweenRows` → `splitGapByWindows`, fin→inicio, lote, almuerzo con
 * gracia, reuniones como input aditivo; lunch-only desde la regla flexible
 * 2026-09-16) con AGRUPACIÓN POR DÍA: la jornada termina a las 18:00 y el gap
 * entre la última tarea de un día y la primera del siguiente NUNCA es un
 * bache. Piso canónico `thresholdSeconds` 10 min (el umbral por tarea solo
 * aplica si es mayor).
 *
 * Detección CRUDA (sin permitido flexible): el break flexible se finaliza en
 * `getBacheWindowsCore` vía `applyFlexBreaks` (fuente única, la misma que
 * `aggregateBachesOverview`), donde hay segundos exactos + total que netear.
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
      // Fin de la ventana: caso lote (mismo start) el gap real va del finish
      // anterior al finish actual — misma regla que buildGapDetails.
      const to =
        secondsOfDay(curr.timestampStart) > secondsOfDay(prev.timestampEnd)
          ? curr.timestampStart
          : curr.timestampEnd
      windows.push({
        date,
        from: prev.timestampEnd.slice(11, 16),
        to: to.slice(11, 16),
        minutes: bacheMinutes(seconds),
        // Crudo: el permitido flexible lo finaliza `getBacheWindowsCore`.
        autoBreak: false,
      })
    }
  }
  windows.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))
  return windows
}

/**
 * Finaliza el permitido flexible sobre las ventanas del diálogo reutilizando
 * la fuente única (`applyFlexBreaks`, la misma que `aggregateBachesOverview`
 * — decisión 2026-09-16: PM y supervisores ven los mismos netos).
 *
 * Adaptación mínima: cada ventana viaja a ítem temporal con segundos EXACTOS
 * (los `minutes` del diálogo van redondeados y el capeo a la ventana perdería
 * precisión) y se aplica en orden cronológico ASC (el agregado consume en ese
 * orden; el diálogo ordena DESC solo para mostrar, los objetos son los mismos
 * y la marca persiste). Vuelca `autoBreak`/`autoBreakSeconds` a las ventanas
 * y devuelve el total automático para netear el total. Las justificaciones no
 * se tocan (siguen su vía propia, como en el agregado).
 */
function applyFlexBreakToWindows(
  windows: JustifiedBacheWindow[],
  exactSeconds: readonly number[],
): number {
  const items: BacheItem[] = windows.map((window, index) => ({
    date: window.date,
    from: window.from,
    to: window.to,
    seconds: exactSeconds[index] ?? Math.round(window.minutes * 60),
    justified: false,
    justificationMotive: null,
    autoBreak: false,
  }))
  applyFlexBreaks(
    [...items].sort((a, b) => (a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date))),
  )
  let autoTotal = 0
  items.forEach((item, index) => {
    const window = windows[index]
    if (!window) return
    window.autoBreak = item.autoBreak
    if (item.autoBreakSeconds !== undefined) {
      window.autoBreakSeconds = item.autoBreakSeconds
      autoTotal += item.autoBreakSeconds
    }
  })
  return autoTotal
}

/**
 * Ventanas Supabase de una persona en una iniciativa: delega al builder
 * canónico (`buildNetGaps` + piso `thresholdSeconds` 10 min, raw preservado)
 * y finaliza el permitido flexible vía `applyFlexBreaks` (fuente única:
 * mismos netos que `aggregateBachesOverview` para los mismos gaps).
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
  if (deliveries.length === 0) {
    return {
      ok: true,
      data: { windows: [], switches: [], totalMinutes: 0, thresholdMinutes: bacheMinutes(BACHE_MIN_SECONDS) },
    }
  }
  const matches = await preloadRpcMatches(
    deliveries.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
  )
  const own = deliveries.filter((d) => matches.get(d.rpc_username.trim().toLowerCase())?.personId === cleanPersonId)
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
  for (const [artDay, rows] of byDay) {
    if (artDay < desde || artDay > hasta) continue
    const intervals = rows
      .map((r) => {
        const iv = toInterval(r.submitted_at, r.duration_seconds)
        if (!iv) return null
        // Key/nombre para la transición canónica (mismo schema en este
        // grupo: sin rotación intra-grupo, passthrough cableado sin totales).
        return { ...iv, key: r.schema_id, source: "supabase", initiativeName: r.initiative_name ?? null }
      })
      .filter((iv): iv is { startMs: number; endMs: number; key: string; source: string; initiativeName: string | null } => iv !== null)
      .sort((a, b) => a.startMs - b.startMs)
    const busy = busyByDay.get(artDay) ?? []
    const net = buildNetGaps(intervals, {
      thresholdSeconds: BACHE_MIN_SECONDS,
      ...(busy.length > 0 ? { busy } : null),
    })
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
          // El permitido flexible se finaliza abajo (fuente única).
          autoBreak: false,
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
          // Cortes UI (una sola ventana contada): self que cruza el almuerzo
          // (+ motivos para el header "corta en almuerzo").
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
        },
        seconds: gap.seconds,
      })
    }
  }
  built.sort((a, b) => b.window.date.localeCompare(a.window.date) || b.window.from.localeCompare(a.window.from))

  // Cobertura cross-schema (phantoms A→B→A, capa 2): trabajo de la MISMA
  // persona en OTROS schemas, por día — UNA query indexada al rango (la misma
  // que el overview; los diálogos abren típicamente por un día) + match bulk.
  // Misma semántica exacta que el agregado (`isCoveredByWindows` + drop
  // entero, sin prorrateo; el borde no cubre) y mismos idle-spans excluidos
  // (inactividad probada no cubre). Las caídas nunca entran (tampoco al flex).
  const coverByDay = new Map<string, Array<{ startSec: number; endSec: number; name: string }>>()
  if (built.length > 0) {
    const days = new Set(built.map((b) => b.window.date))
    const rangeDeliveries = await listDeliveriesByRange(desde, hasta)
    const others = rangeDeliveries.filter((d) => d.schema_id !== schemaId && days.has(d.art_date))
    if (others.length > 0) {
      const otherMatches = await preloadRpcMatches(
        others.map((d) => ({ rpcUsername: d.rpc_username, rpcFullName: d.rpc_full_name })),
      )
      type CoverInterval = { startMs: number; endMs: number }
      const dayAll = new Map<string, CoverInterval[]>()
      // Ídem día: intervalos de OTROS schemas con el nombre display de su
      // iniciativa (para el `coveredBy` del switch, JOIN del catálogo).
      const dayOthers = new Map<string, Array<{ iv: CoverInterval; name: string }>>()
      for (const [artDay, rows] of byDay) {
        if (!days.has(artDay)) continue
        for (const r of rows) {
          const iv = toInterval(r.submitted_at, r.duration_seconds)
          if (!iv) continue
          const list = dayAll.get(artDay)
          if (list) list.push(iv)
          else dayAll.set(artDay, [iv])
        }
      }
      for (const d of others) {
        if (otherMatches.get(d.rpc_username.trim().toLowerCase())?.personId !== cleanPersonId) continue
        const iv = toInterval(d.submitted_at, d.duration_seconds)
        if (!iv) continue
        const all = dayAll.get(d.art_date)
        if (all) all.push(iv)
        else dayAll.set(d.art_date, [iv])
        const list = dayOthers.get(d.art_date)
        const entry = { iv, name: d.initiative_name ?? d.schema_id }
        if (list) list.push(entry)
        else dayOthers.set(d.art_date, [entry])
      }
      for (const [artDay, items] of dayOthers) {
        const context = dayAll.get(artDay) ?? []
        const entries: Array<{ startSec: number; endSec: number; name: string }> = []
        for (const item of items) {
          if (isIdleSpan(item.iv, context)) continue
          // ms UTC → segundos-del-día ART (wall local, como el resto).
          const startSec = msToArtDaySeconds(item.iv.startMs)
          const endSec = msToArtDaySeconds(item.iv.endMs)
          if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
          entries.push({ startSec, endSec, name: item.name })
        }
        if (entries.length > 0) coverByDay.set(artDay, entries)
      }
    }
  }

  const windows: JustifiedBacheWindow[] = []
  // Huecos cubiertos por otra iniciativa: van APARTE (no son baches, no
  // totalizan) para que el diálogo muestre el porqué igual que el overview.
  const switches: BacheSwitchWindow[] = []
  const seenSwitches = new Set<string>()
  // Segundos exactos por ventana (paralelo a `windows`, mismo orden).
  const exactSeconds: number[] = []
  let totalSeconds = 0
  for (const item of built) {
    const dayCover = coverByDay.get(item.window.date) ?? []
    if (dayCover.length > 0) {
      const fromSec = parseBacheDaySeconds(item.window.from) ?? NaN
      const toSec = parseBacheDaySeconds(item.window.to) ?? NaN
      if (Number.isFinite(fromSec) && Number.isFinite(toSec)) {
        // Misma semántica exacta que el agregado: `isCoveredByWindows` POR
        // ventana (overlap estricto de interiores; el borde no cubre) y el
        // hueco se descarta ENTERO (sin prorrateo). Nombres deduplicados.
        const coveredBy: string[] = []
        for (const cover of dayCover) {
          if (!isCoveredByWindows(fromSec, toSec, [{ startSec: cover.startSec, endSec: cover.endSec }])) continue
          if (!coveredBy.includes(cover.name)) coveredBy.push(cover.name)
        }
        if (coveredBy.length > 0) {
          const key = `${item.window.date}|${item.window.from}|${item.window.to}`
          if (!seenSwitches.has(key)) {
            seenSwitches.add(key)
            switches.push({
              date: item.window.date,
              from: item.window.from,
              to: item.window.to,
              seconds: item.seconds,
              coveredBy,
            })
          }
          continue
        }
      }
    }
    windows.push(item.window)
    exactSeconds.push(item.seconds)
    totalSeconds += item.seconds
  }
  // Break flexible: mismo permitido que el overview para los mismos gaps
  // (decisión 2026-09-16). El total queda neto de automáticos.
  totalSeconds -= applyFlexBreakToWindows(windows, exactSeconds)

  if (windows.length > 0) {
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
    const ownsCell =
      viewer?.role === "supervisor" ? await isSupervisorOwnerOfPerson(viewer.userId, cleanPersonId) : false
    for (const window of windows) {
      const matches =
        byKey.get(gapJustificationKey(taskId, "", window.date, window.from, window.to, cleanPersonId)) ?? []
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
          gapJustificationKey(
            taskId,
            "",
            window.date,
            normalizeGapHM(window.from),
            normalizeGapHM(window.to),
            cleanPersonId,
          ),
        ) ?? []
      // Parcial sigue accionable mientras quede neto pendiente.
      window.canJustify = ownsCell && window.pendingMinutes > 0
      window.canVoid =
        viewer?.role === "supervisor" && ordered.some((j) => j.authorUserId === viewer.userId)
    }
  }

  return {
    ok: true,
    data: {
      windows,
      switches,
      totalMinutes: bacheMinutes(totalSeconds),
      thresholdMinutes: bacheMinutes(BACHE_MIN_SECONDS),
    },
  }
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

  const task = await queryOne<{ threshold: number }>(
    "SELECT gap_threshold_seconds AS threshold FROM tasks WHERE id = ?",
    [taskId],
  )
  // Piso global de 10 min (regla de negocio) — el umbral por tarea solo
  // aplica cuando es mayor.
  const thresholdSeconds = Math.max(Number(task?.threshold ?? 120), BACHE_MIN_SECONDS)

  // Recompute desde las filas con la MISMA lógica que el sync (inter ≥ umbral
  // + intra ≥ 15 min con ventanas solapadas mergeadas): no se leen las
  // ventanas persistidas (gap_windows_json) porque quedan viejas hasta el
  // próximo recompute del sync y mostraban los baches del lote sin merge.
  // Sin capar por día (el diálogo lista TODAS las ventanas como el overview).
  const dates = eachDateInRange(desde, hasta)
  const rows = (await listSheetRowsByDates(taskId, dates)).filter((row) => row.memberId === memberId)
  const gapDetails = buildGapDetails(rows, thresholdSeconds, await buildBusyIndex(rows), Infinity)
  // Cobertura cross-task/cross-source (misma regla que el overview y que el
  // writer de stats): el hueco que pisa trabajo en otra iniciativa es un
  // cambio, no un bache — viaja en `switches` fuera de todo total.
  const coverageByMemberDate = await loadSheetCoverageForMembers(taskId, [memberId], dates)

  // Ventana + segundos exactos en PAR (mismo motivo que el path Supabase).
  const built: Array<{ window: JustifiedBacheWindow; seconds: number }> = []
  // Huecos cubiertos por otra iniciativa (no son baches, no totalizan).
  const switches: BacheSwitchWindow[] = []
  const seenSwitches = new Set<string>()
  const byDate = gapDetails.get(memberId)
  if (byDate) {
    for (const [date, details] of byDate) {
      for (const gap of details) {
        const coverage = coverageByMemberDate.get(`${memberId}|${date}`)
        if (coverage && coverage.length > 0) {
          const fromMs = parseSheetTimestampMs(gap.from)
          const toMs = parseSheetTimestampMs(gap.to)
          if (fromMs !== null && toMs !== null) {
            const coveredBy = externalCoverNames(fromMs, toMs, coverage)
            if (coveredBy.length > 0) {
              const key = `${date}|${gap.from}|${gap.to}`
              if (!seenSwitches.has(key)) {
                seenSwitches.add(key)
                switches.push({
                  date,
                  from: gap.from.slice(11, 16),
                  to: gap.to.slice(11, 16),
                  seconds: gap.seconds,
                  coveredBy,
                })
              }
              continue
            }
          }
        }
        built.push({
          window: {
            date,
            from: gap.from.slice(11, 16),
            to: gap.to.slice(11, 16),
            minutes: bacheMinutes(gap.seconds),
            justification: null,
            justifications: [],
            justifiedMinutes: 0,
            pendingMinutes: bacheMinutes(gap.seconds),
            voidedJustifications: [],
            canJustify: false,
            canVoid: false,
            // El permitido flexible se finaliza abajo (fuente única).
            autoBreak: false,
          },
          seconds: gap.seconds,
        })
      }
    }
  }
  built.sort((a, b) => b.window.date.localeCompare(a.window.date) || b.window.from.localeCompare(a.window.from))
  const windows: JustifiedBacheWindow[] = []
  // Segundos exactos por ventana (paralelo a `windows`, mismo orden).
  const exactSeconds: number[] = []
  let totalSeconds = 0
  for (const item of built) {
    windows.push(item.window)
    exactSeconds.push(item.seconds)
    totalSeconds += item.seconds
  }
  // Break flexible: mismo permitido que el overview para los mismos gaps
  // (decisión 2026-09-16). El total queda neto de automáticos (la cobertura
  // ya sacó sus tramos: un hueco cubierto no consume el permitido).
  totalSeconds -= applyFlexBreakToWindows(windows, exactSeconds)

  // Justificaciones activas del (task, member) en el rango — UNA query, match
  // en memoria por la tupla (fecha, desde, hasta). Las ancladas se pintan
  // azul; las anuladas viajan en `voidedJustifications` (UNA query extra,
  // mismo alcance, sin N+1) para el trazo informativo del diálogo.
  if (windows.length > 0) {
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
    const ownsCell =
      viewer?.role === "supervisor" ? await isSupervisorOwnerOfMember(viewer.userId, memberId) : false
    for (const window of windows) {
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
      window.canJustify = ownsCell && window.pendingMinutes > 0
      window.canVoid =
        viewer?.role === "supervisor" && ordered.some((j) => j.authorUserId === viewer.userId)
    }
  }

  return {
    ok: true,
    data: {
      windows,
      switches,
      totalMinutes: bacheMinutes(totalSeconds),
      thresholdMinutes: bacheMinutes(thresholdSeconds),
    },
  }
}
