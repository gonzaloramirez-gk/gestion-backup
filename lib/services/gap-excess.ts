/**
 * Exceso acumulable por período — integración de planilla (rework-baches
 * T4.2, R2–R5).
 *
 * Une las piezas que el overview y el diálogo PM ya tienen en la mano:
 * - la EXTRACCIÓN de huecos es `buildGapDetails` (el mismo shim canónico del
 *   bache, con piso 0 para recibir también los sub-10-min);
 * - la PARTICIÓN por pausas y el tope por período viven en `lib/domain/baches`
 *   (`netRangesAfterPausesSec` / `accumulateFullExcessByPeriod`), compartidos
 *   con el splitter canónico;
 * - las reuniones (busy) se restan por PIEZA post-split, igual que
 *   `effectiveGapSeconds` (anti doble-resta pausa ∩ reunión).
 *
 * Reglas duras (modelo bache-overtime-in-tarea 2026-09-30): R2 (períodos
 * 09:15–13:00 / 14:00–17:00 ART + tope de 1 h por (persona, tarea, fecha,
 * período)), R3 → cortito (piso M: `G <= M` transición, `M < G < 600` aporta
 * `G` COMPLETO — la tolerancia NO se resta), R4 (cero doble conteo: un hueco
 * que ES bache aporta 0 exceso) y R5 (partición en pausas y límites de
 * período). El INTRA de planilla (`net − M`) viaja ya clasificado como cortito.
 *
 * Puro y sin BD: el caller inyecta rows/busy/cobertura. Reusable por el writer
 * de stats (misma matemática, un solo lugar).
 */
import { EXCESS_PERIODS_SEC, accumulateCortitoBucketsByMemberDate, type ExcessBucket } from "@/lib/domain/baches"
import { msToArtDaySeconds } from "@/lib/domain/seguimiento"
import { platformDayExcessGapRanges } from "@/lib/domain/delivery-daily"
import { dedupeDeliveries, isIdleSpan, toInterval, type TaskInterval } from "@/lib/domain/seguimiento"
import { isISODate } from "@/lib/domain/date"
import {
  buildBusyIndex,
  buildExcessRangesByMemberDate,
  buildGapDetails,
  buildIntraBacheDetails,
  buildIntraExcessRanges,
  intraBacheWindowsByMemberDate,
  isCoveredByWindows,
  loadSheetCoverageForMembers,
  resolveIntraToleranceSeconds,
  type BusyInterval,
  type CoverageWindowSec,
} from "@/lib/services/task-sheets"
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets-switch"
import { listDeliveriesByRange, listDeliveriesByRangeAndSchema } from "@/lib/db/repos/initiatives-switch"
import { preloadRpcMatches } from "@/lib/db/repos/rpc-links-switch"
import type { TaskGapDetail, TaskSheetRow, TaskSheetRowSpan } from "@/lib/domain"

export type SheetExcessInput = {
  /**
   * Huecos ya extraídos con `buildGapDetails(rows, 0, busy, Infinity, 0)`. El
   * caller que ya los tiene evita una segunda extracción; sin ellos se
   * extraen acá (misma llamada).
   */
  gapsByMemberDate?: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>>
  /** Filas de la tarea — solo si no se pasan `gapsByMemberDate`. */
  rows?: TaskSheetRow[]
  /**
   * Filas DEDUPEDAS product-aware de la MISMA tarea para el modelo INTRA
   * (baches-overtime-in-tarea 2026-09-30): remanente `net − M` por fila
   * (cortito → buckets, bache → R4 gate). Ausente = solo inter (legacy).
   */
  intraRows?: readonly TaskSheetRowSpan[]
  busyByMemberDate: ReadonlyMap<string, BusyInterval[]>
  /** Máximo tolerable de la tarea en segundos (M: gate inter + remanente intra). */
  maxToleranceSeconds: number
  /**
   * ¿La ventana [fromSec, toSec] pisa trabajo de OTRA iniciativa? Un hueco
   * cubierto es un cambio de iniciativa (switch), no tiempo muerto: no aporta
   * exceso (misma semántica de overlap estricto que el bache).
   */
  isCovered?: (memberId: string, date: string, fromSec: number, toSec: number) => boolean
}

/**
 * Buckets de exceso por (miembro, fecha) de UNA tarea de planilla (modelo
 * baches-overtime-in-tarea 2026-09-30). Solo se devuelven los pares con
 * exceso > 0; cada bucket llega con AMBOS períodos (orden mañana → tarde) y ya
 * capeado a `EXCESS_CAP_SEC`.
 *
 * Fuente única (`buildExcessRangesByMemberDate` + `accumulateCortitoBucketsByMemberDate`)
 * para que el writer (T6.4), el overview y este path no diverjan. INTER
 * `M < G < 600` aporta `G` completo e INTRA `net − M < 600` aporta el
 * remanente; un inter que pisa un intra-bache padre no aporta (R4).
 */
export function computeSheetExcessBuckets(
  input: SheetExcessInput,
): Map<string, Map<string, ExcessBucket[]>> {
  const tolerance = resolveIntraToleranceSeconds(input.maxToleranceSeconds)
  const gapsByMemberDate =
    input.gapsByMemberDate ?? buildGapDetails(input.rows ?? [], 0, input.busyByMemberDate, Infinity, 0)
  // Intra disponible salvo que el caller pase solo `gapsByMemberDate` (sin
  // filas): con `rows` presente el modelo overtime lo computa solo.
  const intraRows = input.intraRows ?? input.rows
  const intraRanges = intraRows ? buildIntraExcessRanges(intraRows, tolerance, input.busyByMemberDate) : undefined
  const intraBaches = intraRows ? buildIntraBacheDetails(intraRows, tolerance, input.busyByMemberDate) : undefined
  const intraWindows = intraBaches ? intraBacheWindowsByMemberDate(intraBaches) : undefined
  const rangesByMemberDate = buildExcessRangesByMemberDate(
    gapsByMemberDate,
    input.busyByMemberDate,
    tolerance,
    intraRanges,
    intraWindows,
  )
  const isCoveredWithIntra = input.isCovered
    ? (memberId: string, date: string, fromSec: number, toSec: number): boolean => {
        if (intraWindows) {
          const windows = intraWindows.get(`${memberId}|${date}`) ?? []
          if (windows.length > 0 && isCoveredByWindows(fromSec, toSec, windows as ReadonlyArray<CoverageWindowSec>)) {
            return true
          }
        }
        return input.isCovered!(memberId, date, fromSec, toSec)
      }
    : intraWindows
      ? (memberId: string, date: string, fromSec: number, toSec: number): boolean => {
          const windows = intraWindows.get(`${memberId}|${date}`) ?? []
          return windows.length > 0 && isCoveredByWindows(fromSec, toSec, windows as ReadonlyArray<CoverageWindowSec>)
        }
      : undefined
  // Sin piso M: el path de planilla pre-clasifica sus rangos (inter y remanente
  // intra) — ver `CortitoAccumulateOptions.maxToleranceSeconds`.
  return accumulateCortitoBucketsByMemberDate(rangesByMemberDate, { isCovered: isCoveredWithIntra })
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
      intraRows: rows,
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

/**
 * Cobertura cross-iniciativa de PLATAFORMA de UN (persona, fecha): ventanas
 * (segundos del día ART) del trabajo NO-idle de la persona en OTROS schemas —
 * mismo criterio que el overview (`buildSupabaseBaches.coverage`): un idle-span
 * es inactividad probada y NO cubre.
 */
async function loadSupabaseCoverageForPersonDate(
  personId: string,
  excludeSchemaId: string,
  date: string,
): Promise<Array<{ startSec: number; endSec: number }>> {
  const all = await listDeliveriesByRange(date, date)
  const others = all.filter((delivery) => delivery.schema_id !== excludeSchemaId)
  if (others.length === 0) return []
  const matches = await preloadRpcMatches(
    others.map((delivery) => ({ rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name })),
  )
  const own = others.filter(
    (delivery) => matches.get(delivery.rpc_username.trim().toLowerCase())?.personId === personId,
  )
  if (own.length === 0) return []
  const intervals = own
    .map((delivery) => toInterval(delivery.submitted_at, delivery.duration_seconds))
    .filter((interval): interval is TaskInterval => interval !== null)
  const out: Array<{ startSec: number; endSec: number }> = []
  for (const interval of intervals) {
    if (isIdleSpan(interval, intervals)) continue
    const startSec = msToArtDaySeconds(interval.startMs)
    const endSec = msToArtDaySeconds(interval.endMs)
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
    out.push({ startSec, endSec })
  }
  return out
}

/**
 * Buckets de exceso de UN (persona, iniciativa, fecha) de PLATAFORMA — MISMA
 * extracción (`platformDayExcessGapRanges`, el canónico compartido), misma
 * cobertura cross-iniciativa y mismo acumulador que el overview (fuente única).
 * Devuelve SIEMPRE ambos períodos (0 cuando no hay exceso), ya capeados a 1 h
 * (R2). Lo consume el guard de creación de la justificación de exceso
 * `supabase:*` para conocer el tope real del período (O2: `min(pedido, bucket)`).
 */
export async function loadSupabaseExcessBucketsForPersonDate(
  schemaId: string,
  personId: string,
  date: string,
  maxToleranceSeconds: number,
): Promise<ExcessBucket[]> {
  const cleanPersonId = personId.trim()
  if (!cleanPersonId || !schemaId.trim() || !isISODate(date)) return emptyExcessBuckets()
  const deliveries = await listDeliveriesByRangeAndSchema(date, date, schemaId)
  if (deliveries.length === 0) return emptyExcessBuckets()
  const matches = await preloadRpcMatches(
    deliveries.map((delivery) => ({ rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name })),
  )
  const own = deliveries.filter(
    (delivery) => matches.get(delivery.rpc_username.trim().toLowerCase())?.personId === cleanPersonId,
  )
  if (own.length === 0) return emptyExcessBuckets()
  const intervals: TaskInterval[] = []
  for (const winner of dedupeDeliveries(own)) {
    const interval = toInterval(
      winner.submitted_at,
      winner.duration_seconds,
      (winner as { session_submits_ms?: readonly number[] }).session_submits_ms,
    )
    if (interval) intervals.push(interval)
  }
  const coverWindows = await loadSupabaseCoverageForPersonDate(cleanPersonId, schemaId, date)
  const buckets =
    accumulateCortitoBucketsByMemberDate(
      new Map([[cleanPersonId, new Map([[date, platformDayExcessGapRanges(intervals, [], maxToleranceSeconds)]])]]),
      {
        maxToleranceSeconds,
        isCovered: (_personKey, _date, fromSec, toSec) =>
          coverWindows.length > 0 && isCoveredByWindows(fromSec, toSec, coverWindows),
      },
    )
      .get(cleanPersonId)
      ?.get(date) ?? []
  return buckets.length > 0 ? buckets : emptyExcessBuckets()
}
