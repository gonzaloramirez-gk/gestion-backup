/**
 * Server-side core para las ventanas de bache del dashboard PM.
 *
 * Extraído del wrapper `"use server"` para poder testearlo sin contexto de
 * Next (cookies()/revalidatePath) — mismo patrón que reorder-core. El action
 * en `lib/actions/pm-dashboard.ts` solo delega acá.
 */
import { queryOne } from "@/lib/db/query"
import { BACHE_MIN_SECONDS, type PauseCutReason } from "@/lib/domain/baches"
import { eachDateInRange, isISODate, toArgTime } from "@/lib/domain/date"
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets"
import { listDeliveriesByRangeAndSchema } from "@/lib/db/repos/initiatives"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { buildNetGaps, toInterval } from "@/lib/domain/seguimiento"
import {
  gapJustificationKey,
  listActiveForTaskMember,
  listActiveForTaskPerson,
  listVoidedForTaskMember,
  listVoidedForTaskPerson,
} from "@/lib/db/repos/gap-justifications"
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { isSupervisorOwnerOfMember, isSupervisorOwnerOfPerson } from "./gap-justifications-core"
import { buildBusyIndex, buildGapDetails, gapBetweenRows, secondsOfDay, type BusyInterval } from "@/lib/services/task-sheets"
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
  } | null
  /** Anuladas de la MISMA ventana (ciclos justificar→anular→justificar), solo lectura. */
  voidedJustifications: VoidedBacheJustification[]
  canJustify: boolean
  canVoid: boolean
}

export type BacheWindowsResult =
  | {
      ok: true
      data: { windows: JustifiedBacheWindow[]; totalMinutes: number; thresholdMinutes: number }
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
        minutes: Math.round(seconds / 60),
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
    return { ok: true, data: { windows: [], totalMinutes: 0, thresholdMinutes: Math.round(BACHE_MIN_SECONDS / 60) } }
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

  const windows: JustifiedBacheWindow[] = []
  let totalSeconds = 0
  // Segundos exactos por ventana (paralelo a `windows`): el permitido flexible
  // se calcula con la misma precisión que el agregado (ver adapter abajo).
  const exactSeconds: number[] = []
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
    const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    for (const gap of net.counted) {
      windows.push({
        date: artDay,
        from: toArgTime(new Date(gap.fromMs)),
        to: toArgTime(new Date(gap.toMs)),
        minutes: Math.round(gap.seconds / 60),
        justification: null,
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
                minutes: Math.round(p.seconds / 60),
                cuts: [...p.cuts],
              })),
              ...(gap.cuts && gap.cuts.length > 0 ? { cuts: [...gap.cuts] } : { cuts: [...(gap.pieces[0]?.cuts ?? [])] }),
            }
          : null),
      })
      exactSeconds.push(gap.seconds)
      totalSeconds += gap.seconds
    }
  }
  windows.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))
  // Break flexible: mismo permitido que el overview para los mismos gaps
  // (decisión 2026-09-16). El total queda neto de automáticos.
  totalSeconds -= applyFlexBreakToWindows(windows, exactSeconds)

  if (windows.length > 0) {
    const [active, voided] = await Promise.all([
      listActiveForTaskPerson(taskId, cleanPersonId, desde, hasta),
      listVoidedForTaskPerson(taskId, cleanPersonId, desde, hasta),
    ])
    const byKey = new Map(
      active.map((j) => [gapJustificationKey(j.taskId, j.memberId, j.gapDate, j.windowFrom, j.windowTo, j.personId), j]),
    )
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
      const match = byKey.get(gapJustificationKey(taskId, "", window.date, window.from, window.to, cleanPersonId)) ?? null
      window.justification = match
        ? {
            id: match.id,
            motive: match.motive,
            link: match.link,
            authorUserId: match.authorUserId,
            authorName: match.authorName,
            createdAt: match.createdAt,
          }
        : null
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
      window.canJustify = ownsCell && match === null
      window.canVoid =
        viewer?.role === "supervisor" && match !== null && match.authorUserId === viewer.userId
    }
  }

  return {
    ok: true,
    data: {
      windows,
      totalMinutes: Math.round(totalSeconds / 60),
      thresholdMinutes: Math.round(BACHE_MIN_SECONDS / 60),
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
  const dates = eachDateInRange(desde, hasta)
  const rows = (await listSheetRowsByDates(taskId, dates)).filter((row) => row.memberId === memberId)
  const gapDetails = buildGapDetails(rows, thresholdSeconds, await buildBusyIndex(rows))

  const windows: JustifiedBacheWindow[] = []
  let totalSeconds = 0
  // Segundos exactos por ventana (paralelo a `windows`): misma precisión que
  // el agregado para el permitido flexible (ver adapter).
  const exactSeconds: number[] = []
  const byDate = gapDetails.get(memberId)
  if (byDate) {
    for (const [date, details] of byDate) {
      for (const gap of details) {
        windows.push({
          date,
          from: gap.from.slice(11, 16),
          to: gap.to.slice(11, 16),
          minutes: Math.round(gap.seconds / 60),
          justification: null,
          voidedJustifications: [],
          canJustify: false,
          canVoid: false,
          // El permitido flexible se finaliza abajo (fuente única).
          autoBreak: false,
        })
        exactSeconds.push(gap.seconds)
        totalSeconds += gap.seconds
      }
    }
  }
  windows.sort((a, b) => b.date.localeCompare(a.date) || b.from.localeCompare(a.from))
  // Break flexible: mismo permitido que el overview para los mismos gaps
  // (decisión 2026-09-16). El total queda neto de automáticos.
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
    const byKey = new Map(active.map((j) => [gapJustificationKey(j.taskId, j.memberId, j.gapDate, j.windowFrom, j.windowTo, j.personId), j]))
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
      const match = byKey.get(gapJustificationKey(taskId, memberId, window.date, window.from, window.to)) ?? null
      window.justification = match
        ? {
            id: match.id,
            motive: match.motive,
            link: match.link,
            authorUserId: match.authorUserId,
            authorName: match.authorName,
            createdAt: match.createdAt,
          }
        : null
      window.voidedJustifications =
        voidedByKey.get(
          gapJustificationKey(taskId, memberId, window.date, normalizeGapHM(window.from), normalizeGapHM(window.to)),
        ) ?? []
      window.canJustify = ownsCell && match === null
      window.canVoid =
        viewer?.role === "supervisor" && match !== null && match.authorUserId === viewer.userId
    }
  }

  return {
    ok: true,
    data: {
      windows,
      totalMinutes: Math.round(totalSeconds / 60),
      thresholdMinutes: Math.round(thresholdSeconds / 60),
    },
  }
}
