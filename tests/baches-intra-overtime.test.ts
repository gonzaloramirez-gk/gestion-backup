/**
 * Baches overtime in-tarea — intra `net − M` + inter `G` + R4 (2026-09-30).
 *
 * Pure domain asserts, no DB. Reglas CORREGIDAS (superan el primer intento):
 * - INTRA clasifica por el REMANENTE `net − M`, no por la duración: con M=180,
 *   D=600 → 420 cortito (no bache) y D=780 → 600 bache.
 * - El trabajo de una fila es `min(D, M)`: 12 min → 3 min trabajo + 9 cortito.
 * - INTER nunca resta M: G=360 → cortito 360 (no 180) y G=601 → bache 601.
 * - Dedupe product-aware: misma fila física (MLB+MLM) cuenta una sola vez.
 * - Mayra: span 6601 s deduped, M=180 → bache `6601 − 180 − break 11:00–11:15`.
 * - R4: un intra-bache padre bloquea el exceso inter que pisa su ventana.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { accumulateCortitoBucketsByMemberDate } from "@/lib/domain/baches"
import { calcRowWorkSeconds } from "@/lib/domain/sheet"
import {
  buildExcessRangesByMemberDate,
  buildGapDetails,
  buildIntraBacheDetails,
  buildIntraExcessRanges,
  classifyIntraRowNet,
  dedupeIdenticalRowSpans,
  intraBacheWindowsByMemberDate,
  resolveIntraToleranceSeconds,
  secondsOfDay,
} from "@/lib/services/task-sheets"
import { computeSheetExcessBuckets } from "@/lib/services/gap-excess"

const DAY = "2026-09-30"
const M = 180

function span(start: string, end: string, memberId = "m1", productId?: string | null) {
  return {
    memberId,
    date: DAY,
    timestampStart: `${DAY} ${start}`,
    timestampEnd: `${DAY} ${end}`,
    ...(productId !== undefined ? { productId } : {}),
  }
}

describe("baches-overtime-in-tarea — M resolution (no migration)", () => {
  it("row without per-task M resolves to M=180", () => {
    assert.equal(resolveIntraToleranceSeconds(undefined), 180)
    assert.equal(resolveIntraToleranceSeconds(null), 180)
    assert.equal(resolveIntraToleranceSeconds(0), 180)
    assert.equal(resolveIntraToleranceSeconds(Number.NaN), 180)
    assert.equal(resolveIntraToleranceSeconds(180), 180)
    assert.equal(resolveIntraToleranceSeconds(120), 120)
  })
})

describe("baches-overtime-in-tarea — intra classification on the remainder (M=180)", () => {
  it("net=180 ignored; net=779 → cortito; net=780 → bache", () => {
    assert.equal(classifyIntraRowNet(180, M), "ignored")
    assert.equal(classifyIntraRowNet(779, M), "cortito")
    assert.equal(classifyIntraRowNet(780, M), "bache")
    // D=600 (sin pausas) → remanente 420 → CORTITO, no bache.
    assert.equal(classifyIntraRowNet(600, M), "cortito")
  })

  it("D=600 → 420s cortito (no bache)", () => {
    const rows = [span("10:00:00", "10:10:00")]
    assert.equal(buildIntraBacheDetails(rows as never, M).size, 0)
    const ranges = buildIntraExcessRanges(rows as never, M)
    const buckets = accumulateCortitoBucketsByMemberDate(ranges as never)
    const morning = buckets.get("m1")?.get(DAY)?.find((b) => b.period === "morning")
    assert.equal(morning?.excessSeconds, 420)
  })

  it("D=780 → 600s bache", () => {
    const rows = [span("10:00:00", "10:13:00")]
    const baches = buildIntraBacheDetails(rows as never, M)
    const list = baches.get("m1")?.get(DAY) ?? []
    assert.equal(list.length, 1)
    assert.equal(list[0].seconds, 600)
    // No aporta exceso (es bache).
    assert.equal(buildIntraExcessRanges(rows as never, M).size, 0)
  })
})

describe("baches-overtime-in-tarea — work accounting = min(D, M)", () => {
  it("12-min row → 3 min work + 9 min cortito", () => {
    // D = 720 s, M = 180 → work 180, remanente 540 (cortito).
    assert.equal(calcRowWorkSeconds({ start: `${DAY} 10:00:00`, end: `${DAY} 10:12:00` }, M), 180)
    const rows = [span("10:00:00", "10:12:00")]
    const ranges = buildIntraExcessRanges(rows as never, M)
    const buckets = accumulateCortitoBucketsByMemberDate(ranges as never)
    assert.equal(buckets.get("m1")?.get(DAY)?.find((b) => b.period === "morning")?.excessSeconds, 540)
    // La fila NO es bache: el remanente (540) < 600.
    assert.equal(buildIntraBacheDetails(rows as never, M).size, 0)
  })

  it("a 110-min row = 3 min work + 107 min bache", () => {
    // D = 6600 s, M = 180 → work 180, remanente 6420 ≥ 600 → bache.
    assert.equal(calcRowWorkSeconds({ start: `${DAY} 09:00:00`, end: `${DAY} 10:50:00` }, M), 180)
    const rows = [span("09:00:00", "10:50:00")]
    const list = buildIntraBacheDetails(rows as never, M).get("m1")?.get(DAY) ?? []
    assert.equal(list.length, 1)
    assert.equal(list[0].seconds, 6420)
  })
})

describe("baches-overtime-in-tarea — inter G decision (M=180)", () => {
  it("G=360 → cortito 360 (M is NOT subtracted)", () => {
    const rows = [span("10:00:00", "10:01:00"), span("10:07:00", "10:08:00")]
    const buckets = computeSheetExcessBuckets({
      gapsByMemberDate: buildGapDetails(rows as never, 0, new Map(), Infinity, 0),
      intraRows: rows as never,
      busyByMemberDate: new Map(),
      maxToleranceSeconds: M,
    })
    assert.equal(buckets.get("m1")?.get(DAY)?.find((b) => b.period === "morning")?.excessSeconds, 360)
  })

  it("G=601 → bache 601 (no excess)", () => {
    const rows = [span("10:00:00", "10:01:00"), span("10:11:01", "10:12:00")]
    const details = buildGapDetails(rows as never, 0, new Map(), Infinity, 0)
    const gaps = details.get("m1")?.get(DAY) ?? []
    assert.equal(gaps.length, 1)
    assert.equal(gaps[0].seconds, 601)
    const buckets = computeSheetExcessBuckets({
      gapsByMemberDate: details,
      intraRows: rows as never,
      busyByMemberDate: new Map(),
      maxToleranceSeconds: M,
    })
    assert.equal(buckets.size, 0, "un neto ≥ 10 min es bache y aporta 0 exceso")
  })
})

describe("baches-overtime-in-tarea — product-aware dedupe", () => {
  it("same product + identical span collapses; distinct products kept", () => {
    const product = "U5068792079"
    const dup = dedupeIdenticalRowSpans([
      span("10:00:00", "10:10:00", "m1", product),
      span("10:00:00", "10:10:00", "m1", product),
      span("10:00:00", "10:10:00", "m1", "OTHER"),
    ] as never)
    assert.equal(dup.length, 2, "MLB+MLM same product collapse; the other product stays")
  })

  it("whitespace product trims to span-only fallback", () => {
    assert.equal(
      dedupeIdenticalRowSpans([
        span("10:00:00", "10:10:00", "m1", "  "),
        span("10:00:00", "10:10:00", "m1", null),
      ] as never).length,
      1,
    )
  })
})

describe("baches-overtime-in-tarea — Mayra (deduped long row, break overlap)", () => {
  it("6601 s span from two identical rows, M=180 → one bache 5521", () => {
    // 10:00:00 → 11:50:01 = 6601 s; cross the 11:00–11:15 break (900 s).
    const product = "MAYRA-1"
    const rows = [
      span("10:00:00", "11:50:01", "mayra", product),
      span("10:00:00", "11:50:01", "mayra", product),
    ]
    const baches = buildIntraBacheDetails(rows as never, M)
    const list = baches.get("mayra")?.get(DAY) ?? []
    assert.equal(list.length, 1, "the duplicate physical row counts once")
    // 6601 − 180 (M) − 900 (break 11:00–11:15) = 5521.
    assert.equal(list[0].seconds, 5521)
  })
})

describe("baches-overtime-in-tarea — R4 (intra parent blocks overlapping inter)", () => {
  it("inter that overlaps an intra bache window contributes no excess", () => {
    // Row B same-lote: 10:00 → 10:14 (D=840 → remanente 660 ≥ 600 → bache),
    // window [10:00, 10:14]. Row A ends 10:05 → the inter finish→finish gap
    // 10:05 → 10:14 = 540 (cortito band) overlaps B's bache window → blocked.
    const rows = [span("09:00:00", "10:05:00", "m1"), span("10:00:00", "10:14:00", "m1")]
    const intraBaches = buildIntraBacheDetails(rows as never, M)
    const intraList = intraBaches.get("m1")?.get(DAY) ?? []
    const windows = intraBacheWindowsByMemberDate(intraBaches)
    const keyWindows = windows.get(`m1|${DAY}`) ?? []
    assert.ok(keyWindows.length >= 1)
    // La ventana del intra-bache cubre el inter 10:05→10:14 (overlap estricto).
    assert.ok(
      keyWindows.some((w) => w.startSec < secondsOfDay(`${DAY} 10:14:00`) && w.endSec > secondsOfDay(`${DAY} 10:05:00`)),
      "R4: la ventana del intra-bache pisa el inter solapado",
    )

    const interDetails = buildGapDetails(rows as never, 0, new Map(), Infinity, 0)
    const intraRanges = buildIntraExcessRanges(rows as never, M)
    // Con R4 (intraWindows): el inter 540 se dropea → sin exceso.
    const withR4 = buildExcessRangesByMemberDate(interDetails, new Map(), M, intraRanges, windows as never)
    const blocked = withR4.get("m1")?.get(DAY) ?? []
    assert.equal(blocked.length, 0, "no excess ranges for the R4-blocked span")
    // Control sin R4: el inter 540 sí aparece.
    const withoutR4 = buildExcessRangesByMemberDate(interDetails, new Map(), M, intraRanges)
    const control = withoutR4.get("m1")?.get(DAY) ?? []
    assert.ok(control.some((range) => range.netSeconds === 540), "without R4 the 540s inter is cortito")
    assert.ok(intraList.length >= 1)
  })
})

describe("baches-overtime-in-tarea — audit por fila (D/net/M/remanente)", () => {
  it("clasifica 600 s (cortito 420) y 780 s (bache 600) por su remanente", () => {
    const cortitoRows = [span("10:00:00", "10:10:00")]
    const bacheRows = [span("10:30:00", "10:43:00")]
    assert.equal(classifyIntraRowNet(600, M), "cortito")
    assert.equal(classifyIntraRowNet(780, M), "bache")
    // El cortito va a los buckets con su remanente COMPLETO (net − M).
    const cortitoBuckets = accumulateCortitoBucketsByMemberDate(buildIntraExcessRanges(cortitoRows as never, M))
    assert.equal(cortitoBuckets.get("m1")?.get(DAY)?.find((b) => b.period === "morning")?.excessSeconds, 420)
    // El bache emite su ventana con segundos = remanente (no aporta exceso).
    const bacheList = buildIntraBacheDetails(bacheRows as never, M).get("m1")?.get(DAY) ?? []
    assert.equal(bacheList.length, 1)
    assert.equal(bacheList[0].seconds, 600)
    assert.equal(buildIntraExcessRanges(bacheRows as never, M).size, 0)
  })
})
