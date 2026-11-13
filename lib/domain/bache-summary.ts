/**
 * Capa pura compartida de resumen de baches/exceso (seguimiento-baches-consistency
 * 2026-09-24, R6/D1).
 *
 * POR QUÉ EXISTE ESTE MÓDULO (no se extiende `lib/domain/baches.ts`):
 * `baches.ts` es HOJA pura: NO importa nada y lo importan `domain/seguimiento.ts`
 * y `domain/delivery-daily.ts`. El neto canónico necesita `buildNetGaps`
 * (seguimiento) + `platformDayExcessGapRanges` (delivery-daily), así que meterlo
 * en `baches.ts` crearía el ciclo `baches → seguimiento → baches`. Acá vive el
 * motor con el grafo acíclico:
 *
 *   domain/baches.ts ─┬─→ domain/bache-summary.ts ─→ domain/seguimiento.ts
 *   domain/delivery-daily.ts ─┘
 *   services/{baches-overview,seguimiento}.ts ─→ bache-summary
 *
 * NADIE de los que este módulo importa lo importa a él, y es CLIENT-SAFE (sin
 * `node:fs` ni BD): lo pueden consumir dominio, servicios y UI.
 *
 * Contrato: `summarizeInitiativeDay` (extracción canónica de UNA iniciativa-día),
 * `splitByCoverage` (split ÚNICO de cobertura cross-iniciativa) y
 * `summarizeBacheTotals` (net canónico ÚNICO, extraído de
 * `baches-overview.ts`). El formato canónico (`bacheMinutes`/`formatBacheMinutes`)
 * se re-exporta desde `./baches` para que los consumidores tengan una sola
 * puerta de entrada.
 */

import {
  BACHE_MIN_SECONDS,
  accumulateCortitoBucketsForGaps,
  type ExcessBucket,
  type ExcessGapRange,
  type MeetingWindowMs,
  type PauseCutReason,
} from "@/lib/domain/baches"
import { toArgTime } from "@/lib/domain/date"
import { platformDayExcessGapRanges } from "@/lib/domain/delivery-daily"
import {
  buildNetGaps,
  msToArtDaySeconds,
  type GapTransition,
  type NetGapInput,
} from "@/lib/domain/seguimiento"

// ---------------------------------------------------------------------------
// Tipos canónicos
// ---------------------------------------------------------------------------

/**
 * Un bache canónico con la fecha de su día. Es la proyección mínima de un
 * `NetGap` contado (`buildNetGaps.counted`) que la capa compartida necesita
 * para cubrir, contar y totalizar:
 * - `date`: YYYY-MM-DD del día (necesaria para emitir switches y agrupar).
 * - `from`/`to`: "HH:MM" ART (misma unidad que Supabase).
 * - `pieces`/`cuts`/`transition`: metadata SOLO render (nunca toca totales).
 */
export type CanonicalBacheWindow = {
  date: string
  fromMs: number
  toMs: number
  /** "HH:MM" ART (misma precisión heredada que el bache del overview). */
  from: string
  to: string
  seconds: number
  kind: "self" | "gap"
  pieces?: Array<{ from: string; to: string; seconds: number; cuts: PauseCutReason[] }>
  cuts?: PauseCutReason[]
  transition?: GapTransition
}

/**
 * Un hueco cubierto por trabajo de la MISMA persona en otra iniciativa: NO es
 * bache (ni exceso), solo explica por qué no cuenta. `coveredBy` son nombres
 * display deduplicados, en orden de aparición.
 */
export type CanonicalSwitch = {
  date: string
  from: string
  to: string
  seconds: number
  coveredBy: string[]
}

/**
 * Net canónico (neto + conteos) de un grupo de baches/exceso ya extraídos.
 * Fuente ÚNICA: lo consumen `baches-overview` y `seguimiento` sin re-implementar
 * la matemática (R6).
 */
export type CanonicalTotals = {
  /** Raw: bache + exceso. */
  bacheSeconds: number
  /** Exceso acumulado de los períodos (post-tope). */
  excessSeconds: number
  /** Segundos en ventanas con justificación activa (minutes-aware). */
  justifiedSeconds: number
  /** Exceso justificado (clamp O2 por bucket). */
  justifiedExcessSeconds: number
  /** Neto pendiente = bache pendiente + exceso pendiente, clamp ≥ 0. */
  netSeconds: number
  /** Cantidad de ventanas de BACHE (el exceso no cambia el conteo). */
  bacheCount: number
  /** Ventanas TOTALMENTE justificadas (aporte minutes-aware cubre la ventana). */
  justifiedCount: number
  /** Ventanas justificadas PARCIALMENTE (siguen descontando, no son full). */
  partialCount: number
  /** Ventanas de bache pendientes (residuo ≥ piso `BACHE_MIN_SECONDS`). */
  netCount: number
}

/** Entrada mínima del net: cualquier ventana con segundos + marca justificada. */
type CountableWindow = {
  seconds: number
  justifiedSeconds?: number
  justified?: boolean
}

// ---------------------------------------------------------------------------
// Justificación (fuente ÚNICA del criterio full/parcial)
// ---------------------------------------------------------------------------

/**
 * Ventana TOTALMENTE justificada (spec baches-partial-justify 2026-09-21): el
 * aporte minutes-aware cubre la ventana entera. El parcial
 * (`justified && !full`) sigue listado, descuenta segundos igual y cuenta en
 * `partialCount` — nunca en `justifiedCount`. Legacy sin `justifiedSeconds`
 * conserva el fallback boolean (cubre = full).
 */
export function isBacheFullyJustified(
  bache: Pick<CountableWindow, "seconds" | "justified" | "justifiedSeconds">,
): boolean {
  if (!bache.justified) return false
  const covered = Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0))
  return covered >= bache.seconds
}

/** Aporte justificado de la ventana, en segundos: min(seconds, marcado). */
function justifiedContribution(bache: CountableWindow): number {
  return Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0))
}

// ---------------------------------------------------------------------------
// Motor canónico
// ---------------------------------------------------------------------------

/**
 * Extrae el día canónico de UNA iniciativa (persona + día + schema):
 * - `baches`: `buildNetGaps` con piso 10 min (`BACHE_MIN_SECONDS`), raw
 *   preservado para el exceso.
 * - `excessGaps`: los mismos intervalos/busy vía `platformDayExcessGapRanges`
 *   (canónico compartido del exceso de plataforma).
 * - `excessByPeriod`: los huecos anteriores acumulados por período con el piso
 *   M (`G <= M` transición; `M < G < 600` cortito = `G` completo), el gate por
 *   hueco (R4.3) y el tope de 1 h. **Sin cobertura cross-iniciativa**: solo el
 *   caller que conoce la cobertura puede aplicar ese filtro (usa
 *   `accumulateCortitoBucketsByMemberDate` con `isCovered`).
 *
 * `maxToleranceSeconds` es el máximo tolerable por tarea (migración 081); en
 * plataforma se pasa `SUPABASE_MAX_GAP_TOLERANCE_SECONDS` (R9.1).
 */
export function summarizeInitiativeDay(input: {
  date: string
  intervals: readonly NetGapInput[]
  busy?: readonly MeetingWindowMs[]
  maxToleranceSeconds: number
}): { baches: CanonicalBacheWindow[]; excessGaps: ExcessGapRange[]; excessByPeriod: ExcessBucket[] } {
  const { date, intervals, busy, maxToleranceSeconds } = input
  const net = buildNetGaps(intervals, {
    thresholdSeconds: BACHE_MIN_SECONDS,
    intraToleranceSeconds: maxToleranceSeconds,
    ...(busy && busy.length > 0 ? { busy } : null),
  })
  const baches: CanonicalBacheWindow[] = net.counted.map((gap) => ({
    date,
    fromMs: gap.fromMs,
    toMs: gap.toMs,
    from: toArgTime(new Date(gap.fromMs)),
    to: toArgTime(new Date(gap.toMs)),
    seconds: gap.seconds,
    kind: gap.kind,
    ...(gap.kind === "self" && gap.pieces && gap.pieces.length > 1
      ? {
          pieces: gap.pieces.map((piece) => ({
            from: toArgTime(new Date(piece.fromMs)),
            to: toArgTime(new Date(piece.toMs)),
            seconds: piece.seconds,
            cuts: [...piece.cuts],
          })),
          cuts: gap.cuts && gap.cuts.length > 0 ? [...gap.cuts] : [...(gap.pieces[0]?.cuts ?? [])],
        }
      : null),
    ...(gap.transition ? { transition: gap.transition } : null),
  }))
  const excessGaps = platformDayExcessGapRanges(intervals, busy ?? [], maxToleranceSeconds)
  return {
    baches,
    excessGaps,
    // Modelo cortito (2026-09-30): `G <= M` transición, `M < G < 600` cortito =
    // `G` completo. Mismo acumulador que planilla/plataforma (fuente única).
    excessByPeriod: accumulateCortitoBucketsForGaps(excessGaps, maxToleranceSeconds),
  }
}

/**
 * Split ÚNICO de cobertura (D3 + prorrateo 2026-10-20): parte ventanas
 * canónicas en baches (no cubiertos) y switches (cubiertos por trabajo de otra
 * iniciativa). El caller inyecta `coverOf`, que devuelve los nombres display y
 * los segundos REALES cubiertos: solo se resta el solape, no la ventana entera.
 *
 * La cobertura se INYECTA porque cada superficie la resuelve distinto: el
 * overview con cross-task/cross-source (incl. planilla) y seguimiento con
 * `externalWork`. La semántica del callback debe ser la de `unionCoverage`.
 */
export function splitByCoverage(
  windows: readonly CanonicalBacheWindow[],
  coverOf: (fromSec: number, toSec: number) => { names: string[]; coveredSeconds: number },
): { baches: CanonicalBacheWindow[]; switches: CanonicalSwitch[] } {
  const baches: CanonicalBacheWindow[] = []
  const switches: CanonicalSwitch[] = []
  for (const window of windows) {
    const fromSec = msToArtDaySeconds(window.fromMs)
    const toSec = msToArtDaySeconds(window.toMs)
    const usable = Number.isFinite(fromSec) && Number.isFinite(toSec)
    const cover = usable ? coverOf(fromSec, toSec) : { names: [], coveredSeconds: 0 }
    const coveredSeconds = Math.min(window.seconds, Math.max(0, cover.coveredSeconds))
    const remainingSeconds = Math.max(0, window.seconds - coveredSeconds)
    if (coveredSeconds > 0 && cover.names.length > 0) {
      switches.push({
        date: window.date,
        from: window.from,
        to: window.to,
        seconds: coveredSeconds,
        coveredBy: [...cover.names],
      })
    }
    if (remainingSeconds > 0) {
      // Piso canónico: un remanente parcial <10′ ya no es bache (misma regla
      // que el overview y el diálogo; antes se colaba como ventana chica).
      if (remainingSeconds >= BACHE_MIN_SECONDS) {
        baches.push({ ...window, seconds: remainingSeconds })
      }
    }
  }
  return { baches, switches }
}

/**
 * Net canónico ÚNICO (R6), extraído MECÁNICAMENTE de `baches-overview.ts` (misma
 * fórmula, sin cambios): neto pendiente = bache pendiente + exceso pendiente
 * (clamp ≥ 0), donde "pendiente" por ventana = `seconds − min(seconds, marcado)`
 * y solo cuenta si el residuo alcanza el piso `BACHE_MIN_SECONDS`. Los conteos
 * `justifiedCount`/`partialCount` son excluyentes y el exceso nunca altera el
 * conteo de bache (R6.3).
 */
export function summarizeBacheTotals(input: {
  baches: readonly CountableWindow[]
  excessByPeriod: readonly { seconds: number }[]
  justifiedExcessSeconds: number
}): CanonicalTotals {
  const { baches, excessByPeriod, justifiedExcessSeconds } = input
  const bacheSeconds = baches.reduce((sum, bache) => sum + bache.seconds, 0)
  const justifiedSeconds = baches.reduce((sum, bache) => sum + justifiedContribution(bache), 0)
  const justifiedCount = baches.reduce((sum, bache) => sum + (isBacheFullyJustified(bache) ? 1 : 0), 0)
  const partialCount = baches.reduce(
    (sum, bache) => sum + (bache.justified && !isBacheFullyJustified(bache) ? 1 : 0),
    0,
  )
  const countedResiduals = baches
    .map((bache) => Math.max(0, bache.seconds - justifiedContribution(bache)))
    .filter((seconds) => seconds >= BACHE_MIN_SECONDS)
  const bacheNetSeconds = countedResiduals.reduce((sum, seconds) => sum + seconds, 0)
  const excessSeconds = excessByPeriod.reduce((sum, bucket) => sum + bucket.seconds, 0)
  return {
    bacheSeconds,
    excessSeconds,
    justifiedSeconds,
    justifiedExcessSeconds,
    netSeconds: bacheNetSeconds + Math.max(0, excessSeconds - justifiedExcessSeconds),
    bacheCount: baches.length,
    justifiedCount,
    partialCount,
    netCount: countedResiduals.length,
  }
}

/**
 * Términos del footer "Resumen del día" del diálogo de planilla, derivados del
 * net canónico (`summarizeBacheTotals`): MISMA fuente que las filas listadas,
 * las stats del reporte y el overview. El server los calcula UNA vez y viajan
 * en el reporte — el cliente solo los renderiza (0 matemática en JS).
 *
 * - `pendingBacheSeconds`: residuos de bache que alcanzan el piso (10 min),
 *   el mismo criterio que `netSeconds`.
 * - `pendingExcessSeconds`: exceso sin justificar (clamp ≥ 0).
 * - `offPeriodSeconds`: 0 — el modelo canónico de planilla no tiene término
 *   propio de fuera de período (esos tramos no alimentan buckets).
 *
 * Invariante: `pendingBache + pendingExcess === netSeconds`.
 */
export type SheetDayReconcile = {
  pendingBacheSeconds: number
  pendingExcessSeconds: number
  justifiedBacheSeconds: number
  justifiedExcessSeconds: number
  offPeriodSeconds: number
}

export function sheetDayReconcileFromTotals(totals: CanonicalTotals): SheetDayReconcile {
  const pendingExcessSeconds = Math.max(0, totals.excessSeconds - totals.justifiedExcessSeconds)
  return {
    pendingBacheSeconds: Math.max(0, totals.netSeconds - pendingExcessSeconds),
    pendingExcessSeconds,
    justifiedBacheSeconds: totals.justifiedSeconds,
    justifiedExcessSeconds: totals.justifiedExcessSeconds,
    offPeriodSeconds: 0,
  }
}

export { bacheMinutes, formatBacheMinutes } from "./baches"
