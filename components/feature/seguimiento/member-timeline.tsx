"use client"

/**
 * Timeline del día por miembro (visual de /seguimiento): barra trabajo
 * (verde — trabajo real sub-threshold no-idle no-self MÁS micros bajo
 * tolerancia, que no aportan nada y no se distinguen) vs exceso (amarillo,
 * gaps entre tolerancia y 10 min que aportan) vs baches (naranja, TODO lo
 * ≥10 min — inter, intra y tareas-bache self — sin distinción por largo) con
 * tooltip flotante y cards cronológicas por bache. El almuerzo
 * (ventana 12:55–14:05 ART) se pinta en GRIS (muted) con tooltip/título
 * "Almuerzo (no cuenta como bache)" — no es bache, no suma a los totales.
 * Los huecos cubiertos por un cambio de iniciativa (coveredBySwitch de la
 * unificada, o coveredByInitiative = trabajo en OTRA iniciativa) se pintan en
 * GRIS neutro con badge/tooltip "Cambio de iniciativa" (+ nombres A→B cuando el
 * builder los trae). NUNCA naranja: la persona no estaba inactiva.
 *
 * Decisión tarea-y-espera 2026-09-14 + rework 2026-09-24 (pedido usuario
 * "lo micro sacalo, dejalo en verde"): una tarea con net >=10 min NO es verde
 * (es bache naranja, vía gaps kind=self del builder); el verde queda para
 * trabajo real <10 min net MÁS los micros bajo tolerancia (no aportan, no se
 * distinguen del trabajo — sin entrada propia en la leyenda). El merge <2 min es
 * SOLO visual entre trabajos reales (los baches nunca se mergean).
 *
 * Adapta el patrón de `task-sheet-detail.tsx` (header fecha + chip % activo +
 * "Xh Ym libres · N pausas", barra h-6 con segmentos absolutos, tooltip
 * clamped, eje inicio→fin, hover sincronizado barra ↔ cards) a los datos de
 * `buildDayTimeline` — cobertura dinámica, sin jornada hardcodeada. El merge
 * de trabajos < 2 min es SOLO visual (no toca datos).
 *
 * `compact` (vista principal "Día en línea"): solo barra + eje + chips de
 * estado, sin la fecha ni las cards por bache — las cards viven en el
 * drill-down (member-dialog).
 */
import { useMemo, useState } from "react"
import { ClockIcon, TrendingUpIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import type { DayTimeline, DayTimelineGap, DayTimelineSeverity, InitiativeSwitch } from "@/lib/domain/seguimiento"
import { gapCrossSourceLabel, gapRotationLabel, getDayTimelineSeverity, msToArtDaySeconds } from "@/lib/domain/seguimiento"
import { SUPABASE_MAX_GAP_TOLERANCE_SECONDS, activePctOfPending, classifyPieceSeconds, excessPeriodOfSecondsOfDay, libresBreakdownParts, pauseCutHeaderLabel, pauseCutPieceLabel, formatBacheMinutes, summarizePauseSplit, type SheetPauseTotals } from "@/lib/domain/baches"
import type { SheetDayReconcile } from "@/lib/domain/bache-summary"
import { formatArgTime, formatDuration, truncateLabel } from "./format"

/** Mismo umbral que task-sheet-detail: trabajos a < 2 min se dibujan juntos. */
const TIMELINE_MERGE_THRESHOLD_SEC = 2 * 60

const GAP_META: Record<DayTimelineSeverity, { label: string; bg: string; text: string; bar: string }> = {
  micro: {
    label: "Pausa corta",
    bg: "bg-green-500/10",
    text: "text-green-700 dark:text-green-300",
    bar: "bg-green-500/60 dark:bg-green-400/60",
  },
  descanso: {
    label: "Exceso",
    bg: "bg-amber-500/10",
    text: "text-amber-700 dark:text-amber-300",
    bar: "bg-amber-500/70 dark:bg-amber-400/70",
  },
  "descanso-largo": {
    label: "Bache",
    bg: "bg-orange-500/10",
    text: "text-orange-700 dark:text-orange-300",
    bar: "bg-orange-500/70 dark:bg-orange-400/70",
  },
}

/**
 * Hueco cubierto por cambio de iniciativa (tracker inteligente): GRIS neutro,
 * distinto del bache real (naranja), del exceso (amarillo), del micro/trabajo
 * (verde) y del almuerzo
 * (muted-foreground/25, ver LUNCH_BAR). Solo estilo + tooltip/badge: los
 * totales los decide el builder (la unificada los excluye de gapSeconds).
 */
const SWITCH_GAP_META = {
  label: "Cambio de iniciativa",
  bg: "bg-gray-500/10",
  text: "text-gray-700 dark:text-gray-300",
  bar: "bg-gray-500/70 dark:bg-gray-400/70",
} as const

/**
 * Bache justificado (2026-09-15, pinta azul): mismos tokens que
 * `task-sheet-detail` (`JUSTIFIED_BAR_COLOR` + card con borde). Pisa el color
 * de severidad/covered (amarillo/naranja/gris → azul) pero conserva severidad y
 * minutos en totales (el header hace split pendiente/justificado).
 */
const JUSTIFIED_GAP_META = {
  label: "Justificado",
  bg: "bg-blue-500/10",
  text: "text-blue-600 dark:text-blue-400",
  bar: "bg-blue-500/60 dark:bg-blue-400/60",
  border: "border border-blue-500/20",
} as const

/**
 * Pintado puro de un gap (testeable sin React): justificado → azul;
 * cubierto por cambio de iniciativa (switch de la unificada o trabajo en OTRA
 * iniciativa) → gris; si no, categoría del modelo nuevo (2026-09-24, vía
 * `classifyPieceSeconds` cuando viajan `seconds` + `toleranceSeconds`):
 * micro/ignorado (≤ tolerancia, no aporta) → VERDE como trabajo (sin
 * categoría visual propia); exceso (> tolerancia, < 10 min) → AMARILLO;
 * bache (≥ 10 min) → NARANJA (todos, sin distinción por largo). Sin
 * `seconds`/`toleranceSeconds` (callers legacy/tests) cae a la severidad
 * precomputada con los mismos colores (micro verde, descanso amarillo,
 * descanso-largo naranja). Misma decisión en barra y cards, en compact y
 * full. El orden de precedencia no cambia: el justificado sigue pisando todo.
 */
export function timelineGapPaint(gap: {
  severity: DayTimelineSeverity
  coveredBySwitch?: boolean | null
  justified?: boolean | null
  coveredByInitiative?: readonly string[] | null
  /** Segundos del gap (con `toleranceSeconds` activa la vía tolerancia-aware). */
  seconds?: number | null
  /** Máximo tolerable de la vista (el mismo `toleranceSeconds` del timeline). */
  toleranceSeconds?: number | null
  /** Remanente intra ya neto: el piso no se re-aplica (piso 0). */
  alreadyNetted?: boolean | null
}): { label: string; bg: string; text: string; bar: string; border: string } {
  if (gap.justified === true) {
    return {
      label: JUSTIFIED_GAP_META.label,
      bg: JUSTIFIED_GAP_META.bg,
      text: JUSTIFIED_GAP_META.text,
      bar: JUSTIFIED_GAP_META.bar,
      border: JUSTIFIED_GAP_META.border,
    }
  }
  if (gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0) {
    return {
      label: SWITCH_GAP_META.label,
      bg: SWITCH_GAP_META.bg,
      text: SWITCH_GAP_META.text,
      bar: SWITCH_GAP_META.bar,
      border: "",
    }
  }
  if (
    typeof gap.seconds === "number" &&
    Number.isFinite(gap.seconds) &&
    typeof gap.toleranceSeconds === "number" &&
    Number.isFinite(gap.toleranceSeconds)
  ) {
    const floor = gap.alreadyNetted === true ? 0 : gap.toleranceSeconds
    const kind = classifyPieceSeconds(gap.seconds, floor)
    const meta = kind === "ignored" ? GAP_META.micro : kind === "excess" ? GAP_META.descanso : GAP_META["descanso-largo"]
    return { label: meta.label, bg: meta.bg, text: meta.text, bar: meta.bar, border: "" }
  }
  const meta = GAP_META[gap.severity]
  return { label: meta.label, bg: meta.bg, text: meta.text, bar: meta.bar, border: "" }
}

/**
 * Split pendiente/justificado/cubierto de una timeline (breaks fijos vía
 * splitter; sin neteo extra).
 */
export function timelineGapSplit(timeline: DayTimeline): {
  gapSeconds: number
  pendingSeconds: number
  justifiedSeconds: number
  justifiedCount: number
  coveredSeconds: number
  coveredCount: number
} {
  let justifiedSeconds = 0
  let justifiedCount = 0
  let coveredSeconds = 0
  let coveredCount = 0
  let netGapSeconds = 0
  for (const gap of timeline.gaps) {
    if (gap.justified === true) {
      justifiedSeconds += gap.seconds
      justifiedCount += 1
    }
    if ((gap.coveredByInitiative?.length ?? 0) > 0) {
      coveredSeconds += gap.seconds
      coveredCount += 1
      continue
    }
    // Los cubiertos por otra iniciativa NO son tiempo libre.
    netGapSeconds += Math.max(0, gap.seconds)
  }
  return {
    gapSeconds: netGapSeconds,
    pendingSeconds: Math.max(0, netGapSeconds - justifiedSeconds),
    justifiedSeconds,
    justifiedCount,
    coveredSeconds,
    coveredCount,
  }
}

/**
 * Reconciliación canónica de las "libres" del header (modelo de pausas
 * 2026-09-24, punto 5): a partir de la MISMA timeline que pinta el header,
 * devuelve el conteo, el split de justificados y los tres términos PENDIENTES
 * cuya suma ES el número del header cuando hay justificados:
 *
 *   header.pendientes === bachesPendientes + excesoPendiente + fueraDePeríodo
 *
 * Fuente ÚNICA para el header (`MemberTimeline`) y para el footer de cierre
 * del modal (`ExcessJustifyList.reconcile` vía `MemberDayDialog`/`seguimiento`):
 * así el total del modal no puede divergir del header por construcción.
 * `justifiedExcessSeconds` (anclaje 083, prop sin queries nuevas) se capea al
 * término exceso neto; el fuera de período no es justificable y queda íntegro.
 */
export type TimelinePauseReconcile = {
  counted: SheetPauseTotals
  /** Ventanas ≥10 min justificadas (split del pintado azul). */
  justifiedBacheSeconds: number
  /** Exceso justificado por período, capeado al término exceso neto. */
  justifiedExcessSeconds: number
  /** Baches ≥10 min PENDIENTES (total − justificados), ≥ 0. */
  pendingBacheSeconds: number
  /** Exceso neto PENDIENTE (Σ pieza − tol. − justificado), ≥ 0. */
  pendingExcessSeconds: number
  /** Fuera de período (neto, no justificable) — íntegro. */
  offPeriodSeconds: number
  /** Total PENDIENTE del header: baches + exceso + fuera. */
  pendingCountedSeconds: number
  /** Total justificado (baches ventana + exceso período). */
  justifiedTotalSeconds: number
  hasJustified: boolean
}

export function timelinePauseReconcile(
  timeline: DayTimeline,
  toleranceSeconds: number,
  justifiedExcessSeconds = 0,
): TimelinePauseReconcile {
  // Canonical split (fix 2026-09-25): the header used to over-discount the
  // bache term with the justified seconds of gaps the classifier had excluded
  // (a sub-10-min piece of a justified parent window). `summarizePauseSplit`
  // walks the gaps ONCE with the SAME classifier and only attributes justified
  // seconds to gaps counted as baches — see `lib/domain/baches.ts`.
  const split = summarizePauseSplit(
    timeline.gaps.map((gap) => {
      const startMs = new Date(gap.fromIso).getTime()
      return {
        seconds: gap.seconds,
        covered: gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0,
        // Explicit null = empieza fuera de ambos períodos (cuenta como libre,
        // no alimenta bucket — sección "fuera de período" del modal);
        // undefined (inicio ilegible) conserva el comportamiento histórico.
        period: Number.isFinite(startMs) ? excessPeriodOfSecondsOfDay(msToArtDaySeconds(startMs)) : undefined,
        ...(gap.parentNetSeconds !== undefined ? { parentNetSeconds: gap.parentNetSeconds } : null),
        // Identidad del hueco padre: los tramos del mismo gap partido la
        // comparten, así el motor los cuenta como UN bache.
        parentKey:
          gap.gapGroupFromMs !== undefined && gap.gapGroupToMs !== undefined
            ? `${gap.gapGroupFromMs}|${gap.gapGroupToMs}`
            : null,
        justified: gap.justified === true,
        // Minutes-aware (spec partial-justify): el booleano solo dice que hay
        // justificación; sin los minutos el header contaba la ventana ENTERA
        // como justificada (25′ de 43′ aparecía como 43′).
        ...(typeof gap.justifiedMinutes === "number" ? { justifiedMinutes: gap.justifiedMinutes } : null),
        // Remanente intra (`net − M`, sheets): el piso de tolerancia no se
        // vuelve a aplicar (mismo flag que el header de planilla).
        ...(gap.alreadyNetted === true ? { alreadyNetted: true } : null),
      }
    }),
    toleranceSeconds,
    justifiedExcessSeconds,
  )
  return {
    counted: split.counted,
    justifiedBacheSeconds: split.justifiedBacheSeconds,
    justifiedExcessSeconds: split.justifiedExcessSeconds,
    pendingBacheSeconds: split.pendingBacheSeconds,
    pendingExcessSeconds: split.pendingExcessSeconds,
    offPeriodSeconds: split.offPeriodSeconds,
    pendingCountedSeconds: split.pendingCountedSeconds,
    justifiedTotalSeconds: split.justifiedTotalSeconds,
    hasJustified: split.hasJustified,
  }
}

/**
 * Tooltip de un gap. Cambio de iniciativa por trabajo en OTRA iniciativa
 * (2026-09-16): la persona trabajó en X, así que el tramo no es inactividad.
 * Justificado agrega "por X · fecha" (sigue pisando el color).
 */
export function timelineGapTooltip(
  gap: { fromIso: string; toIso: string; seconds: number; kind?: "self" | "gap" | null; justified?: boolean | null; justifiedBy?: string | null; justifiedDate?: string | null; coveredBySwitch?: boolean | null; coveredByInitiative?: readonly string[] | null },
  rotation: string | null,
  cross: string | null,
  names: string,
): string {
  const coveredBy = gap.coveredByInitiative ?? []
  const base = coveredBy.length > 0
    ? `${formatArgTime(gap.fromIso)} → ${formatArgTime(gap.toIso)} · ${formatBacheMinutes(gap.seconds)} · Cambio de iniciativa: trabajó en ${coveredBy.join(", ")} (no es inactividad)`
    : gap.coveredBySwitch
      ? `${rotation ?? `Cambio de iniciativa${names}`}${cross ? ` · ${cross}` : ""} · ${formatArgTime(gap.fromIso)} → ${formatArgTime(gap.toIso)} · ${formatBacheMinutes(gap.seconds)}`
      : `${formatArgTime(gap.fromIso)} → ${formatArgTime(gap.toIso)} · ${formatBacheMinutes(gap.seconds)} · ${gap.kind === "self" ? "En tarea" : "Entre tareas"}`
  if (gap.justified !== true) return base
  const who = gap.justifiedBy ? ` por ${gap.justifiedBy}` : ""
  const when = gap.justifiedDate ? ` · ${gap.justifiedDate}` : ""
  return `${base} · Justificado${who}${when}`
}

function activeTone(pct: number): string {
  if (pct >= 80) return "bg-green-500/10 text-green-700 dark:text-green-300"
  if (pct >= 50) return "bg-amber-500/10 text-amber-700 dark:text-amber-300"
  return "bg-red-500/10 text-red-700 dark:text-red-300"
}

/**
 * Coalesce los tramos cubiertos por la MISMA iniciativa en una sola fila de
 * display (2026-11-04, caso Franco Gegon): la cobertura prorrateada parte un
 * bloque de "trabajó en otra iniciativa" en decenas de tramos contiguos y el
 * modal listaba una card por tramo (9 filas de 1-7 min en vez de una de 36).
 *
 * SOLO display: no toca `timeline.gaps` ni ningún total — el header, el
 * reconcile y el modal siguen leyendo la lista original. Se fusionan tramos
 * contiguos (o separados por menos de `mergeGapSeconds`, que son los
 * sub-minuto ocultos) con el MISMO conjunto de iniciativas.
 */
export function coalesceCoveredGaps(
  gaps: ReadonlyArray<DayTimelineGap>,
  mergeGapSeconds = 60,
): DayTimelineGap[] {
  const out: DayTimelineGap[] = []
  const namesOf = (gap: DayTimelineGap): string =>
    gap.coveredBySwitch === true
      ? `switch:${gap.fromInitiative ?? gap.coverFromName ?? ""}>${gap.toInitiative ?? gap.coverToName ?? ""}`
      : [...(gap.coveredByInitiative ?? [])].sort().join(" / ")
  for (const gap of gaps) {
    const names = namesOf(gap)
    const prev = out[out.length - 1]
    if (prev && names.length > 0 && namesOf(prev) === names) {
      const prevEndMs = new Date(prev.toIso).getTime()
      const startMs = new Date(gap.fromIso).getTime()
      if (Number.isFinite(prevEndMs) && Number.isFinite(startMs) && startMs - prevEndMs <= mergeGapSeconds * 1000) {
        out[out.length - 1] = {
          ...prev,
          toIso: gap.toIso,
          seconds: prev.seconds + gap.seconds,
          minutes: prev.minutes + gap.minutes,
          severity: prev.severity,
        }
        continue
      }
    }
    out.push(gap)
  }
  return out
}

/** "2026-08-12" → "12 de ago" (fecha local, sin parsing UTC). */
function shortDayLabel(artDate: string): string {
  const [y, m, d] = artDate.split("-").map(Number)
  if (!y || !m || !d) return artDate
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short" })
}

type BarSegment = {
  left: number
  width: number
  center: number
  tooltip: string
  kind: "work" | "gap" | "lunch" | "break" | "meeting" | "productivity" | "auto"
  /** Clave de hover sync barra ↔ cards (gaps). El almuerzo/break no tienen cards. */
  gapKey: string | null
  severity: DayTimelineSeverity | null
  /** Segundos del gap (para el pintado tolerancia-aware; null en work/lunch/break). */
  seconds: number | null
  /** true = hueco explicado por cambio de iniciativa (se pinta gris). */
  covered: boolean
  /** true = bache justificado (pinta azul, pisa severidad/covered). */
  justified: boolean
}

/** El almuerzo se dibuja en GRIS (muted): rellena el hueco sin parecer bache. */
const LUNCH_BAR = "bg-muted-foreground/25"
/** Los breaks oficiales usan el MISMO gris que el almuerzo (spec del usuario). */
const BREAK_BAR = LUNCH_BAR
/** Las reuniones de Calendar usan el MISMO gris que el break (spec del usuario). */
const MEETING_BAR = BREAK_BAR
/** Horas de productividad: color propio (primario) para distinguirlas de una reunión. */
const PRODUCTIVITY_BAR = "bg-violet-500/70 dark:bg-violet-400/70"

/**
 * Números canónicos del header cuando la superficie los tiene (planilla): el
 * server los calcula con el net canónico (`summarizeBacheTotals`) y el cliente
 * solo los pinta — mismo fold que las filas listadas, las stats, el overview y
 * el footer del modal (Opción A 2026-10-09). Ausente = plataforma.
 */
export type CanonicalPauseHeader = SheetDayReconcile & {
  pauseCount: number
  excessCount: number
  bacheCount: number
}

export function MemberTimeline({
  timeline,
  artDate,
  compact = false,
  toleranceSeconds = SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  justifiedExcessSeconds = 0,
  canonicalPause,
}: {
  timeline: DayTimeline
  artDate: string
  /** Compacto (vista principal): sin fecha ni cards de baches. */
  compact?: boolean
  /**
   * Máximo tolerable (segundos) para el conteo de pausas del modelo nuevo
   * (rework-baches 2026-09-24): la tolerancia es la de la iniciativa vista
   * (constante de plataforma por default; la planilla pasa su
   * `max_gap_tolerance_seconds`). Solo cuentan los gaps que aportan exceso
   * (> tolerancia, < 10 min, en NETO `pieza − tolerancia`) + baches
   * (>= 10 min); los micros bajo tolerancia se pintan en VERDE como trabajo
   * (sin categoría visual propia: misma barra verde, sin entrada en la
   * leyenda) y no cuentan. La tolerancia también gobierna el PINTADO (vía
   * `timelineGapPaint` tolerancia-aware). NUNCA suma a "libres" (regla exacta
   * 2026-09-24).
   */
  toleranceSeconds?: number
  /**
   * Exceso justificado del día en segundos (regla exacta 2026-09-24, punto 5:
   * libres es NETO de justificados). La timeline solo marca justificados de
   * VENTANA (baches ≥ 10 min); el exceso se justifica por PERÍODO (anclaje
   * 083) y llega por acá desde `stats.justifiedExcessSeconds` (0 queries
   * nuevas: el reporte ya lo trae). El header resta ambos.
   */
  justifiedExcessSeconds?: number
  /**
   * Números CANÓNICOS del server (planilla): con esto el header los renderiza
   * tal cual (los MISMOS que las filas/stats/overview/modal) y la timeline
   * queda solo como visual. Ausente = header timeline (plataforma).
   */
  canonicalPause?: CanonicalPauseHeader
}) {
  const [tip, setTip] = useState<{ text: string; leftPct: number } | null>(null)
  const [highlightedGap, setHighlightedGap] = useState<string | null>(null)

  const segments = useMemo<BarSegment[]>(() => {
    if (!timeline.coverage) return []
    const start = new Date(timeline.coverage.startIso).getTime()
    const end = new Date(timeline.coverage.endIso).getTime()
    const span = end - start
    if (!Number.isFinite(span) || span <= 0) return []
    const place = (fromMs: number, toMs: number): { left: number; width: number; center: number } => {
      const left = Math.max(0, Math.min(100, ((fromMs - start) / span) * 100))
      const width = Math.max(0, Math.min(100 - left, ((toMs - fromMs) / span) * 100))
      return { left, width, center: left + width / 2 }
    }

    const points = timeline.intervals
      .filter((interval) => interval.isBache !== true && interval.isIdle !== true)
      .map((interval) => ({
        startMs: new Date(interval.startIso).getTime(),
        endMs: new Date(interval.endIso).getTime(),
        endIso: interval.endIso,
        startIso: interval.startIso,
      }))
      .filter((p) => Number.isFinite(p.startMs) && Number.isFinite(p.endMs))
      .sort((a, b) => a.startMs - b.startMs)

    // Bloques de trabajo REAL fusionados (< 2 min) para el dibujo: solo
    // sub-threshold no-bache (los baches self van como gaps amarillos/naranja,
    // nunca se mergean en verde).
    const merged: Array<{ startMs: number; endMs: number; count: number }> = []
    for (const point of points) {
      const last = merged[merged.length - 1]
      if (last && (point.startMs - last.endMs) / 1000 < TIMELINE_MERGE_THRESHOLD_SEC) {
        last.endMs = Math.max(last.endMs, point.endMs)
        last.count += 1
      } else {
        merged.push({ startMs: point.startMs, endMs: point.endMs, count: 1 })
      }
    }

    const result: BarSegment[] = []
    for (const block of merged) {
      const { left, width, center } = place(block.startMs, block.endMs)
      if (width <= 0.5) continue
      result.push({
        left,
        width,
        center,
        tooltip: `${formatArgTime(new Date(block.startMs).toISOString())} → ${formatArgTime(new Date(block.endMs).toISOString())} · ${block.count} tarea${block.count === 1 ? "" : "s"}`,
        kind: "work",
        gapKey: null,
        severity: null,
        seconds: null,
        covered: false,
        justified: false,
      })
    }
    for (const gap of timeline.gaps) {
      const gapKey = `${gap.fromIso}|${gap.toIso}`
      // Cortes UI anti-sesgo almuerzo (2026-09-14, lunch-only desde la regla
      // flexible 2026-09-16): el self-bache cruza el almuerzo con from/to =
      // bounds wall pero seconds = net. Pintar UNA barra wall continua sesga
      // ("consume" el almuerzo): se pinta UNA barra POR PIEZA neta (severidad
      // por pieza) + gris de almuerzo en el medio (esos segmentos ya viajan
      // en lunchWindows). Tooltip de cada corte: "neto, almuerzo excluido".
      // gapKey compartido = hover sync
      // con la card única (totales/cards intactos, solo el pintado se parte).
      const selfPieces =
        gap.kind === "self" && gap.pieces && gap.pieces.length > 1 ? gap.pieces : null
      if (selfPieces) {
        for (const piece of selfPieces) {
          const fromMs = new Date(piece.fromIso).getTime()
          const toMs = new Date(piece.toIso).getTime()
          if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue
          const { left, width, center } = place(fromMs, toMs)
          if (width <= 0.5) continue
          const justified = gap.justified === true
          result.push({
            left,
            width,
            center,
            tooltip: justified
              ? `${formatArgTime(piece.fromIso)} → ${formatArgTime(piece.toIso)} · ${formatBacheMinutes(piece.seconds)} · En tarea · ${pauseCutPieceLabel(piece.cuts ?? gap.cuts ?? [])} · Justificado${gap.justifiedBy ? ` por ${gap.justifiedBy}` : ""}${gap.justifiedDate ? ` · ${gap.justifiedDate}` : ""}`
              : `${formatArgTime(piece.fromIso)} → ${formatArgTime(piece.toIso)} · ${formatBacheMinutes(piece.seconds)} · En tarea · ${pauseCutPieceLabel(piece.cuts ?? gap.cuts ?? [])}`,
            kind: "gap",
            gapKey,
            severity: getDayTimelineSeverity(piece.seconds),
            // Pintado tolerancia-aware (verde/amarillo/naranja) vía el render;
            // acá viajan los segundos de la pieza.
            seconds: piece.seconds,
            // Cambio de iniciativa (unificada o trabajo en OTRA iniciativa):
            // el tramo se pinta neutro, nunca naranja.
            covered: gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0,
            justified,
          })
        }
        continue
      }
      const fromMs = new Date(gap.fromIso).getTime()
      const toMs = new Date(gap.toIso).getTime()
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue
      // Cubierto = cambio de iniciativa: tooltip "Rotación: X → Y" (+
      // "vuelve a X" si retorna en el día, + "Planilla → Supabase" si cruza
      // de fuente) con horarios; los nombres salen de la transición canónica
      // (from/to) con fallback a coverFrom/To legacy.
      const rotation = gapRotationLabel(gap)
      const cross = gapCrossSourceLabel(gap)
      const names =
        gap.fromInitiative || gap.toInitiative || gap.coverFromName || gap.coverToName
          ? ` · ${gap.fromInitiative ?? gap.coverFromName ?? "?"} → ${gap.toInitiative ?? gap.coverToName ?? "?"}`
          : ""
      const covered = gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0
      const justified = gap.justified === true
      {
        const { left, width, center } = place(fromMs, toMs)
        if (width <= 0.5) continue
        result.push({
          left,
          width,
          center,
          tooltip: timelineGapTooltip(gap, rotation, cross, names),
          kind: "gap",
          gapKey,
          severity: gap.severity,
          seconds: gap.seconds,
          covered,
          justified,
        })
        continue
      }
    }
    // El almuerzo (12:55–14:05 ART) se dibuja en GRIS: rellena el hueco de
    // la barra sin parecer bache (no cuenta en el cómputo). Sin cards — solo
    // el tramo visual con su tooltip.
    for (const lunch of timeline.lunchWindows) {
      const fromMs = new Date(lunch.fromIso).getTime()
      const toMs = new Date(lunch.toIso).getTime()
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue
      const { left, width, center } = place(fromMs, toMs)
      if (width <= 0.5) continue
      result.push({
        left,
        width,
        center,
        tooltip: `Almuerzo (no cuenta como bache) · ${formatDuration(lunch.seconds)}`,
        kind: "lunch",
        gapKey: null,
        severity: null,
        seconds: null,
        covered: false,
        justified: false,
      })
    }
    // Los breaks fijos (11:00–11:15 / 16:00–16:15) se dibujan con el MISMO
    // gris del almuerzo (spec del usuario).
    for (const brk of timeline.breakWindows) {
      const fromMs = new Date(brk.fromIso).getTime()
      const toMs = new Date(brk.toIso).getTime()
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue
      const { left, width, center } = place(fromMs, toMs)
      if (width <= 0.5) continue
      result.push({
        left,
        width,
        center,
        tooltip: `Break · ${formatDuration(brk.seconds)}`,
        kind: "break",
        gapKey: null,
        severity: null,
        seconds: null,
        covered: false,
        justified: false,
      })
    }
    // Reuniones de Calendar (paridad planilla/plataforma): mismo gris que el
    // break; el tooltip aclara que fue una reunión agendada (excluida del bache).
    for (const meet of timeline.meetingWindows ?? []) {
      const fromMs = new Date(meet.fromIso).getTime()
      const toMs = new Date(meet.toIso).getTime()
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue
      const { left, width, center } = place(fromMs, toMs)
      if (width <= 0.5) continue
      result.push({
        left,
        width,
        center,
        tooltip: `En reunión (Calendar) · ${formatDuration(meet.seconds)}`,
        kind: "meeting",
        gapKey: null,
        severity: null,
        seconds: null,
        covered: false,
        justified: false,
      })
    }
    // Horas de productividad (migración 124): mismo tratamiento que una reunión
    // (excluida del bache), pero con color propio para que se vea el modo.
    for (const prod of timeline.productivityWindows ?? []) {
      const fromMs = new Date(prod.fromIso).getTime()
      const toMs = new Date(prod.toIso).getTime()
      if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue
      const { left, width, center } = place(fromMs, toMs)
      if (width <= 0.5) continue
      result.push({
        left,
        width,
        center,
        tooltip: `Horas de productividad · ${formatArgTime(prod.fromIso)} → ${formatArgTime(prod.toIso)} · ${formatDuration(prod.seconds)}`,
        kind: "productivity",
        gapKey: null,
        severity: null,
        seconds: null,
        covered: false,
        justified: false,
      })
    }
    result.sort((a, b) => a.left - b.left)
    return result
  }, [timeline])

  // Marcas de cambio de iniciativa sobre la barra (ámbar, cuadradas —
  // rounded-md, no pills). Solo posición: la lógica de segmentos no cambia.
  const switchMarks = useMemo(() => {
    const list: InitiativeSwitch[] = timeline.switches ?? []
    if (!timeline.coverage || list.length === 0) return []
    const start = new Date(timeline.coverage.startIso).getTime()
    const end = new Date(timeline.coverage.endIso).getTime()
    const span = end - start
    if (!Number.isFinite(span) || span <= 0) return []
    const marks: Array<{ key: string; left: number; title: string }> = []
    for (const sw of list) {
      const at = new Date(sw.atIso).getTime()
      if (!Number.isFinite(at)) continue
      const from = sw.fromName ?? truncateLabel(sw.fromSchema, 14)
      const to = sw.toName ?? truncateLabel(sw.toSchema, 14)
      const returned = sw.returnedAtIso ? ` → volvió ${formatArgTime(sw.returnedAtIso)}` : ""
      const micro = sw.micro ? " · micro" : ""
      marks.push({
        key: `${sw.fromSchema}|${sw.toSchema}|${sw.atIso}`,
        left: Math.max(0, Math.min(100, ((at - start) / span) * 100)),
        title: `${from} → ${to} · ${formatArgTime(sw.atIso)}${returned}${micro}`,
      })
    }
    return marks
  }, [timeline])

  if (!timeline.coverage) {
    return <p className="py-2 text-sm text-muted-foreground">Sin entregas este día.</p>
  }

  // Pausas contadas con el modelo NUEVO (regla exacta 2026-09-24) — fuente
  // ÚNICA compartida con el footer de cierre del modal (`timelinePauseReconcile`,
  // ver arriba): solo los gaps que aportan exceso (> tolerancia de la vista,
  // < 10 min, en NETO `pieza − tolerancia`) + baches (>= 10 min, inter e intra).
  // Los cubiertos por otra iniciativa no son pausas y los micros bajo tolerancia
  // tampoco (se pintan en VERDE como trabajo —sin categoría visual propia—,
  // pero el NÚMERO y las "libres" reflejan solo lo que cuenta). La tolerancia
  // NUNCA suma a libres.
  const reconcile = timelinePauseReconcile(timeline, toleranceSeconds, justifiedExcessSeconds)
  const counted = reconcile.counted
  const split = timelineGapSplit(timeline)
  // Números del header: CANÓNICOS del server cuando vienen (planilla — mismo
  // fold que las filas/stats/overview/footer, Opción A 2026-10-09); si no, el
  // cálculo de la timeline (plataforma).
  const pendingCountedSeconds = canonicalPause
    ? canonicalPause.pendingBacheSeconds + canonicalPause.pendingExcessSeconds + canonicalPause.offPeriodSeconds
    : reconcile.pendingCountedSeconds
  const justifiedTotalSeconds = canonicalPause
    ? canonicalPause.justifiedBacheSeconds + canonicalPause.justifiedExcessSeconds
    : reconcile.justifiedTotalSeconds
  const pauseCount = canonicalPause ? canonicalPause.pauseCount : counted.count
  const excessCount = canonicalPause ? canonicalPause.excessCount : counted.excessCount
  const bacheCount = canonicalPause ? canonicalPause.bacheCount : counted.bacheCount
  const libresSeconds = canonicalPause ? pendingCountedSeconds + justifiedTotalSeconds : counted.seconds
  // % activo: trabajo / (trabajo + libres PENDIENTES). Mismo denominador que
  // cierra el header/footer (`pendingCountedSeconds`), así el % y las "libres"
  // hablan del mismo tiempo: justificados afuera (no penalizan) y micro-huecos
  // bajo tolerancia afuera (el modelo los ignora).
  // Ver `activePctOfPending` (el `totals.activePct` de los builders quedó legacy).
  const activePct = activePctOfPending(timeline.totals.workSeconds, pendingCountedSeconds)
  const hasJustified = canonicalPause ? justifiedTotalSeconds > 0 : reconcile.hasJustified
  // Desglose de "libres" en SEGUNDO NIVEL (2026-09-24, header legible): la
  // primera lectura es corta ("X libres · N pausas (…)"); el
  // desglose exacto (baches + exceso neto + fuera de período, NUNCA
  // tolerancia — ver `libresBreakdownParts`) vive en el tooltip del hover
  // (`title`), no en el texto visible.
  const libresParts = canonicalPause
    ? libresBreakdownParts({
        bacheSeconds: canonicalPause.pendingBacheSeconds + canonicalPause.justifiedBacheSeconds,
        excessNetSeconds: canonicalPause.pendingExcessSeconds + canonicalPause.justifiedExcessSeconds,
        offPeriodSeconds: canonicalPause.offPeriodSeconds,
      })
    : libresBreakdownParts(counted)
  const libresTitle =
    libresParts.length > 0
      ? `Desglose: ${libresParts.join(" + ")} (ver cortitos: el aporte es el tramo completo)`
      : "Sin pausas contadas"
  const pendingParts = canonicalPause
    ? libresBreakdownParts({
        bacheSeconds: canonicalPause.pendingBacheSeconds,
        excessNetSeconds: canonicalPause.pendingExcessSeconds,
        offPeriodSeconds: canonicalPause.offPeriodSeconds,
      })
    : libresBreakdownParts({
        bacheSeconds: reconcile.pendingBacheSeconds,
        excessNetSeconds: reconcile.pendingExcessSeconds,
        offPeriodSeconds: reconcile.offPeriodSeconds,
      })
  const pendingTitle =
    pendingParts.length > 0
      ? `Desglose pendiente: ${pendingParts.join(" + ")} (ver cortitos: el aporte es el tramo completo)`
      : "Sin pausas pendientes"
  // Filas del listado: los tramos sub-minuto (microcortes de cobertura) no se
  // listan; un justificado siempre se ve. Además los tramos cubiertos por la
  // MISMA iniciativa se muestran como UN bloque (una card de 36′ en vez de 9
  // de 1-7′): solo display, `timeline.gaps` queda intacto para los totales.
  const visibleGaps = coalesceCoveredGaps(
    timeline.gaps.filter((gap) => gap.seconds >= 60 || gap.justified === true),
  )

  return (
    <div>
      {/* Header: fecha + % activo + tiempo libre y pausas */}
      <div className={cn("flex flex-wrap items-baseline justify-between gap-2", compact && "justify-end")}>
        {!compact ? <p className="text-sm font-semibold text-foreground">{shortDayLabel(artDate)}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={cn(
              "inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums",
              activeTone(activePct),
            )}
          >
            <TrendingUpIcon className="size-3" aria-hidden />
            {activePct}% activo
          </span>
          <span
            className="text-xs tabular-nums text-muted-foreground"
            title={hasJustified ? pendingTitle : libresTitle}
          >
            {hasJustified
              ? `${formatBacheMinutes(pendingCountedSeconds)} pendientes · ${formatBacheMinutes(justifiedTotalSeconds)} justificados · ${pauseCount} pausa${pauseCount === 1 ? "" : "s"} (${excessCount} exceso${excessCount === 1 ? "" : "s"} · ${bacheCount} bache${bacheCount === 1 ? "" : "s"})`
              : `${formatBacheMinutes(libresSeconds)} libres · ${pauseCount} pausa${pauseCount === 1 ? "" : "s"} (${excessCount} exceso${excessCount === 1 ? "" : "s"} · ${bacheCount} bache${bacheCount === 1 ? "" : "s"})`}
            {split.coveredCount > 0 ? (
              <span className="text-muted-foreground">
                {" "}
                · {formatBacheMinutes(split.coveredSeconds)} en otra iniciativa
              </span>
            ) : null}
          </span>
        </div>
      </div>

      {/* Barra del día: trabajo + baches con tooltip flotante */}
      {segments.length > 0 ? (
        <>
          <div className="relative mt-2 h-6 w-full">
            {tip ? (
              <span
                className="pointer-events-none absolute -top-7 z-20 -translate-x-1/2 rounded-md bg-foreground px-2 py-1 text-[10px] font-medium whitespace-nowrap text-background shadow-md"
                style={{ left: `${Math.min(97, Math.max(3, tip.leftPct))}%` }}
                role="tooltip"
              >
                {tip.text}
              </span>
            ) : null}
            {segments
              .filter((s) => s.kind === "work")
              .map((s, i) => (
                <span
                  key={`work-${i}`}
                  className="absolute inset-y-0"
                  style={{ left: `${s.left}%`, width: `${s.width}%` }}
                  onMouseEnter={() => setTip({ text: s.tooltip, leftPct: s.center })}
                  onMouseLeave={() => setTip(null)}
                >
                  <span className="absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full bg-green-500/60 dark:bg-green-400/60" />
                </span>
              ))}
            {segments
              .filter((s) => s.kind === "gap")
              .map((s, i) => (
                <span
                  key={`gap-${i}`}
                  className="absolute inset-y-0"
                  style={{ left: `${s.left}%`, width: `${s.width}%` }}
                  onMouseEnter={() => {
                    if (s.gapKey) setHighlightedGap(s.gapKey)
                    setTip({ text: s.tooltip, leftPct: s.center })
                  }}
                  onMouseLeave={() => {
                    setHighlightedGap(null)
                    setTip(null)
                  }}
                >
                  <span
                    className={cn(
                      "absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full",
                      timelineGapPaint({
                        severity: s.severity ?? "micro",
                        seconds: s.seconds,
                        toleranceSeconds,
                        coveredBySwitch: s.covered,
                        justified: s.justified,
                      }).bar,
                    )}
                  />
                </span>
              ))}
            {segments
              .filter((s) => s.kind === "lunch")
              .map((s, i) => (
                <span
                  key={`lunch-${i}`}
                  className="absolute inset-y-0"
                  style={{ left: `${s.left}%`, width: `${s.width}%` }}
                  title={s.tooltip}
                  aria-label={s.tooltip}
                  role="img"
                  onMouseEnter={() => setTip({ text: s.tooltip, leftPct: s.center })}
                  onMouseLeave={() => setTip(null)}
                >
                  <span
                    className={cn(
                      "absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full",
                      LUNCH_BAR,
                    )}
                  />
                </span>
              ))}
            {segments
              .filter((s) => s.kind === "break")
              .map((s, i) => (
                <span
                  key={`break-${i}`}
                  className="absolute inset-y-0"
                  style={{ left: `${s.left}%`, width: `${s.width}%` }}
                  onMouseEnter={() => setTip({ text: s.tooltip, leftPct: s.center })}
                  onMouseLeave={() => setTip(null)}
                >
                  <span
                    className={cn(
                      "absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full",
                      BREAK_BAR,
                    )}
                  />
                </span>
              ))}
            {segments
              .filter((s) => s.kind === "meeting")
              .map((s, i) => (
                <span
                  key={`meeting-${i}`}
                  className="absolute inset-y-0"
                  style={{ left: `${s.left}%`, width: `${s.width}%` }}
                  title={s.tooltip}
                  aria-label={s.tooltip}
                  role="img"
                  onMouseEnter={() => setTip({ text: s.tooltip, leftPct: s.center })}
                  onMouseLeave={() => setTip(null)}
                >
                  <span
                    className={cn(
                      "absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full",
                      MEETING_BAR,
                    )}
                  />
                </span>
              ))}
            {segments
              .filter((s) => s.kind === "productivity")
              .map((s, i) => (
                <span
                  key={`productivity-${i}`}
                  className="absolute inset-y-0"
                  style={{ left: `${s.left}%`, width: `${s.width}%` }}
                  title={s.tooltip}
                  aria-label={s.tooltip}
                  role="img"
                  onMouseEnter={() => setTip({ text: s.tooltip, leftPct: s.center })}
                  onMouseLeave={() => setTip(null)}
                >
                  <span
                    className={cn(
                      "absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full",
                      PRODUCTIVITY_BAR,
                    )}
                  />
                </span>
              ))}
            {switchMarks.map((mark) => (
              <span
                key={mark.key}
                title={mark.title}
                aria-label={mark.title}
                className="absolute top-0 size-2 -translate-x-1/2 rounded-[3px] bg-amber-500 ring-1 ring-amber-700/30 dark:bg-amber-400 dark:ring-amber-300/30"
                style={{ left: `${mark.left}%` }}
              />
            ))}
          </div>
          <div className="mt-1 flex justify-between text-[10px] tabular-nums text-muted-foreground">
            <span>{formatArgTime(timeline.coverage.startIso)}</span>
            <span>{formatArgTime(timeline.coverage.endIso)}</span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[10px] text-muted-foreground">
            <span className="inline-flex items-center gap-1" title="Trabajo real + micros bajo tolerancia (no aportan, no se distinguen)">
              <span className="size-2 rounded-full bg-green-500/60" /> Trabajo
            </span>
            <span className="inline-flex items-center gap-1" title="Tramos por encima del máximo tolerable (M) y menores a 10 min — huecos entre filas o remanente dentro de una misma fila (net − M). Aportan al exceso del período el tramo completo (la tolerancia no se resta)">
              <span className="size-2 rounded-full bg-amber-500/70" /> Exceso
            </span>
            <span className="inline-flex items-center gap-1" title="Huecos de 10 min o más (inter, intra y en tarea)">
              <span className="size-2 rounded-full bg-orange-500/70" /> Bache
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-full bg-blue-500/60" /> Justificado
            </span>
            <span className="inline-flex items-center gap-1">
              <span className="size-2 rounded-full bg-gray-500/70 dark:bg-gray-400/70" /> Cambio de iniciativa
            </span>
            {timeline.meetingWindows && timeline.meetingWindows.length > 0 ? (
              <span
                className="inline-flex items-center gap-1"
                title="Reunión agendada en Google Calendar (no cuenta como bache)"
              >
                <span className="size-2 rounded-full bg-muted-foreground/25" /> Reunión (Calendar)
              </span>
            ) : null}
            {timeline.productivityWindows && timeline.productivityWindows.length > 0 ? (
              <span
                className="inline-flex items-center gap-1"
                title="Horas de productividad declaradas por la persona (no cuentan como bache)"
              >
                <span className="size-2 rounded-full bg-violet-500/70 dark:bg-violet-400/70" /> Horas de productividad
              </span>
            ) : null}
          </div>
        </>
      ) : (
        <div className="relative mt-2 h-3 w-full overflow-hidden rounded-full bg-green-500/40 dark:bg-green-400/40" />
      )}

      {/* Cards cronológicas por bache, sincronizadas con la barra (solo
          drill-down). El almuerzo y los breaks no tienen card: quedan como
          tramo gris. Los tramos de 0′ (microcortes de cobertura prorrateada) no
          se listan: eran decenas de filas ilegibles (Santiago Salinas
          2026-11-03). Un justificado siempre se lista. Los tramos cubiertos por
          la misma iniciativa se agrupan (`coalesceCoveredGaps`) y se pintan como
          una línea SUTIL, no como card (2026-11-04, caso Franco Gegon). */}
      {!compact && visibleGaps.length > 0 ? (
        <div className="mt-3 space-y-1.5">
          {visibleGaps.map((gap) => {
            const covered = gap.coveredBySwitch === true
            const justified = gap.justified === true
            const gapKey = `${gap.fromIso}|${gap.toIso}`
            const coveredBy = gap.coveredByInitiative ?? []
            // Trabajo en otra iniciativa: una línea gris, sin badges ni caja.
            if (coveredBy.length > 0) {
              return (
                <p
                  key={gapKey}
                  className="px-3 text-[11px] text-muted-foreground/70 tabular-nums"
                  title={`Cambio de iniciativa: la persona trabajó en ${coveredBy.join(", ")} en ese rango (no es inactividad)`}
                >
                  {formatArgTime(gap.fromIso)} → {formatArgTime(gap.toIso)} ·{" "}
                  {formatBacheMinutes(gap.seconds)} en {coveredBy.join(", ")}
                </p>
              )
            }
            const paint = timelineGapPaint({ ...gap, toleranceSeconds })
            const highlighted = highlightedGap === gapKey
            // Cortes UI: el self partido en barra mantiene UNA card (totales
            // intactos) con nota "corta en …" + subfilas por tramo neto. Solo
            // los tramos de ≥1′: los microcortes de 0′ (cobertura prorrateada)
            // hacían la lista ilegible (caso Santiago Salinas 2026-11-03).
            const allCuts = gap.kind === "self" && gap.pieces && gap.pieces.length > 1 ? gap.pieces : null
            const cuts = allCuts ? allCuts.filter((piece) => piece.seconds >= 60) : null
            const showCuts = cuts !== null && cuts.length > 1
            return (
              <div
                key={gapKey}
                onMouseEnter={() => setHighlightedGap(gapKey)}
                onMouseLeave={() => setHighlightedGap(null)}
                className={cn(
                  "flex flex-col gap-1 rounded-lg px-3 py-2 transition-all",
                  paint.bg,
                  paint.border,
                  highlighted && "ring-2 ring-foreground/40",
                )}
              >
              <div className="flex items-center gap-3">
                <ClockIcon className={cn("size-3.5 shrink-0", paint.text)} aria-hidden />
                <span className="text-sm font-medium tabular-nums text-foreground">
                  {formatArgTime(gap.fromIso)} → {formatArgTime(gap.toIso)}
                </span>
                <span className={cn("ml-auto text-sm font-semibold tabular-nums", paint.text)}>
                  {formatBacheMinutes(gap.seconds)}
                </span>
                <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", paint.bg, paint.text)}>
                  {paint.label}
                </span>
                {justified ? (
                  <span
                    title={
                      gap.justifiedBy || gap.justifiedDate
                        ? `Justificado${gap.justifiedBy ? ` por ${gap.justifiedBy}` : ""}${gap.justifiedDate ? ` · ${gap.justifiedDate}` : ""}`
                        : "Bache justificado"
                    }
                    className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400"
                  >
                    Justificado{gap.justifiedBy ? ` por ${gap.justifiedBy}` : ""}{gap.justifiedDate ? ` · ${gap.justifiedDate}` : ""}
                  </span>
                ) : null}
                {/* Cambio de iniciativa: no va "En tarea"/"Entre tareas" (el
                    tramo no es un bache, lo cubrió trabajo en otra iniciativa). */}
                {covered ? null : gap.kind === "self" ? (
                  <span
                    title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo/breaks)"
                    className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                  >
                    En tarea
                  </span>
                ) : gap.kind === "gap" ? (
                  <span
                    title="Entre tareas: espera hasta la próxima ≥10min"
                    className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                  >
                    Entre tareas
                  </span>
                ) : null}
                {covered && (gap.fromInitiative || gap.toInitiative || gap.coverFromName || gap.coverToName) ? (
                  <span className={cn("text-[10px] tabular-nums", paint.text)}>
                    {gap.fromInitiative ?? gap.coverFromName ?? "?"} → {gap.toInitiative ?? gap.coverToName ?? "?"}
                  </span>
                ) : null}
                {(gap.coveredByInitiative?.length ?? 0) > 0 ? (
                  <span
                    title={`Cambio de iniciativa: la persona trabajó en ${gap.coveredByInitiative!.join(", ")} en ese rango (no es inactividad)`}
                    className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", paint.bg, paint.text)}
                  >
                    Trabajó en {gap.coveredByInitiative!.join(", ")}
                  </span>
                ) : null}
                {covered && gap.isRotation === true ? (
                  <span
                    title={`Rotación: volvió a ${gap.toInitiative ?? gap.coverToName ?? "la iniciativa anterior"} en el día`}
                    className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", paint.bg, paint.text)}
                  >
                    vuelve a {gap.toInitiative ?? gap.coverToName ?? "?"}
                  </span>
                ) : null}
                {covered && (gap.crossSource === true || gap.coveringSource === "cross") ? (
                  <span
                    title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                    className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", paint.bg, paint.text)}
                  >
                    {gapCrossSourceLabel(gap) ?? "Planilla ↔ Supabase"}
                  </span>
                ) : null}
              </div>
              {showCuts && cuts ? (
                <div className="pl-6">
                  <p className={cn("text-[11px]", paint.text)}>
                    {pauseCutHeaderLabel(gap.cuts ?? cuts[0]?.cuts ?? [])} · {pauseCutPieceLabel(cuts[0]?.cuts ?? gap.cuts ?? [])}
                  </p>
                  <ul className="mt-0.5 space-y-0.5">
                    {cuts.map((piece) => (
                      <li
                        key={`${piece.fromIso}|${piece.toIso}`}
                        className="text-[11px] tabular-nums text-muted-foreground"
                      >
                        {formatArgTime(piece.fromIso)} → {formatArgTime(piece.toIso)} ·{" "}
                        {formatBacheMinutes(piece.seconds)} · {pauseCutPieceLabel(piece.cuts ?? gap.cuts ?? [])}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
