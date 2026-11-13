"use client"

/**
 * Drill-down de un miembro en /seguimiento: MODAL ÚNICO día completo (sin
 * modales encadenados). Timeline visual del día + TODA la lista ≥10′ de esa
 * iniciativa+día (self tarea-y-espera + gap espera, netos lunch+flex, threshold
 * 600 canónico), incluidos justificados con badge. Justificar/anular es inline
 * por fila (mismo payload/reglas que el día completo del PM). Carga on-demand
 * al abrir (server actions con scope de roster propio).
 */
import { useCallback, useEffect, useMemo, useState } from "react"
import { useRouter } from "next/navigation"
import { ClockIcon } from "lucide-react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Badge } from "@/components/ui/badge"
import {
  artDateMidnightMs,
  buildNetGaps,
  dedupeDeliveries,
  externalCoverNames,
  gapCrossSourceLabel,
  gapRotationLabel,
  gapSourceOfKey,
  getBreaksOverlapSeconds,
  getLunchOverlapSeconds,
  getPauseCutReasons,
  netTaskSeconds,
  splitGapByWindows,
  toInterval,
  type DayTimeline,
  type ExternalWorkInterval,
  type GapTransition,
} from "@/lib/domain/seguimiento"
import { BACHE_MIN_SECONDS, BACHE_ORIGIN_TIP, bacheMinutes, bacheOriginOfKind, formatBacheMinutes, LONG_BACHE_MINUTES, parseBacheDaySeconds, pauseCutExclusionNoun, pauseCutGapLabel, pauseCutHeaderLabel, pauseCutPieceLabel, SUPABASE_MAX_GAP_TOLERANCE_SECONDS, type MeetingWindowMs, type PauseCutReason } from "@/lib/domain/baches"
import { toArgTime } from "@/lib/domain/date"
import { justifiedGapViewKey } from "@/lib/domain/gap-justification-keys"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { getMemberDayDetailAction } from "@/app/seguimiento/actions"
import {
  getBacheWindowsAction,
  type BacheAuditGapPiece,
  type BacheExcessWindow,
  type BacheSwitchWindow,
  type JustifiedBacheWindow,
} from "@/lib/actions/pm-dashboard"
import { createGapJustificationAction, voidGapJustificationAction } from "@/lib/actions/gap-justifications"
import { bacheWindowFormKey } from "@/components/feature/pm-dashboard/detail-dialogs"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Slider, minutesSliderProps } from "@/components/ui/slider"
import { Textarea } from "@/components/ui/textarea"
import { formatArgTime } from "./format"
import { MemberTimeline, timelinePauseReconcile } from "./member-timeline"
import { auditPiecesByBucket, ExcessJustifyList, groupTimelineGapsByExcessBucket } from "@/components/feature/baches/excess-by-period"

export type MemberDrilldownProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  memberName: string
  artDate: string
  schemaId: string
  memberId: string
  /** people.id para justificar Supabase (memberId "" — anclaje por persona). */
  personId?: string | null
  /** PM read-only: sin botones Justificar/Ver (badges visibles). */
  readOnly?: boolean
  /** Nombre display de la iniciativa para el diálogo de justificar. */
  initiativeTitle?: string
  /**
   * Máximo tolerable (segundos) para agrupar los cortitos del exceso por
   * bucket (rework-baches: exceso dentro del timeline del usuario). Default =
   * constante de plataforma; la vista pasa su `pauseToleranceSeconds` (0
   * queries nuevas, prop drilling del valor ya cargado).
   */
  toleranceSeconds?: number
}

/**
 * Clave de apertura directa al form (pura, testeable).
 *
 * LEGACY modal encadenado (2026-09-16, modal único): ya no abre un segundo
 * diálogo — el justificar vive inline por fila. Se conserva exportada por
 * contrato de tests (member-day-justify-direct).
 *
 * Parcial con resto (spec baches-partial-justify): `alreadyJustified=true`
 * con `pendingMinutes > 0` devuelve la clave del remanente; total
 * (`pendingMinutes <= 0` o ausente) devuelve null (vista detalle).
 */
export function memberBacheInitialFormKey(
  date: string,
  from: string | null,
  to: string | null,
  alreadyJustified: boolean,
  pendingMinutes?: number | null,
): string | null {
  if (!from || !to) return null
  if (!alreadyJustified) return bacheWindowFormKey(date, from, to)
  if (typeof pendingMinutes === "number" && pendingMinutes > 0) {
    return bacheWindowFormKey(date, from, to)
  }
  return null
}

/**
 * ¿Esta duración neta ES bache (regla ≥10 min)? Fuente única del criterio en
 * el diálogo: la fila pinta "(bache)"/"En tarea", ofrece justificar su ventana
 * y suma pendiente propia solo cuando es bache. La fila ancla (S2, tarea corta
 * con espera posterior ≥10 min) NO es bache: sobrevive como portadora sin
 * badge ni pendiente propia. La regla ≥10 min no cambia.
 */
export function isBacheDuration(durationSeconds: number): boolean {
  return durationSeconds >= BACHE_MIN_SECONDS
}

/**
 * Reuniones del día para `buildSingleModalGaps`, a partir del rango que devuelve
 * `getBacheWindowsAction` (una entrada por reunión con su `date` ART). El modal
 * es de UN día: se filtra acá. Ausente → sin reuniones (comportamiento previo).
 */
function meetingsOf(
  list: ReadonlyArray<{ date: string; fromMs: number; toMs: number }> | undefined,
  artDate: string,
): MeetingWindowMs[] {
  if (!list || list.length === 0) return []
  return list.filter((item) => item.date === artDate).map((item) => ({ fromMs: item.fromMs, toMs: item.toMs }))
}

/**
 * Modal único de /seguimiento (2026-09-16, sin encadenado): UN solo diálogo
 * con TODO lo ≥10′ del día (self tarea-y-espera + gap espera, netos
 * lunch+breaks fijos, threshold 600 canónico), incluidos justificados con badge.
 *
 * Fuente = misma que el día completo del PM (buildNetGaps counted +
 * justificados vía justifiedGapViewKey): el click aporta
 * miembro+fecha+iniciativa para el título, pero la lista es TODA la de esa
 * iniciativa+día, no solo la fila clickeada. Nada de filtrar por tarea del
 * click. Pura, testeable sin BD (node:test): no hace fetch — recibe las filas
 * + externalWork + justificados de la carga inicial, sin segundo fetch.
 */
export type SingleModalGap = {
  key: string
  date: string
  from: string
  to: string
  kind: "self" | "gap"
  /** Net exacto (lunch+breaks fijos vía splitter). */
  seconds: number
  autoBreakSeconds: number
  /** Net final (= seconds; campo compat siempre 0 en auto). */
  netSeconds: number
  /** Segundos justificados (suma almacenada, capeada al neto). */
  justifiedSeconds: number
  /** Resto neto pendiente en segundos (≥ 0). Parcial sigue accionable. */
  pendingNetSeconds: number
  isJustified: boolean
  justification: JustifiedBacheWindow["justification"]
  canJustify: boolean
  canVoid: boolean
  voidedJustifications: JustifiedBacheWindow["voidedJustifications"]
  minutes: number
  /** Minutos ya justificados (almacenados, para el chip `20/50`). */
  justifiedMinutes: number
  /** Resto pendiente en minutos (para el slider max + `20/50`). */
  pendingMinutes: number
  /** Parciales apilados de la ventana exacta (para void exacto por fila). */
  justifications: JustifiedBacheWindow["justifications"]
  pieces?: Array<{ from: string; to: string; minutes: number; cuts?: PauseCutReason[] }>
  cuts?: PauseCutReason[]
  fromInitiative?: string | null
  toInitiative?: string | null
  isRotation?: boolean
  crossSource?: boolean
  /** Ancla corta (<10′ netos) cuya espera es este gap: explainer, no bache propio. */
  anchorTaskId: string | null
  anchorSeconds: number | null
}

export type SingleModalSwitch = {
  key: string
  date: string
  from: string
  to: string
  seconds: number
  coveredBy: string[]
}

export type SingleModalTotals = {
  count: number
  totalNetSeconds: number
  pendingNetSeconds: number
  justifiedNetSeconds: number
  breakSeconds: number
  switchCount: number
}

export function buildSingleModalGaps(
  rows: InitiativeDeliveryRow[],
  artDate: string,
  externalWork: ReadonlyArray<ExternalWorkInterval> = [],
  justifyWindows: ReadonlyArray<JustifiedBacheWindow> = [],
  /**
   * Switches YA calculados por `getBacheWindowsAction` (R4/D4): el diálogo los
   * consume tal cual en vez de re-derivarlos con `externalWork`. `undefined` =
   * todavía sin cargar → se mantiene la derivación legacy (tests verdes). Un
   * array — incluido `[]` — es autoritativo: la fuente es el server (0 queries
   * nuevas, el mismo fetch que ya trae los justificados).
   */
  preloadedSwitches?: ReadonlyArray<BacheSwitchWindow>,
  /**
   * Reuniones de Calendar de la persona/fecha (exclusión total 2026-09-16).
   * OBLIGATORIAS para la paridad con el header: `buildDayTimeline` ya las resta
   * del hueco (un bache con reunión no cuenta en timeline ni en cards). Sin
   * este parámetro el modal contaba los minutos de reunión como bache y su
   * total divergía del header por exactamente la duración de la reunión
   * (caso Maria Moyano 2026-11-03: 58 min en el modal vs 29 min en el card por
   * una reunión de 30 min adentro de la ventana). `undefined`/`[]` conserva el
   * comportamiento histórico (sin reuniones) para los callers sin esa data.
   */
  busy: ReadonlyArray<MeetingWindowMs> = [],
  /**
   * Tolerancia intra de la iniciativa (085, modelo planilla 2026-11-13): el
   * bache de una tarea es su remanente `net − M`; los primeros M son trabajo.
   * Ausente/0 = histórico (toda tarea ≥10 min es bache completa).
   */
  toleranceSeconds = 0,
): { gaps: SingleModalGap[]; switches: SingleModalSwitch[]; totals: SingleModalTotals } {
  const emptyTotals = (switchCount: number): SingleModalTotals => ({
    count: 0,
    totalNetSeconds: 0,
    pendingNetSeconds: 0,
    justifiedNetSeconds: 0,
    breakSeconds: 0,
    switchCount,
  })
  // Colapso canónico ANTES de armar intervalos (2026-10-22): la plataforma
  // puede emitir DOS task_id para la MISMA sesión de trabajo (mismo arranque
  // derivado ±2 s). Sin esto, la lista del modal emite un self-bache "En tarea"
  // por cada fila y muestra la franja duplicada con la misma ventana HH:MM
  // (caso Ferrioli 2026-10-22), mientras el resto de las superficies —server,
  // overview y `toTaskViews`— ya la cuenta UNA vez.
  const uniqueRows = dedupeDeliveries(rows)
  if (uniqueRows.length === 0) {
    return { gaps: [], switches: [], totals: emptyTotals(0) }
  }
  type BuiltInterval = { startMs: number; endMs: number; key: string | null; source: string; initiativeName: string | null; taskId: string }
  const intervals: BuiltInterval[] = []
  for (const row of uniqueRows) {
    const iv = toInterval(
      row.submitted_at,
      row.duration_seconds,
      (row as { session_submits_ms?: readonly number[] }).session_submits_ms,
    )
    if (!iv) continue
    intervals.push({
      ...iv,
      key: (row as { schema_id?: string | null }).schema_id ?? null,
      source: "supabase",
      initiativeName: (row as { initiative_name?: string | null }).initiative_name ?? null,
      taskId: row.task_id,
    })
  }
  if (intervals.length === 0) {
    return { gaps: [], switches: [], totals: emptyTotals(0) }
  }
  intervals.sort((a, b) => a.startMs - b.startMs)
  // Cobertura externa PRORRATEADA (decisión usuario 2026-10-20): el server
  // manda los switches ya prorrateados (sus tramos cubiertos, meeting-aware);
  // `externalWork` local los complementa. Ambos se pasan como cobertura al
  // canónico, que resta el solape real y devuelve los tramos cubiertos en
  // `coverageHits`. Ya NO se descarta el hueco entero por cualquier solape.
  const artMidnightMs = artDateMidnightMs(artDate)
  // Rango de una cobertura: los ms EXACTOS cuando el server los manda (el
  // `from/to` de display va truncado al minuto y redondeaba de más: 27 s de
  // deriva contra el header en el caso Maria Moyano 2026-11-03); si no, se
  // deriva de las horas HH:MM como antes.
  const rangeOf = (
    exact: { fromMs?: number; toMs?: number },
    from: string,
    to: string,
  ): { startMs: number; endMs: number } | null => {
    if (typeof exact.fromMs === "number" && typeof exact.toMs === "number") {
      return exact.toMs > exact.fromMs ? { startMs: exact.fromMs, endMs: exact.toMs } : null
    }
    if (artMidnightMs === null) return null
    const fromSec = parseBacheDaySeconds(from)
    const toSec = parseBacheDaySeconds(to)
    if (fromSec === null || toSec === null) return null
    const fromMs = artMidnightMs + fromSec * 1000
    const toMs = artMidnightMs + toSec * 1000
    return toMs > fromMs ? { startMs: fromMs, endMs: toMs } : null
  }
  const switchCoverage: ExternalWorkInterval[] =
    preloadedSwitches === undefined
      ? []
      : preloadedSwitches.flatMap((item) => {
          const label = item.coveredBy.join(" / ")
          if (item.parts && item.parts.length > 0) {
            return item.parts.flatMap((part) => {
              const range = rangeOf(part, part.from, part.to)
              return range ? [{ ...range, initiativeName: label }] : []
            })
          }
          const range = rangeOf(item, item.from, item.to)
          return range ? [{ ...range, initiativeName: label }] : []
        })
  const net = buildNetGaps(intervals, {
    thresholdSeconds: BACHE_MIN_SECONDS,
    ...(toleranceSeconds > 0 ? { intraToleranceSeconds: toleranceSeconds } : null),
    // Reuniones de Calendar: MISMA exclusión que el header/timeline
    // (`buildDayTimeline` → `buildNetGaps({ busy })`), si no el modal inventa
    // bache con los minutos de reunión.
    ...(busy.length > 0 ? { busy } : null),
    ...(externalWork.length > 0 || switchCoverage.length > 0
      ? { coverage: [...externalWork, ...switchCoverage] }
      : null),
  })
  // Switches: con `preloadedSwitches` definido la lista del server viaja tal
  // cual al display (R4/D4, 0 recomputación); los tramos prorrateados del
  // canónico AGREGAN los que el server no trae (UNION, nunca quita). Sin él se
  // derivan solo de `externalWork` local, igual que antes.
  const legacySwitches = preloadedSwitches === undefined
  const switches: SingleModalSwitch[] = legacySwitches
    ? []
    : preloadedSwitches
        .map((item) => ({
          key: `${item.date}|${item.from}|${item.to}`,
          date: item.date,
          from: item.from,
          to: item.to,
          seconds: item.seconds,
          coveredBy: [...item.coveredBy],
        }))
        // Orden cronológico ASC, igual que el resto del día (la lista del
        // server llega DESC): misma lectura que la derivación legacy.
        .sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  const seenSwitches = new Set<string>(switches.map((item) => item.key))
  // Los tramos exactos que YA viajan dentro de un switch del server no se
  // duplican en el display (el envelope del server ya los resume).
  const preloadedPartKeys = new Set<string>(
    (preloadedSwitches ?? []).flatMap((item) =>
      (item.parts ?? []).map((part) => `${item.date}|${part.from}|${part.to}`),
    ),
  )
  for (const hit of net.coverageHits) {
    const from = toArgTime(new Date(hit.fromMs))
    const to = toArgTime(new Date(hit.toMs))
    const key = `${artDate}|${from}|${to}`
    if (seenSwitches.has(key) || preloadedPartKeys.has(key)) continue
    seenSwitches.add(key)
    switches.push({ key, date: artDate, from, to, seconds: hit.seconds, coveredBy: [...hit.names] })
  }
  switches.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  const survivors: Array<{ gap: (typeof net.counted)[number]; from: string; to: string }> = []
  for (const gap of net.counted) {
    const from = toArgTime(new Date(gap.fromMs))
    const to = toArgTime(new Date(gap.toMs))
    survivors.push({ gap, from, to })
  }
  // Breaks fijos: sin permitido extra (el splitter ya excluye lunch+breaks).
  const byViewKey = new Map<string, JustifiedBacheWindow>()
  for (const window of justifyWindows) {
    byViewKey.set(justifiedGapViewKey(window.date, window.from, window.to), window)
  }
  const gaps: SingleModalGap[] = []
  let totalNetSeconds = 0
  let pendingNetSeconds = 0
  let justifiedNetSeconds = 0
  let breakSeconds = 0
  survivors.forEach((survivor) => {
    const { gap, from, to } = survivor
    const auto = 0
    const netSeconds = Math.max(0, gap.seconds - auto)
    // Justificación de la ventana PADRE (paridad con `buildDayTimeline`, que
    // matchea `parentKey` para gaps partidos por pausa): un tramo de un gap
    // partido hereda la justificación de su ventana padre, no solo el match
    // exacto por tramo. Sin esto, la fila mostraba pendiente un tramo que el
    // header ya contaba justificado (divergencia modal ↔ header).
    const parentFrom =
      gap.gapGroupFromMs !== undefined ? toArgTime(new Date(gap.gapGroupFromMs)) : null
    const parentTo = gap.gapGroupToMs !== undefined ? toArgTime(new Date(gap.gapGroupToMs)) : null
    const exact =
      byViewKey.get(justifiedGapViewKey(artDate, from, to)) ??
      (parentFrom && parentTo
        ? byViewKey.get(justifiedGapViewKey(artDate, parentFrom, parentTo)) ?? null
        : null)
    // Suma con minutos ALMACENADOS (spec baches-partial-justify), no con el
    // neto de la ventana: un parcial 20/50 aporta 20, no 50.
    let justifiedSeconds = 0
    if (exact) {
      const stored = typeof exact.justifiedMinutes === "number" ? exact.justifiedMinutes * 60 : 0
      justifiedSeconds = Math.min(gap.seconds, Math.max(0, stored))
    } else {
      let sum = 0
      for (const window of justifyWindows) {
        if (window.date !== artDate) continue
        if (window.from >= from && window.to <= to) {
          sum += (typeof window.justifiedMinutes === "number" ? window.justifiedMinutes : 0) * 60
        }
      }
      justifiedSeconds = Math.min(gap.seconds, Math.max(0, sum))
    }
    const cappedJustifiedNet = Math.min(netSeconds, justifiedSeconds)
    const pendingNet = Math.max(0, netSeconds - cappedJustifiedNet)
    // Total = sin resto pendiente (parcial 20/50 sigue abierto).
    const isJustified = pendingNet <= 0 && netSeconds > 0
    const justifiedMinutes = bacheMinutes(cappedJustifiedNet)
    const pendingMinutes = bacheMinutes(pendingNet)
    totalNetSeconds += netSeconds
    pendingNetSeconds += pendingNet
    justifiedNetSeconds += cappedJustifiedNet
    breakSeconds += auto
    // Ancla corta: el gap posterior a una tarea <10′ netos conserva su
    // explainer ("esta tarea no es el bache…"). Solo kind=gap.
    let anchorTaskId: string | null = null
    let anchorSeconds: number | null = null
    if (gap.kind === "gap") {
      let prev: BuiltInterval | null = null
      for (const iv of intervals) {
        if (iv.endMs <= gap.fromMs && (!prev || iv.endMs > prev.endMs)) prev = iv
      }
      if (prev) {
        const prevNet = netTaskSeconds(prev.startMs, prev.endMs)
        if (prevNet < BACHE_MIN_SECONDS) {
          anchorTaskId = prev.taskId
          anchorSeconds = prevNet
        }
      }
    }
    gaps.push({
      key: `${artDate}-${from}-${to}-${gap.kind}`,
      date: artDate,
      from,
      to,
      kind: gap.kind,
      seconds: gap.seconds,
      autoBreakSeconds: auto,
      netSeconds,
      justifiedSeconds,
      pendingNetSeconds: pendingNet,
      isJustified,
      justification: exact?.justification ?? null,
      canJustify: exact?.canJustify ?? false,
      canVoid: exact?.canVoid ?? false,
      voidedJustifications: exact?.voidedJustifications ?? [],
      minutes: bacheMinutes(gap.seconds),
      justifiedMinutes,
      pendingMinutes,
      justifications: exact?.justifications ?? [],
      ...(gap.kind === "self" && gap.pieces && gap.pieces.length > 1
        ? {
            // Solo tramos legibles: las piezas de 0′ (microcortes por cobertura
            // prorrateada) no se listan — el bache muestra su total y, si hay
            // más de un tramo real, recién ahí el desglose.
            ...(gap.pieces.filter((p) => p.seconds >= 60).length > 1
              ? {
                  pieces: gap.pieces
                    .filter((p) => p.seconds >= 60)
                    .map((p) => ({
                      from: toArgTime(new Date(p.fromMs)),
                      to: toArgTime(new Date(p.toMs)),
                      minutes: bacheMinutes(p.seconds),
                      cuts: [...p.cuts],
                    })),
                }
              : null),
            ...(gap.cuts && gap.cuts.length > 0 ? { cuts: [...gap.cuts] } : { cuts: [...(gap.pieces[0]?.cuts ?? [])] }),
          }
        : null),
      ...(gap.transition
        ? {
            fromInitiative: gap.transition.fromInitiative,
            toInitiative: gap.transition.toInitiative,
            isRotation: gap.transition.isRotation,
            crossSource: gap.transition.crossSource,
          }
        : null),
      anchorTaskId,
      anchorSeconds,
    })
  })
  // Cronológico ASC (mañana→tarde): el día se lee en orden, como la timeline.
  gaps.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : 0))
  return {
    gaps,
    switches,
    totals: {
      count: gaps.length,
      totalNetSeconds,
      pendingNetSeconds,
      justifiedNetSeconds,
      breakSeconds,
      switchCount: switches.length,
    },
  }
}

type TaskView = {
  key: string
  taskId: string
  start: string
  end: string
  /**
   * Net de la tarea (sin almuerzo). Con net ≥10 min la fila ES bache y se
   * muestra con "(bache)"; con net menor la fila es solo el ANCLA de su espera
   * posterior (S2: la espera ≥10 min que le sigue sí es bache y debe tener
   * detalle) y se muestra como tarea corta, sin badge ni justificado propio.
   */
  durationSeconds: number
  attempt: number
  reintentos: number
  /**
   * Origen visible de la FILA (2026-09-14): true = en-tarea (la fila misma es
   * self-bache net>=10min con tarea abierta). Las filas ancla (net<10min, S2)
   * lo conservan en true pero la UI no les pinta el badge "En tarea" (no son
   * bache); el gap posterior es siempre entre-tareas (inter) — la UI lo pinta
   * con su propio badge "Entre tareas".
   */
  isIntraTask: boolean
  /** Bache posterior INTER (segundos netos, waterfill) hasta la siguiente; 0 si no hay o <10 min. */
  gapAfterSeconds: number
  /**
   * Iniciativas EXTERNAS que cubren la FILA (2026-09-16): la persona trabajó en
   * otra iniciativa durante esa ventana, así que la fila NO es bache (mismo
   * criterio que el overview y el timeline). Nombres deduplicados; [] = bache
   * normal.
   */
  coveredByInitiative: string[]
  /**
   * Iniciativas externas que cubren el gap posterior (tramo entero, sin
   * prorrateo). El tramo cubierto NO suma a `gapAfterSeconds`.
   */
  gapAfterCoveredByInitiative: string[]
  /**
   * Break flexible de la FILA (regla 2026-09-16, mismo permitido que el
   * overview): segundos automáticos de la propia tarea (0 sin consumo). La
   * fila sigue cruda en `durationSeconds` (la UI la marca con badge).
   */
  autoBreakSeconds: number
  /**
   * Break flexible del gap posterior: suma de los automáticos de sus piezas
   * contadas (cada tramo ≥10 min consume por separado, igual que el
   * agregado). `gapAfterSeconds` sigue crudo (la UI lo marca con badge).
   */
  gapAfterAutoBreakSeconds: number
  /**
   * Ventana HH:MM del gap posterior (from = fin cobertura, to = inicio
   * siguiente, mismo formato que el diálogo de justificar). Null sin gap
   * ≥10 min — solo para el match de justificados (el gapAfterSeconds ya es
   * neto, suma de tramos ≥10 min).
   */
  gapAfterFromHM: string | null
  gapAfterToHM: string | null
  /**
   * Transición de iniciativa del gap posterior (rotación 2026-09-14,
   * informativa): from/to son nombres display (null = desconocido), isRotation
   * = la siguiente ya apareció antes en el día (A→B→A), crossSource = cruza
   * planilla↔Supabase. Solo cuando el hueco va a otra iniciativa conocida.
   */
  gapAfterFrom: string | null
  gapAfterTo: string | null
  gapAfterIsRotation: boolean
  gapAfterCrossSource: boolean
  /** "Rotación: X → Y" (+ " · vuelve a Y") — null sin cambio conocido. */
  gapAfterRotationLabel: string | null
  /** "Planilla → Supabase" (o viceversa) — null sin cruce. */
  gapAfterCrossLabel: string | null
  /**
   * Segundos de almuerzo 12:55–14:05 excluidos del net de la tarea
   * (vía `getLunchOverlapSeconds`, misma fórmula prioritaria que el
   * splitter). >0 → la fila muestra "Excluye … (X no contados)".
   */
  lunchExcludedSeconds: number
  /**
   * Segundos de break 11:00–11:15/16:00–16:15 excluidos del net de la tarea
   * (vía `getBreaksOverlapSeconds`). Se suman al lunch para el "no contados".
   */
  breakExcludedSeconds: number
  /**
   * Motivos de las pausas que cortan la tarea (fix etiquetas 2026-09-14):
   * ["lunch"] / ["break-afternoon"] / ["break-morning","lunch"] / [] sin
   * cruce. La fila etiqueta "Excluye {motivo}" en vez del genérico almuerzo.
   */
  pauseCuts: PauseCutReason[]
  /**
   * Segundos de almuerzo excluidos del gap posterior (mismo helper sobre
   * [fin cobertura, inicio siguiente]). >0 → el gap muestra "pausa neta,
   * {motivo} excluido" (el gapAfterSeconds ya es neto, sin pausas).
   */
  gapAfterLunchExcludedSeconds: number
  /** Segundos de break excluidos del gap posterior. */
  gapAfterBreakExcludedSeconds: number
  /** Motivos de la pausa que corta el gap posterior. */
  gapAfterPauseCuts: PauseCutReason[]
}

export function MemberDayDialog({
  open,
  onOpenChange,
  memberName,
  artDate,
  schemaId,
  memberId,
  personId = null,
  readOnly = false,
  initiativeTitle,
  toleranceSeconds = SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
}: MemberDrilldownProps) {
  const router = useRouter()
  const [deliveries, setDeliveries] = useState<InitiativeDeliveryRow[] | null>(null)
  const [externalWorkList, setExternalWorkList] = useState<ExternalWorkInterval[]>([])
  const [timeline, setTimeline] = useState<DayTimeline | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Clave de lo cargado: evita mostrar tareas de otro miembro si el diálogo
  // se reabre con distinta selección (el parent remonta por key, esto cubre
  // el caso de mismo key reabierto con datos frescos en camino).
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const requestKey = `${artDate}|${schemaId}|${memberId}`
  // Justificados del día para badge + neto pendiente (misma fuente que el
  // día completo del PM, sin segundo modal): scope Supabase
  // (supabase:<schema>|personId|fecha|HH:MM). Sheets usa su propio diálogo
  // por member (task-sheet-detail, intacto).
  const [justifyWindows, setJustifyWindows] = useState<JustifiedBacheWindow[] | null>(null)
  // Switches y exceso del día: los devuelve la MISMA llamada de
  // `getBacheWindowsAction` que ya trae los justificados — el diálogo los
  // consume tal cual (R4/D4), sin recomputar ni consultar de nuevo (R8). `null`
  // en switches = todavía sin cargar → buildSingleModalGaps cae a la
  // derivación legacy por externalWork.
  const [switchWindows, setSwitchWindows] = useState<BacheSwitchWindow[] | null>(null)
  const [excessBuckets, setExcessBuckets] = useState<BacheExcessWindow[]>([])
  // Reuniones de Calendar del día: la MISMA exclusión que aplica el header
  // (`buildDayTimeline` recibe `busy`). Viajan en la respuesta de
  // `getBacheWindowsAction`, que ya las lee para sus ventanas → 0 queries
  // nuevas. Sin esto el modal contaba la reunión como bache.
  const [dayMeetings, setDayMeetings] = useState<MeetingWindowMs[]>([])
  // Audit de cortitos SERVIDO por getBacheWindowsAction (mismas piezas con las
  // que el server armó los buckets): vía autoritativa. La timeline es
  // best-effort; si su fetch falla o no trae los tramos, este cae de respaldo.
  const [serverAudit, setServerAudit] = useState<{
    pieces: BacheAuditGapPiece[]
    toleranceSeconds: number
  } | null>(null)
  const [derivedTitle, setDerivedTitle] = useState<string>(initiativeTitle ?? schemaId.slice(0, 8))
  // Form inline por fila (modal único, sin encadenado): una sola fila abierta
  // por vez, mismo payload/reglas que el día completo del PM.
  const [formKey, setFormKey] = useState<string | null>(null)
  const [motive, setMotive] = useState("")
  const [link, setLink] = useState("")
  const [formError, setFormError] = useState<string | null>(null)
  const [formPending, setFormPending] = useState(false)
  const [voidPending, setVoidPending] = useState<string | null>(null)
  // Minutos elegidos en el slider (spec baches-partial-justify): default al
  // resto pendiente (neto en fresca, remanente en parcial), min 1, max resto.
  const [selMinutes, setSelMinutes] = useState<number | null>(null)
  const cleanPersonId = (personId ?? "").trim() || null
  // Solo supervisor con persona vinculada justifica (PM read-only sin botones,
  // badges visibles). El server revalida canJustify/canVoid igual.
  const canOpenJustify = !readOnly && cleanPersonId !== null
  const justifyTaskId = `supabase:${schemaId.trim()}`

  const refreshJustified = useCallback(() => {
    if (!open || !cleanPersonId) return Promise.resolve()
    return getBacheWindowsAction(justifyTaskId, "", artDate, artDate, cleanPersonId).then((result) => {
      if (result.ok) {
        setJustifyWindows(result.data.windows)
        setSwitchWindows(result.data.switches)
        setExcessBuckets(result.data.excess)
        setDayMeetings(meetingsOf(result.data.meetings, artDate))
        setServerAudit({ pieces: result.data.auditGaps, toleranceSeconds: result.data.auditToleranceSeconds })
      }
    })
  }, [open, cleanPersonId, justifyTaskId, artDate])

  // Igual que el justificar de baches inline: refresca los datos del diálogo
  // (MISMO fetch, 0 queries nuevas) y luego la página para que los KPIs/tabla
  // reflejen el exceso justificado/anulado.
  const refreshAfterExcess = useCallback(async () => {
    await refreshJustified()
    router.refresh()
  }, [refreshJustified, router])

  useEffect(() => {
    if (!open || loadedKey === requestKey) return
    let cancelled = false
    // UNA sola ida y vuelta (perf 2026-11-03): antes eran tres server actions
    // en paralelo —cada una repetía roster, entregas, matches y cobertura— y
    // tres hidrataciones. El payload trae filas + cobertura + timeline +
    // ventanas/switches/exceso/audit/reuniones de la MISMA carga.
    getMemberDayDetailAction(artDate, schemaId, memberId, cleanPersonId)
      .then((result) => {
        if (cancelled) return
        if (!result.ok) {
          setError(result.error)
          setLoadedKey(requestKey)
          return
        }
        setError(null)
        // Modal único: se guardan las filas crudas + cobertura externa; la
        // lista ≥10′ (self+gap, con ancla corta + flex + justificados) la arma
        // buildSingleModalGaps en el render, misma fuente que el día completo.
        setDeliveries(result.data.deliveries)
        setExternalWorkList(result.data.externalWork)
        setTimeline(result.data.timeline)
        setJustifyWindows(result.data.bache.windows)
        setSwitchWindows(result.data.bache.switches)
        setExcessBuckets(result.data.bache.excess)
        setDayMeetings(meetingsOf(result.data.bache.meetings, artDate))
        setServerAudit({
          pieces: result.data.bache.auditGaps,
          toleranceSeconds: result.data.bache.auditToleranceSeconds,
        })
        // Nombre real para el título (JOIN initiatives, sin query extra):
        // fallback al prop o al schema corto.
        setDerivedTitle(result.data.deliveries[0]?.initiative_name ?? initiativeTitle ?? schemaId.slice(0, 8))
        setLoadedKey(requestKey)
      })
      .catch(() => {
        // Sin catch el diálogo quedaba en "Cargando…" eterno ante un fallo
        // de red: se muestra el error en vez de colgar.
        if (cancelled) return
        setError("No se pudo cargar el detalle")
        setLoadedKey(requestKey)
      })
    return () => {
      cancelled = true
    }
  }, [open, artDate, schemaId, memberId, requestKey, loadedKey, initiativeTitle, cleanPersonId])

  // Al cerrar se limpia: cada apertura parte de "cargando" y refetchea
  // (en handler, no en efecto — react-hooks/set-state-in-effect).
  function handleOpenChange(next: boolean) {
    if (!next) {
      setDeliveries(null)
      setExternalWorkList([])
      setTimeline(null)
      setError(null)
      setLoadedKey(null)
      setJustifyWindows(null)
      setSwitchWindows(null)
      setExcessBuckets([])
      setDayMeetings([])
      setServerAudit(null)
      setFormKey(null)
      setFormError(null)
      setSelMinutes(null)
      setMotive("")
      setLink("")
      setVoidPending(null)
    }
    onOpenChange(next)
  }

  const loading = loadedKey !== requestKey

  // Modal único día completo (sin segundo fetch): filas + justificados +
  // switches + exceso de la carga inicial → buildSingleModalGaps (buildNetGaps
  // counted + flex + justificados) y ExcessJustifyList DENTRO del timeline del
  // usuario (con cortitos de la timeline cargada). El click aporta
  // miembro+fecha+iniciativa para el título; la lista es TODA la de esa
  // iniciativa+día. `switchWindows ?? undefined`: si todavía no llegó el fetch,
  // se mantiene la derivación legacy (mismo render que antes).
  const singleModal = buildSingleModalGaps(
    deliveries ?? [],
    artDate,
    externalWorkList,
    justifyWindows ?? [],
    switchWindows ?? undefined,
    dayMeetings,
    toleranceSeconds,
  )

  // Cortitos por bucket para auditar DENTRO del timeline del usuario (0
  // queries: la timeline YA cargada del diálogo, misma clasificación que el
  // donut y que `excessAuditGroups` — no recalcular con otra lógica — más la
  // sección fuera de período para que el header cierre gap por gap).
  const excessAuditByBucket = useMemo(() => {
    // 1) Piezas del server (autoritativas: mismas que arman los buckets y la
    //    misma tolerancia). Si traen filas, mandan.
    if (serverAudit) {
      const fromServer = auditPiecesByBucket(serverAudit.pieces, serverAudit.toleranceSeconds)
      if ([...fromServer.values()].some((rows) => rows.length > 0)) return fromServer
    }
    // 2) Respaldo: timeline ya cargada del diálogo (0 queries).
    return timeline
      ? groupTimelineGapsByExcessBucket(timeline.gaps, artDate, toleranceSeconds)
      : new Map()
  }, [serverAudit, timeline, artDate, toleranceSeconds])

  // Exceso justificado por período (anclaje 083) del día: mismo valor que el
  // header resta vía `justifiedExcessSeconds`. Fuente: `excessBuckets` ya
  // fetcheados (0 queries nuevas).
  const justifiedExcessSeconds = excessBuckets.reduce(
    (sum, bucket) => sum + Math.max(0, bucket.justifiedMinutes) * 60,
    0,
  )
  // Footer de cierre del modal (fix R5): los TRES términos PENDIENTES que el
  // header muestra, computados con la MISMA fuente y matemática que el header
  // (`timelinePauseReconcile`), así `total == header.libres` por construcción.
  const modalReconcile = timeline
    ? timelinePauseReconcile(
        timeline,
        toleranceSeconds ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
        justifiedExcessSeconds,
      )
    : null

  async function handleVoid(justificationId: string) {
    setVoidPending(justificationId)
    setFormError(null)
    const result = await voidGapJustificationAction(justificationId)
    setVoidPending(null)
    if (!result.ok) {
      setFormError(result.error)
      return
    }
    setFormKey(null)
    setSelMinutes(null)
    await refreshJustified()
    router.refresh()
  }

  async function handleSubmit(gap: SingleModalGap) {
    if (!motive.trim()) {
      setFormError("El motivo no puede estar vacío.")
      return
    }
    const pending = Math.max(0, gap.pendingMinutes)
    const minutes = Math.min(Math.max(1, selMinutes ?? pending), Math.max(1, pending))
    setFormPending(true)
    setFormError(null)
    const result = await createGapJustificationAction({
      taskId: justifyTaskId,
      memberId: "",
      personId: cleanPersonId,
      gapDate: gap.date,
      windowFrom: gap.from,
      windowTo: gap.to,
      minutes,
      motive: motive.trim(),
      link: link.trim() ? link.trim() : null,
    })
    setFormPending(false)
    if (!result.ok) {
      setFormError(result.error)
      return
    }
    setMotive("")
    setLink("")
    setFormKey(null)
    setSelMinutes(null)
    await refreshJustified()
    router.refresh()
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{memberName}</DialogTitle>
          <DialogDescription title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 excluido">
            Tarea ≥10′ o espera ≥10′ · sin almuerzo
          </DialogDescription>
        </DialogHeader>

        {error && !loading ? (
          <p className="py-6 text-center text-sm text-destructive">{error}</p>
        ) : loading ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando tareas…</p>
        ) : (
          <div className="space-y-4">
            {timeline ? (
              <MemberTimeline
                timeline={timeline}
                artDate={artDate}
                toleranceSeconds={toleranceSeconds ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS}
                justifiedExcessSeconds={justifiedExcessSeconds}
                // Compacto: en el modal la lista ≥10′ de abajo YA es el detalle
                // de cada bache. Sin esto el mismo gap se leía dos veces (cards
                // arriba + filas abajo).
                compact
              />
            ) : null}
            {deliveries === null || deliveries.length === 0 ? (
              <p className="py-3 text-center text-sm text-muted-foreground">
                Sin tareas este día.
              </p>
            ) : singleModal.gaps.length === 0 &&
              singleModal.switches.length === 0 &&
              excessBuckets.length === 0 ? (
              <p className="py-3 text-center text-sm text-muted-foreground">
                Sin baches ≥10′ este día.
              </p>
            ) : (
              <div className="space-y-4">
                {/* Exceso DENTRO del timeline del usuario (por período, con
                    cortitos auditables): bloque interactivo COMPARTIDO con el
                    diálogo del PM — una sola implementación de render Y del
                    flujo. El supervisor justifica (motivo+link+ slider) y anula
                    acá mismo reusando `anchorKind='excess'` (083 + clamp O2);
                    el PM queda read-only (gate server-side). Los datos son los
                    YA fetcheados por getBacheWindowsAction
                    (`result.data.excess`), sin query nueva (R8); onChanged
                    refresca ese MISMO fetch. Los cortitos salen de la timeline
                    YA cargada (`groupTimelineGapsByExcessBucket`, misma
                    clasificación que el donut — 0 matemática nueva). Va ANTES
                    de la lista ≥10′: el control del exceso vive junto a su
                    timeline, no al pie. */}
                <ExcessJustifyList
                  excess={excessBuckets}
                  anchor={{ taskId: justifyTaskId, memberId: "", personId: cleanPersonId }}
                  onChanged={refreshAfterExcess}
                  readOnly={readOnly}
                  showDate={false}
                  auditByBucket={excessAuditByBucket}
                  reconcile={
                    modalReconcile
                      ? {
                          pendingBacheSeconds: modalReconcile.pendingBacheSeconds,
                          pendingExcessSeconds: modalReconcile.pendingExcessSeconds,
                          justifiedBacheSeconds: modalReconcile.justifiedBacheSeconds,
                          justifiedExcessSeconds: modalReconcile.justifiedExcessSeconds,
                          offPeriodSeconds: modalReconcile.offPeriodSeconds,
                        }
                      : undefined
                  }
                />
                {singleModal.gaps.length > 0 ? (
                  <div
                    title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 excluido"
                    className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1"
                  >
                    <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                      Baches del día
                    </h3>
                    {/* Totales y conteos bajados a nota al pie del encabezado: la
                        cuenta del día ya está en el "Resumen del día" del bloque
                        de exceso, arriba — acá solo hace falta el desglose. */}
                    <p className="text-[11px] tabular-nums text-muted-foreground/80">
                      {singleModal.totals.count} gap{singleModal.totals.count === 1 ? "" : "s"} ·{" "}
                      {formatBacheMinutes(singleModal.totals.totalNetSeconds)} total neto ·{" "}
                      {formatBacheMinutes(singleModal.totals.pendingNetSeconds)} pendientes ·{" "}
                      {formatBacheMinutes(singleModal.totals.justifiedNetSeconds)} justificados
                      {singleModal.totals.breakSeconds > 0
                        ? ` · ${formatBacheMinutes(singleModal.totals.breakSeconds)} break`
                        : null}
                    </p>
                    <span
                      title="Bache: pausa neta (dentro de una tarea o espera hasta la siguiente) de 10 min o más."
                      className="text-[10px] tracking-wide text-muted-foreground/70 uppercase"
                    >
                      {"baches ≥10′"}
                    </span>
                  </div>
                ) : null}
                <ul className="space-y-2.5">
                  {singleModal.gaps.map((gap) => {
                    const origin = bacheOriginOfKind(gap.kind)
                    const originLabel = origin === "en-tarea" ? "En tarea" : "Entre tareas"
                    const formOpen = formKey === gap.key
                    const hasExact =
                      gap.justification !== null ||
                      gap.canJustify ||
                      gap.canVoid ||
                      gap.voidedJustifications.length > 0
                    // Sin segundo modal: el justificar vive inline en la fila.
                    // Con ventana exacta se respeta su canJustify del server;
                    // sin exacta (divergencia rara) se ofrece igual y el server valida.
                    // Parcial (20/50, con resto) sigue accionable: el remanente
                    // se justifica con el mismo form (slider al resto).
                    const netMinutes = bacheMinutes(gap.netSeconds)
                    const isPartial = gap.justifiedMinutes > 0 && gap.pendingMinutes > 0
                    const sel = Math.min(
                      Math.max(1, selMinutes ?? gap.pendingMinutes),
                      Math.max(1, gap.pendingMinutes),
                    )
                    const showJustifyButton =
                      canOpenJustify && gap.pendingMinutes > 0 && !gap.isJustified && (!hasExact || gap.canJustify)
                    return (
                      <li
                        key={gap.key}
                        className={`rounded-xl border px-3.5 py-3 ${
                          gap.isJustified
                            ? "border-blue-500/20 bg-blue-500/5"
                            : "border-destructive/25 bg-destructive/5"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            {/* Cuánto primero, con su unidad al lado y solo en su
                                renglón: es lo que el lector busca al abrir. */}
                            <p className="flex items-baseline gap-1.5">
                              <span
                                className={`text-2xl leading-none font-semibold tabular-nums ${
                                  gap.isJustified ? "text-blue-600 dark:text-blue-400" : "text-destructive"
                                }`}
                              >
                                {isPartial
                                  ? formatBacheMinutes(gap.pendingMinutes * 60)
                                  : formatBacheMinutes(gap.seconds)}
                              </span>
                              <span className="text-[11px] tracking-wide text-muted-foreground/80 uppercase">
                                {gap.isJustified ? "justificado" : isPartial ? "pendientes" : "sin justificar"}
                              </span>
                            </p>
                            <p className="mt-1.5 text-sm font-medium tabular-nums text-foreground">
                              {gap.from} → {gap.to}
                            </p>
                            {isPartial ? (
                              <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground/80">
                                {gap.justifiedMinutes}′ de {netMinutes}′ justificados
                              </p>
                            ) : null}
                          </div>
                          {bacheMinutes(gap.seconds) >= LONG_BACHE_MINUTES ? (
                            <Badge variant="destructive">Bache largo</Badge>
                          ) : null}
                        </div>
                        {/* Contexto demotado (origen, estado, corte, rotación,
                            fuente): presente, pero en una línea apagada que no
                            compite con la cifra ni con la acción. */}
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          <span
                            title={BACHE_ORIGIN_TIP[origin]}
                            className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                          >
                            {originLabel}
                          </span>
                          {gap.isJustified ? (
                            <span
                              title={gap.justification?.motive ?? undefined}
                              className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400"
                            >
                              Justificado
                            </span>
                          ) : null}
                          {(gap.cuts?.length ?? 0) > 0 ? (
                            <span
                              title="El bache cruza una pausa: se cuenta neto por tramos, nunca continuo"
                              className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              {pauseCutHeaderLabel(gap.cuts ?? [])}
                            </span>
                          ) : null}
                          {gap.fromInitiative || gap.toInitiative ? (
                            <span
                              title={`Rotación de iniciativa a ${gap.toInitiative ?? "?"}${gap.isRotation ? " (vuelve a la anterior del día)" : ""}`}
                              className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              Rotación: {gap.fromInitiative ?? "?"} → {gap.toInitiative ?? "?"}
                              {gap.isRotation ? ` · vuelve a ${gap.toInitiative ?? "?"}` : ""}
                            </span>
                          ) : null}
                          {gap.crossSource ? (
                            <span
                              title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                              className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              Planilla ↔ Supabase
                            </span>
                          ) : null}
                        </div>
                        {gap.pieces && gap.pieces.length > 1 ? (
                          <ul className="mt-1.5 space-y-0.5 border-l border-foreground/10 pl-3">
                            {gap.pieces.map((piece) => (
                              <li
                                key={`${piece.from}|${piece.to}`}
                                className="text-[11px] tabular-nums text-muted-foreground"
                              >
                                {piece.from} → {piece.to} · {piece.minutes}′ ·{" "}
                                {pauseCutPieceLabel(piece.cuts ?? gap.cuts ?? [])}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {gap.anchorTaskId !== null && gap.anchorSeconds !== null ? (
                          <p className="mt-1.5 flex items-center gap-1 text-[11px] text-muted-foreground/80">
                            <ClockIcon className="size-3" aria-hidden />
                            <span>
                              Esta tarea no es el bache — el bache es su espera de{" "}
                              {formatBacheMinutes(gap.seconds)} hasta la siguiente
                            </span>
                          </p>
                        ) : null}
                        {isPartial && gap.justifications.length > 0 ? (
                          <ul className="mt-1.5 space-y-1.5">
                            {gap.justifications.map((item) => (
                              <li key={item.id} className="rounded-lg bg-blue-500/10 px-2.5 py-1.5">
                                <p className="flex flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 flex-1 text-xs text-foreground">
                                    {item.motive} · {item.minutes}′
                                  </span>
                                  {gap.canVoid ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      disabled={voidPending === item.id}
                                      onClick={() => handleVoid(item.id)}
                                      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                                    >
                                      {voidPending === item.id ? "Anulando…" : "Anular"}
                                    </Button>
                                  ) : null}
                                </p>
                                <p className="mt-0.5 text-[11px] text-muted-foreground">
                                  Justificado por {item.authorName ?? "supervisor"} · {item.createdAt.slice(0, 10)}
                                </p>
                              </li>
                            ))}
                          </ul>
                        ) : gap.justification ? (
                          <div className="mt-1.5 rounded-xl border border-blue-500/20 bg-blue-500/10 px-3 py-2.5">
                            <p className="text-sm text-foreground">{gap.justification.motive}</p>
                            <div className="mt-1.5 flex flex-wrap items-center gap-2">
                              {gap.justification.link ? (
                                <a
                                  href={gap.justification.link}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
                                >
                                  Ver link justificado
                                </a>
                              ) : null}
                              <span className="text-[11px] text-muted-foreground">
                                Justificado por {gap.justification.authorName ?? "supervisor"} ·{" "}
                                {gap.justification.createdAt.slice(0, 10)}
                              </span>
                              {gap.canVoid ? (
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="sm"
                                  disabled={voidPending === gap.justification.id}
                                  onClick={() => handleVoid(gap.justification?.id ?? "")}
                                  className="ml-auto h-7 text-xs text-muted-foreground hover:text-destructive"
                                >
                                  {voidPending === gap.justification.id ? "Anulando…" : "Anular"}
                                </Button>
                              ) : null}
                            </div>
                            {gap.voidedJustifications.length > 0 ? (
                              <ul className="mt-2 space-y-1.5">
                                {gap.voidedJustifications.map((voided) => (
                                  <li key={voided.id} className="rounded-lg bg-muted/40 px-2.5 py-1.5">
                                    <p className="text-xs text-muted-foreground">{voided.motive}</p>
                                    <p className="mt-1 text-[11px] text-muted-foreground">
                                      {voided.authorName ?? "supervisor"} · anulada el{" "}
                                      {(voided.voidedAt ?? voided.createdAt).slice(0, 10)}
                                    </p>
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                          </div>
                        ) : null}
                        {showJustifyButton && !formOpen ? (
                          <div className="mt-2.5 flex justify-end">
                            {/* Alcance UNA VENTANA: la acción de más peso del
                                diálogo (rellena). El "Justificar pendientes"
                                del período de exceso queda en `outline`. */}
                            <Button
                              type="button"
                              size="sm"
                              className="h-8 text-xs"
                              onClick={() => {
                                setFormKey(gap.key)
                                setSelMinutes(Math.max(1, gap.pendingMinutes))
                                setMotive("")
                                setLink("")
                                setFormError(null)
                              }}
                            >
                              {isPartial ? (
                                `Justificar restante (${gap.pendingMinutes}′)`
                              ) : (
                                <>
                                  Justificar<span className="font-normal opacity-80"> bache</span>
                                </>
                              )}
                            </Button>
                          </div>
                        ) : null}
                        {showJustifyButton && formOpen ? (
                          <div className="mt-2 space-y-2 rounded-xl border border-foreground/10 bg-muted/30 p-3">
                            <p className="text-[11px] tabular-nums text-muted-foreground">
                              {gap.justifiedMinutes > 0
                                ? `La ventana neta es ${netMinutes}′ (sin almuerzo) — ${gap.justifiedMinutes}/${netMinutes} ya justificados.`
                                : `La ventana neta es ${netMinutes}′ (sin almuerzo) — se registra ${netMinutes}′.`}
                            </p>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`minutes-${gap.key}`} className="text-xs">
                                Minutos a justificar — {sel}′ de {gap.pendingMinutes}′ pendientes ({gap.justifiedMinutes}/{netMinutes})
                              </Label>
                              <div className="flex items-center gap-3">
                                <Slider
                                  {...minutesSliderProps(selMinutes ?? gap.pendingMinutes, gap.pendingMinutes, setSelMinutes)}
                                  className="flex-1"
                                  aria-label="Minutos a justificar"
                                />
                                <span
                                  aria-live="polite"
                                  title="Minutos a justificar (se actualiza al arrastrar)"
                                  className="shrink-0 text-xs font-medium tabular-nums text-foreground"
                                >
                                  {sel}′
                                </span>
                              </div>
                            </div>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`motive-${gap.key}`} className="text-xs">
                                Motivo
                              </Label>
                              <Textarea
                                id={`motive-${gap.key}`}
                                value={motive}
                                onChange={(event) => setMotive(event.target.value)}
                                placeholder="Ej: 1:1 con gerencia no agendado"
                                rows={2}
                                className="text-sm"
                              />
                            </div>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`link-${gap.key}`} className="text-xs">
                                Link (opcional)
                              </Label>
                              <Input
                                id={`link-${gap.key}`}
                                value={link}
                                onChange={(event) => setLink(event.target.value)}
                                placeholder="https://…"
                                inputMode="url"
                                className="h-8 text-sm"
                              />
                            </div>
                            {formError ? <p className="text-xs text-destructive">{formError}</p> : null}
                            <div className="flex justify-end gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={formPending}
                                onClick={() => {
                                  setFormKey(null)
                                  setFormError(null)
                                  setSelMinutes(null)
                                }}
                              >
                                Cancelar
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={formPending}
                                onClick={() => handleSubmit(gap)}
                              >
                                {formPending ? "Enviando…" : "Enviar"}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
                {singleModal.switches.length > 0 ? (
                  // Leyenda SUTIL (2026-11-04): una línea de texto, sin caja ni
                  // encabezado ni explicador. El detalle por tramo ya se ve en
                  // las cards del timeline.
                  <p
                    className="mt-3 text-[11px] text-muted-foreground/80 tabular-nums"
                    title="No cuenta como bache: la persona trabajó en otra iniciativa en ese rango"
                  >
                    En otra iniciativa:{" "}
                    {singleModal.switches
                      .map((item) => `${item.from} → ${item.to} · ${bacheMinutes(item.seconds)}′ · ${item.coveredBy.join(", ")}`)
                      .join(" · ")}{" "}
                    (no cuenta como bache)
                  </p>
                ) : null}
              </div>
            )}
          </div>
        )}
        {/* Modal único: sin BachePersonDialog encadenado — justificar/anular es inline por fila. */}
      </DialogContent>
    </Dialog>
  )
}

/**
 * Agrupa intentos por tarea (gana el mayor, como el ranking), deriva
 * horarios y devuelve SOLO las tareas-bache (net >=10 min, tarea-y-espera
 * 2026-09-14, lunch-only desde la regla flexible 2026-09-16) ordenadas de
 * mayor a menor net. Cada fila ES un bache por definición (su net sin
 * almuerzo); `durationSeconds` es el NET (bache), no el wall crudo
 * (start/end siguen siendo wall para el horario). El bache posterior
 * (`gapAfterSeconds`) es SOLO el inter hasta la siguiente (waterfill
 * + splitGapByWindows + piso 10 min por tramo, misma matemática que
 * `buildNetGaps` counted): se calcula sobre el orden CRONOLÓGICO real con
 * TODAS las tareas ANTES de filtrar/reordenar, así "hasta la siguiente" no
 * miente. El own-interior NO se suma al gapAfter (colapsa en la propia fila:
 * sin doble-vía self+intra). Filtrar después evita inflar el gap con el
 * trabajo corto oculto.
 * Transición (rotación 2026-09-14, informativa): cuando el hueco va a otra
 * iniciativa conocida (schema_id distinto), la fila expone gapAfterFrom/To +
 * isRotation (el destino ya apareció antes en el día) + crossSource
 * (planilla↔Supabase por namespace) con sus etiquetas listas para la UI.
 *
 * Break flexible (decisión 2026-09-16): re-finaliza por pieza contada ANTES
 * del merge en `gapAfter` (cada tramo ≥10 min consume por separado — el
 * merge fusionado diverge del agregado, caso 12:50→16:05: 300s de mañana
 * fusionado vs 0 partido). Reutiliza la fuente única la lista plana
 * la lista plana cronológica (filas self + piezas del gap, pre-filtro, mismo
 * orden que el `counted` canónico) con alcance (tarea, fecha, ventana). Las
 * filas siguen crudas (`durationSeconds`/`gapAfterSeconds`); el automático
 * viaja en `autoBreakSeconds`/`gapAfterAutoBreakSeconds` para badges + neto
 * pendiente. `artDate` agrupa el consumo por día (las filas son de un solo
 * día por contrato del caller; ausente = un solo grupo).
 *
 * Cobertura externa (decisión 2026-09-16): `externalWork` (opcional) es el
 * trabajo de la MISMA persona/día en OTRAS iniciativas — las filas y los tramos
 * posteriores que pisan esos intervalos se marcan como cambio de iniciativa y
 * NO cuentan como bache (misma semántica y misma fuente de nombres que el
 * timeline: `externalCoverNames`, overlap estricto sin prorrateo). Ausente =
 * comportamiento idéntico al de siempre.
 */
export function toTaskViews(
  rows: InitiativeDeliveryRow[],
  artDate?: string | null,
  externalWork: ReadonlyArray<ExternalWorkInterval> = [],
  /**
   * `includeAnchors` (opt-in, default false = contrato de siempre): conserva
   * la fila ANCLA de un bache posterior ≥10 min aunque la tarea sea corta
   * (<10 min netos). Sin el ancla, ese bache quedaba sin detalle aunque la
   * timeline lo pintara rojo (S2). El ancla sobrevive como registro NO-bache
   * (sin badge ni justificado propio, sin sumar pendiente propia); la regla
   * ≥10 min no cambia: solo filas y esperas ≥10 min cuentan.
   */
  opts?: { includeAnchors?: boolean },
): TaskView[] {
  const adapted = rows.map((row) => ({
    task_id: row.task_id,
    submitted_at: row.submitted_at,
    duration_seconds: row.duration_seconds,
    attempt_number: row.attempt_number,
    // El colapso de sesiones con mismo arranque (2026-10-15) agrupa por
    // (schema, username); sin estos dos campos la fila no colapsa.
    schema_id: row.schema_id,
    rpc_username: row.rpc_username,
    row,
  }))
  const unique = dedupeDeliveries(adapted)
  const attemptsByTask = new Map<string, number>()
  for (const item of adapted) {
    attemptsByTask.set(item.task_id, (attemptsByTask.get(item.task_id) ?? 0) + 1)
  }
  const views: Array<Omit<TaskView, "gapAfterSeconds" | "gapAfterFromHM" | "gapAfterToHM" | "gapAfterLunchExcludedSeconds" | "gapAfterBreakExcludedSeconds" | "gapAfterPauseCuts" | "gapAfterFrom" | "gapAfterTo" | "gapAfterIsRotation" | "gapAfterCrossSource" | "gapAfterRotationLabel" | "gapAfterCrossLabel" | "autoBreakSeconds" | "gapAfterAutoBreakSeconds" | "gapAfterCoveredByInitiative"> & { startMs: number; endMs: number; netSeconds: number; schemaId: string | null; initiativeName: string | null }> = []
  for (const item of unique) {
    const interval = toInterval(
      item.submitted_at,
      item.duration_seconds,
      (item as { session_submits_ms?: readonly number[] }).session_submits_ms,
    )
    if (!interval) continue
    const net = netTaskSeconds(interval.startMs, interval.endMs)
    views.push({
      key: item.task_id,
      taskId: item.task_id,
      startMs: interval.startMs,
      endMs: interval.endMs,
      netSeconds: net,
      start: formatArgTime(new Date(interval.startMs).toISOString()),
      end: formatArgTime(item.submitted_at),
      durationSeconds: net,
      attempt: item.attempt_number,
      reintentos: (attemptsByTask.get(item.task_id) ?? 1) - 1,
      // La fila ES self-bache (en-tarea): tarea abierta net>=10min.
      isIntraTask: true,
      // Transición: la iniciativa productora (schema_id crudo + nombre del
      // JOIN; null = legacy sin traza — nunca emite rotación).
      schemaId: (item.row as { schema_id?: string | null }).schema_id ?? null,
      initiativeName: (item.row as { initiative_name?: string | null }).initiative_name ?? null,
      // Pausas excluidas del net (misma fórmula que el splitter; la fila
      // muestra "Excluye {motivo}…" si >0).
      lunchExcludedSeconds: getLunchOverlapSeconds(interval.startMs, interval.endMs),
      breakExcludedSeconds: getBreaksOverlapSeconds(interval.startMs, interval.endMs),
      pauseCuts: getPauseCutReasons(interval.startMs, interval.endMs),
      // Cobertura externa de la FILA: si la persona trabajaba en otra
      // iniciativa en esa ventana, la fila es un cambio de iniciativa.
      coveredByInitiative: externalCoverNames(interval.startMs, interval.endMs, externalWork),
    })
  }
  // Orden cronológico por ms (los labels "HH:MM" ya vienen cero-padeados,
  // pero comparar strings acopla el orden al formato).
  views.sort((a, b) => a.startMs - b.startMs)
  // Gap posterior INTER solamente (tarea-y-espera): desde la cobertura
  // extendida (waterfill: máximo fin visto, incluye baches para no duplicar)
  // hasta la siguiente. Cada tramo >=10 min suma (igual que counted).
  const gapAfters = new Array<number>(views.length).fill(0)
  const gapAfterFromHM: Array<string | null> = views.map(() => null)
  const gapAfterToHM: Array<string | null> = views.map(() => null)
  const gapAfterLunch = new Array<number>(views.length).fill(0)
  const gapAfterBreak = new Array<number>(views.length).fill(0)
  const gapAfterCuts: PauseCutReason[][] = views.map(() => [])
  // Piezas contadas del gap posterior (cada tramo ≥10 min, con su ventana
  // HH:MM) para el merge en
  // `gapAfterSeconds`.
  const gapAfterPieces: Array<Array<{ fromHM: string; toHM: string; seconds: number }>> = views.map(() => [])
  // Iniciativas externas que cubren el gap posterior (tramo entero, sin
  // prorrateo): esos tramos NO son bache y no cuentan en `gapAfterSeconds`.
  const gapAfterCovered: string[][] = views.map(() => [])
  // Transición del gap posterior (rotación 2026-09-14, informativa): se
  // resuelve en orden cronológico con TODAS (igual que el gapAfter) — from =
  // la fila actual, to = la siguiente; isRotation = to ya apareció antes en
  // el día (historial de schemas distintos consecutivos).
  const gapAfterTransitions: Array<Pick<TaskView, "gapAfterFrom" | "gapAfterTo" | "gapAfterIsRotation" | "gapAfterCrossSource" | "gapAfterRotationLabel" | "gapAfterCrossLabel">> =
    views.map(() => ({
      gapAfterFrom: null,
      gapAfterTo: null,
      gapAfterIsRotation: false,
      gapAfterCrossSource: false,
      gapAfterRotationLabel: null,
      gapAfterCrossLabel: null,
    }))
  const seenBefore = (uptoIndex: number, key: string): boolean => {
    // Esquemas distintos consecutivos vistos ANTES de la fila uptoIndex
    // (sin incluirla): A→B→A es rotación porque A ya apareció.
    const distinct: string[] = []
    for (let k = 0; k < uptoIndex; k++) {
      const schema = views[k]?.schemaId
      if (schema !== null && schema !== undefined && distinct[distinct.length - 1] !== schema) {
        distinct.push(schema)
      }
    }
    return distinct.includes(key)
  }
  let coverage = Number.NEGATIVE_INFINITY // máximo fin visto (waterfill)
  for (let i = 0; i < views.length; i++) {
    const taskEnd = Number.isFinite(coverage) ? Math.max(coverage, views[i].endMs) : views[i].endMs
    let inter = 0
    let lunchExcluded = 0
    let pauseCuts: PauseCutReason[] = []
    if (i < views.length - 1) {
      const nextStart = views[i + 1].startMs
      if (nextStart > taskEnd) {
        const { pieces } = splitGapByWindows(taskEnd, nextStart)
        const counted = pieces.filter((p) => p.seconds >= BACHE_MIN_SECONDS)
        // Cobertura externa POR PIEZA (misma unidad que el `counted` canónico):
        // las cubiertas se descartan enteras y solo las sobrevivientes suman.
        const coveredSlot = gapAfterCovered[i]
        const surviving: typeof counted = []
        for (const piece of counted) {
          const names = externalCoverNames(piece.startMs, piece.endMs, externalWork)
          if (names.length > 0) {
            if (coveredSlot) {
              for (const name of names) if (!coveredSlot.includes(name)) coveredSlot.push(name)
            }
            continue
          }
          surviving.push(piece)
        }
        inter = surviving.reduce((s, p) => s + p.seconds, 0)
        // Piezas contadas para el consumo flexible (antes del merge).
        const slot = gapAfterPieces[i]
        if (slot) {
          for (const piece of surviving) {
            slot.push({
              fromHM: formatArgTime(new Date(piece.startMs).toISOString()),
              toHM: formatArgTime(new Date(piece.endMs).toISOString()),
              seconds: piece.seconds,
            })
          }
        }
        // Ventana HH:MM para el match con justificados (mismo formato que el
        // diálogo: toArgTime/formatArgTime ART). Solo cuando hay gap neto.
        if (inter >= BACHE_MIN_SECONDS) {
          gapAfterFromHM[i] = formatArgTime(new Date(taskEnd).toISOString())
          gapAfterToHM[i] = formatArgTime(new Date(nextStart).toISOString())
        }
        // Pausa neta: el almuerzo ya está split fuera del gapAfter; se
        // expone aparte para el "pausa neta, {motivo} excluido".
        lunchExcluded = getLunchOverlapSeconds(taskEnd, nextStart)
        gapAfterBreak[i] = getBreaksOverlapSeconds(taskEnd, nextStart)
        pauseCuts = getPauseCutReasons(taskEnd, nextStart)
        // Cambio de iniciativa A→B en el hueco (solo informativo).
        const fromKey = views[i].schemaId
        const toKey = views[i + 1].schemaId
        if (fromKey !== null && toKey !== null && fromKey !== toKey) {
          const fromSource = gapSourceOfKey(fromKey)
          const toSource = gapSourceOfKey(toKey)
          const transition: GapTransition = {
            fromKey,
            toKey,
            fromInitiative: views[i].initiativeName ?? fromKey,
            toInitiative: views[i + 1].initiativeName ?? toKey,
            fromSource,
            toSource,
            isRotation: seenBefore(i, toKey),
            crossSource: fromSource !== null && toSource !== null && fromSource !== toSource,
          }
          const slot = gapAfterTransitions[i]
          if (slot) {
            slot.gapAfterFrom = transition.fromInitiative
            slot.gapAfterTo = transition.toInitiative
            slot.gapAfterIsRotation = transition.isRotation
            slot.gapAfterCrossSource = transition.crossSource
            slot.gapAfterRotationLabel = gapRotationLabel({ coveredBySwitch: true, transition })
            slot.gapAfterCrossLabel = gapCrossSourceLabel({ coveringSource: transition.crossSource ? "cross" : null, transition })
          }
        }
      }
    }
    gapAfters[i] = inter
    gapAfterLunch[i] = lunchExcluded
    gapAfterCuts[i] = pauseCuts
    coverage = taskEnd
  }
  // Breaks fijos: sin permitido extra (el splitter ya excluye lunch+breaks).
  const selfAuto = new Array<number>(views.length).fill(0)
  const gapAuto = new Array<number>(views.length).fill(0)
  const withGaps: Array<TaskView & { startMs: number; endMs: number; netSeconds: number; schemaId: string | null; initiativeName: string | null }> = views.map((view, i) => ({
    ...view,
    gapAfterSeconds: gapAfters[i] ?? 0,
    gapAfterFromHM: gapAfterFromHM[i] ?? null,
    gapAfterToHM: gapAfterToHM[i] ?? null,
    gapAfterLunchExcludedSeconds: gapAfterLunch[i] ?? 0,
    gapAfterBreakExcludedSeconds: gapAfterBreak[i] ?? 0,
    gapAfterPauseCuts: gapAfterCuts[i] ?? [],
    autoBreakSeconds: selfAuto[i] ?? 0,
    gapAfterAutoBreakSeconds: gapAuto[i] ?? 0,
    gapAfterCoveredByInitiative: gapAfterCovered[i] ?? [],
    ...(gapAfterTransitions[i] ?? {
      gapAfterFrom: null,
      gapAfterTo: null,
      gapAfterIsRotation: false,
      gapAfterCrossSource: false,
      gapAfterRotationLabel: null,
      gapAfterCrossLabel: null,
    }),
  }))
  // Solo net >=10 min (cada fila ES bache), SALVO la fila ancla opt-in de un
  // bache posterior ≥10 min (S2): el hueco se calcula sobre TODAS (preservado,
  // no recomputado sobre el subset) pero vivía colgado de su fila anterior —
  // si esa tarea era corta (<10 min netos) la fila se filtraba y el bache
  // quedaba sin detalle aunque la timeline lo pintara rojo. El ancla sobrevive
  // como registro NO-bache (sin badge ni botón propio); su espera posterior
  // sigue intacta. La regla ≥10 min no cambia: solo filas y esperas ≥10 min
  // cuentan. Default false = contrato histórico (tests de "oculta <10 min").
  const includeAnchors = opts?.includeAnchors === true
  return withGaps
    .filter((view) => view.netSeconds >= BACHE_MIN_SECONDS || (includeAnchors && view.gapAfterSeconds >= BACHE_MIN_SECONDS))
    .sort((a, b) => b.durationSeconds - a.durationSeconds)
    .map((view) => {
      const { startMs: _omit, endMs: _omit2, netSeconds: _omit3, schemaId: _omit4, initiativeName: _omit5, ...rest } = view
      void _omit
      void _omit2
      void _omit3
      void _omit4
      void _omit5
      return rest
    })
}
