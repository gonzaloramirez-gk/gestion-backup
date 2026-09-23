/**
 * Exceso acumulable por período — integración de planilla (rework-baches
 * T4.2, R2–R5).
 *
 * Une las piezas que el overview y el diálogo PM ya tienen en la mano:
 * - la EXTRACCIÓN de huecos es `buildGapDetails` (el mismo shim canónico del
 *   bache, con piso 0 para recibir también los sub-10-min);
 * - la PARTICIÓN por pausas y el tope por período viven en `lib/domain/baches`
 *   (`netRangesAfterPausesSec` / `accumulateGapExcessByPeriod`), compartidos
 *   con el splitter canónico;
 * - las reuniones (busy) se restan por PIEZA post-split, igual que
 *   `effectiveGapSeconds` (anti doble-resta pausa ∩ reunión).
 *
 * Reglas duras: R2 (períodos 09:15–13:00 / 14:00–17:00 ART + tope de 1 h por
 * (persona, tarea, fecha, período)), R3 (descuento `max(0, pieza −
 * tolerancia)` por pieza), R4 (cero doble conteo: un hueco que ES bache aporta
 * 0 exceso) y R5 (partición en pausas y límites de período).
 *
 * Puro y sin BD: el caller inyecta rows/busy/cobertura. Reusable por el writer
 * de stats (misma matemática, un solo lugar).
 */
import {
  BACHE_MIN_SECONDS,
  EXCESS_PERIODS_SEC,
  accumulateGapExcessByPeriod,
  subtractBusyRanges,
  type ExcessBucket,
  type ExcessGapInput,
  type ExcessPiece,
} from "@/lib/domain/baches"
import { msToArtDaySeconds, parseSheetTimestampMs, splitGapByWindows } from "@/lib/domain/seguimiento"
import {
  buildBusyIndex,
  buildGapDetails,
  isCoveredByWindows,
  loadSheetCoverageForMembers,
  secondsOfDay,
  type BusyInterval,
} from "@/lib/services/task-sheets"
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets"
import type { TaskGapDetail, TaskSheetRow } from "@/lib/domain"

/**
 * Tramos netos de UN hueco en segundos del día ART: piezas del splitter
 * canónico (`splitGapByWindows`) menos el solape de reuniones POR PIEZA
 * (misma semántica que `effectiveGapSeconds`: la reunión se descuenta después
 * de las pausas, nunca sobre el wall).
 */
export function netRangesOfGap(
  fromStamp: string,
  toStamp: string,
  busy: readonly BusyInterval[] = [],
): ExcessPiece[] {
  const fromMs = parseSheetTimestampMs(fromStamp)
  const toMs = parseSheetTimestampMs(toStamp)
  if (fromMs === null || toMs === null || !(toMs > fromMs)) return []
  const ranges: ExcessPiece[] = []
  for (const piece of splitGapByWindows(fromMs, toMs).pieces) {
    const fromSec = msToArtDaySeconds(piece.startMs)
    const toSec = msToArtDaySeconds(piece.endMs)
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) continue
    ranges.push(...subtractBusyRanges(fromSec, toSec, busy))
  }
  return ranges
}

export type SheetExcessInput = {
  /**
   * Huecos ya extraídos con `buildGapDetails(rows, 0, busy, Infinity, 0)`. El
   * caller que ya los tiene evita una segunda extracción; sin ellos se
   * extraen acá (misma llamada).
   */
  gapsByMemberDate?: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>>
  /** Filas de la tarea — solo si no se pasan `gapsByMemberDate`. */
  rows?: TaskSheetRow[]
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]>
  /** Máximo tolerable de la tarea en segundos (base del descuento por pieza). */
  maxToleranceSeconds: number
  /**
   * ¿La ventana [fromSec, toSec] pisa trabajo de OTRA iniciativa? Un hueco
   * cubierto es un cambio de iniciativa (switch), no tiempo muerto: no aporta
   * exceso (misma semántica de overlap estricto que el bache).
   */
  isCovered?: (memberId: string, date: string, fromSec: number, toSec: number) => boolean
}

/**
 * Buckets de exceso por (miembro, fecha) de UNA tarea de planilla. Solo se
 * devuelven los pares con exceso > 0; cada bucket llega con AMBOS períodos
 * (orden mañana → tarde) y ya capeado a `EXCESS_CAP_SEC`.
 */
export function computeSheetExcessBuckets(
  input: SheetExcessInput,
): Map<string, Map<string, ExcessBucket[]>> {
  const gapsByMemberDate =
    input.gapsByMemberDate ?? buildGapDetails(input.rows ?? [], 0, input.busyByMemberDate, Infinity, 0)
  const out = new Map<string, Map<string, ExcessBucket[]>>()
  for (const [memberId, byDate] of gapsByMemberDate) {
    for (const [date, gaps] of byDate) {
      const busy = input.busyByMemberDate.get(`${memberId}|${date}`) ?? []
      const gapInputs: ExcessGapInput[] = []
      for (const gap of gaps) {
        // Mismo predicado que el gate de `accumulateGapExcessByPeriod`
        // (R4.2/R4.3): un hueco que ES bache no aporta exceso. Se filtra acá
        // además para no partir piezas de un hueco que ya está contado.
        if (gap.seconds >= BACHE_MIN_SECONDS) continue
        const fromSec = secondsOfDay(gap.from)
        const toSec = secondsOfDay(gap.to)
        if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) continue
        if (input.isCovered?.(memberId, date, fromSec, toSec)) continue
        gapInputs.push({ netSeconds: gap.seconds, ranges: netRangesOfGap(gap.from, gap.to, busy) })
      }
      if (gapInputs.length === 0) continue
      const buckets = accumulateGapExcessByPeriod(gapInputs, input.maxToleranceSeconds)
      if (!buckets.some((bucket) => bucket.excessSeconds > 0)) continue
      let byDateOut = out.get(memberId)
      if (!byDateOut) {
        byDateOut = new Map()
        out.set(memberId, byDateOut)
      }
      byDateOut.set(date, buckets)
    }
  }
  return out
}

/** Ambos períodos en 0 (orden mañana → tarde) — forma estable para el caller. */
function emptyExcessBuckets(): ExcessBucket[] {
  return EXCESS_PERIODS_SEC.map((period) => ({ period: period.period, excessSeconds: 0 }))
}

/**
 * Buckets de exceso de UN (miembro, tarea, fecha) leídos de la planilla —
 * misma extracción, partición y cobertura cross-task que el diálogo y el
 * overview (fuente única). Devuelve SIEMPRE ambos períodos (0 cuando no hay
 * exceso), ya capeados a 1 h (R2).
 *
 * Lo consume el guard de creación de la justificación de exceso para conocer
 * el tope real del período (O2: el clamp `min(pedido, bucket)` no puede
 * justificar por encima del bucket acumulado).
 */
export async function loadSheetExcessBucketsForMemberDate(
  taskId: string,
  memberId: string,
  date: string,
  maxToleranceSeconds: number,
): Promise<ExcessBucket[]> {
  const rows = (await listSheetRowsByDates(taskId, [date])).filter((row) => row.memberId === memberId)
  if (rows.length === 0) return emptyExcessBuckets()
  const busyByMemberDate = await buildBusyIndex(rows)
  const gapsByMemberDate = buildGapDetails(rows, 0, busyByMemberDate, Infinity, 0)
  const coverageByMemberDate = await loadSheetCoverageForMembers(taskId, [memberId], [date])
  const buckets =
    computeSheetExcessBuckets({
      gapsByMemberDate,
      busyByMemberDate,
      maxToleranceSeconds,
      isCovered: (coveredMemberId, coveredDate, fromSec, toSec) => {
        const coverage = coverageByMemberDate.get(`${coveredMemberId}|${coveredDate}`)
        if (!coverage || coverage.length === 0) return false
        return coverage.some((work) =>
          isCoveredByWindows(fromSec, toSec, [
            { startSec: msToArtDaySeconds(work.startMs), endSec: msToArtDaySeconds(work.endMs) },
          ]),
        )
      },
    })
      .get(memberId)
      ?.get(date) ?? []
  return buckets.length > 0 ? buckets : emptyExcessBuckets()
}
