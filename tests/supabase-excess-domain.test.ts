/**
 * Exceso de plataforma (Supabase) — dominio puro (rework-baches Fase 6.5, R9.1).
 *
 * Cubre:
 * - la extracción canónica del exceso de una iniciativa (`platformDayExcessGapRanges`),
 *   con el MISMO motor que planilla (períodos, tope, descuento por pieza);
 * - el gate por hueco (R4.3): un hueco cuyo neto post-pausas es bache aporta 0
 *   exceso aunque cada tramo suyo sea sub-10-min;
 * - la paridad planilla ↔ plataforma con el MISMO patrón y la MISMA tolerancia;
 * - el fold del agregado (`foldDeliveryExcessBuckets`) con ancla `person:<id>`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  EXCESS_CAP_SEC,
  SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  accumulateExcessBucketsForGaps,
  type ExcessBucket,
} from "@/lib/domain/baches"
import {
  foldDeliveryExcessBuckets,
  platformDayExcessGapRanges,
  type DeliveryDailyRawRow,
} from "@/lib/domain/delivery-daily"
import { toInterval } from "@/lib/domain/seguimiento"
import { computeSheetExcessBuckets } from "@/lib/services/gap-excess"
import type { TaskSheetRow } from "@/lib/domain"

const DATE = "2026-08-25"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 7, 25, hour + 3, minute, second)).toISOString()
}

function bucketOf(buckets: readonly ExcessBucket[], period: "morning" | "afternoon"): number {
  return buckets.find((bucket) => bucket.period === period)?.excessSeconds ?? 0
}

/** Intervalos de plataforma a partir de pares (fin ART, duración). */
function intervalsOf(ends: Array<{ h: number; m: number; duration: number }>) {
  return ends
    .map((end) => toInterval(artIso(end.h, end.m), end.duration))
    .filter((interval): interval is { startMs: number; endMs: number } => interval !== null)
    .sort((a, b) => a.startMs - b.startMs)
}

/** Filas de planilla equivalentes (inicio/fin wall). */
function sheetRows(memberId: string, spans: Array<{ from: string; to: string }>): TaskSheetRow[] {
  return spans.map((span) => ({
    memberId,
    date: DATE,
    timestampStart: `${DATE} ${span.from}`,
    timestampEnd: `${DATE} ${span.to}`,
  })) as TaskSheetRow[]
}

/** 11 tareas de 1 min cada 10 min desde 09:15 → 10 huecos de 9 min. */
function canonicalSpans(): Array<{ from: string; to: string }> {
  return Array.from({ length: 11 }, (_, index) => {
    const startMin = 9 * 60 + 15 + index * 10
    const hm = (minutes: number): string =>
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
    return { from: hm(startMin), to: hm(startMin + 1) }
  })
}

function canonicalIntervals() {
  return intervalsOf(
    Array.from({ length: 11 }, (_, index) => {
      const startMin = 9 * 60 + 15 + index * 10
      return { h: Math.floor((startMin + 1) / 60), m: (startMin + 1) % 60, duration: 60 }
    }),
  )
}

describe("platformDayExcessGapRanges — caso canónico y tope (R2)", () => {
  it("10 huecos de 9 min → 60 min (tope de 1 h por período)", () => {
    const gaps = platformDayExcessGapRanges(canonicalIntervals())
    const buckets = accumulateExcessBucketsForGaps(gaps, SUPABASE_MAX_GAP_TOLERANCE_SECONDS)
    // Crudo 10 × (540 − 120) = 4200 s → capeado a 1 h.
    assert.equal(bucketOf(buckets, "morning"), EXCESS_CAP_SEC)
    assert.equal(bucketOf(buckets, "afternoon"), 0)
  })

  it("sin huecos no hay exceso (día de una sola entrega larga = self bache)", () => {
    const gaps = platformDayExcessGapRanges(intervalsOf([{ h: 10, m: 0, duration: 1200 }]))
    const buckets = accumulateExcessBucketsForGaps(gaps, SUPABASE_MAX_GAP_TOLERANCE_SECONDS)
    assert.equal(bucketOf(buckets, "morning"), 0)
  })
})

describe("platformDayExcessGapRanges — gate por hueco (R4.3, cero doble conteo)", () => {
  it("un hueco de 10 min es bache y aporta 0 exceso", () => {
    const gaps = platformDayExcessGapRanges(
      intervalsOf([
        { h: 9, m: 20, duration: 300 }, // 09:15–09:20
        { h: 9, m: 30, duration: 300 }, // 09:25–09:30 → hueco 09:20–09:25 (5 min)
      ]),
    )
    const buckets = accumulateExcessBucketsForGaps(gaps, 60)
    // El hueco 09:20→09:25 tiene 5 min (< 10): sí aporta exceso (5 min − 1).
    assert.equal(bucketOf(buckets, "morning"), 4 * 60)

    // Hueco de 10 min exactos (09:20→09:30): es bache → 0 exceso.
    const tenMin = platformDayExcessGapRanges(
      intervalsOf([
        { h: 9, m: 20, duration: 300 }, // 09:15–09:20
        { h: 9, m: 35, duration: 300 }, // 09:30–09:35 → hueco 09:20–09:30 (10 min)
      ]),
    )
    assert.equal(tenMin.length, 1)
    assert.equal(tenMin[0].netSeconds, 10 * 60)
    assert.equal(bucketOf(accumulateExcessBucketsForGaps(tenMin, 60), "morning"), 0)
  })

  it("un hueco que cruza el almuerzo con net 10 min es bache y NO exceso", () => {
    // 12:45–12:50 y 14:10–14:15: hueco 12:50→14:10 = 5 + 5 = 10 min netos.
    const gaps = platformDayExcessGapRanges(
      intervalsOf([
        { h: 12, m: 50, duration: 300 },
        { h: 14, m: 15, duration: 300 },
      ]),
    )
    assert.equal(gaps.length, 1, "un solo hueco padre")
    assert.equal(gaps[0].netSeconds, 10 * 60, "el neto del padre es la suma de sus tramos")
    assert.equal(gaps[0].ranges.length, 2, "los tramos post-pausa viajan separados")
    const buckets = accumulateExcessBucketsForGaps(gaps, 60)
    assert.equal(bucketOf(buckets, "morning"), 0)
    assert.equal(bucketOf(buckets, "afternoon"), 0)
  })

  it("un hueco sub-10-min que cruza el inicio del período aporta solo su tramo interno", () => {
    // 09:12–09:20 = 8 min netos → 09:12–09:15 fuera de período, 09:15–09:20 = 5 min.
    const gaps = platformDayExcessGapRanges(
      intervalsOf([
        { h: 9, m: 12, duration: 300 }, // 09:07–09:12
        { h: 9, m: 20, duration: 300 }, // 09:15–09:20 → hueco 09:12–09:15
      ]),
    )
    const buckets = accumulateExcessBucketsForGaps(gaps, 60)
    assert.equal(bucketOf(buckets, "morning"), 0, "el hueco es de 3 min y cae antes del período")
  })
})

describe("paridad planilla ↔ plataforma (R9.1)", () => {
  it("el MISMO patrón con la MISMA tolerancia da los MISMOS buckets", () => {
    const tolerance = 120
    const sheet = computeSheetExcessBuckets({
      gapsByMemberDate: undefined,
      rows: sheetRows("m-1", canonicalSpans()),
      busyByMemberDate: new Map(),
      maxToleranceSeconds: tolerance,
    })
      .get("m-1")
      ?.get(DATE) ?? []
    const platform = accumulateExcessBucketsForGaps(
      platformDayExcessGapRanges(canonicalIntervals()),
      tolerance,
    )
    assert.deepEqual(sheet, platform)
    assert.equal(bucketOf(platform, "morning"), EXCESS_CAP_SEC)
  })

  it("paridad también con huecos sub-10-min parciales (sin tope)", () => {
    const tolerance = 60
    const spans = [
      { from: "10:25:00", to: "10:30:00" },
      { from: "10:39:00", to: "10:44:00" }, // hueco 9 min
      { from: "15:25:00", to: "15:30:00" },
      { from: "15:39:00", to: "15:44:00" }, // hueco 9 min (tarde)
    ]
    const sheet = computeSheetExcessBuckets({
      rows: sheetRows("m-1", spans),
      busyByMemberDate: new Map(),
      maxToleranceSeconds: tolerance,
    })
      .get("m-1")
      ?.get(DATE) ?? []
    const platform = accumulateExcessBucketsForGaps(
      platformDayExcessGapRanges(
        intervalsOf([
          { h: 10, m: 30, duration: 300 },
          { h: 10, m: 44, duration: 300 },
          { h: 15, m: 30, duration: 300 },
          { h: 15, m: 44, duration: 300 },
        ]),
      ),
      tolerance,
    )
    assert.deepEqual(sheet, platform)
    assert.equal(bucketOf(platform, "morning"), 8 * 60)
    assert.equal(bucketOf(platform, "afternoon"), 8 * 60)
  })
})

describe("foldDeliveryExcessBuckets — agregado de plataforma (F6.5)", () => {
  const personIdOf = (username: string): string | null =>
    username === "juan.munoz" ? "p-juan" : username === "lucia.fernandez" ? "p-lucia" : null

  function rawRow(username: string, endH: number, endM: number, duration: number): DeliveryDailyRawRow {
    return {
      art_date: DATE,
      schema_id: "s1",
      rpc_username: username,
      task_id: `t-${endH}-${endM}`,
      rpc_full_name: null,
      submitted_at: artIso(endH, endM),
      duration_seconds: duration,
      attempt_number: 1,
    }
  }

  it("agrupa por (fecha, schema, persona) y ancla `person:<id>` con task `supabase:<schema>`", () => {
    const rows = Array.from({ length: 11 }, (_, index) => {
      const startMin = 9 * 60 + 15 + index * 10
      return rawRow("juan.munoz", Math.floor((startMin + 1) / 60), (startMin + 1) % 60, 60)
    })
    const buckets = foldDeliveryExcessBuckets(rows, personIdOf, SUPABASE_MAX_GAP_TOLERANCE_SECONDS)
    assert.equal(buckets.length, 1)
    assert.equal(buckets[0].scope_key, "person:p-juan")
    assert.equal(buckets[0].task_id, "supabase:s1")
    assert.equal(buckets[0].period, "morning")
    assert.equal(buckets[0].excess_seconds, EXCESS_CAP_SEC)
  })

  it("los usernames sin match se saltean (sin persona no hay ancla)", () => {
    const rows = Array.from({ length: 11 }, (_, index) => {
      const startMin = 9 * 60 + 15 + index * 10
      return rawRow("desconocido", Math.floor((startMin + 1) / 60), (startMin + 1) % 60, 60)
    })
    assert.deepEqual(foldDeliveryExcessBuckets(rows, personIdOf, SUPABASE_MAX_GAP_TOLERANCE_SECONDS), [])
  })

  it("sin exceso no emite filas (día sin huecos)", () => {
    const rows = [rawRow("lucia.fernandez", 10, 0, 1200)]
    assert.deepEqual(foldDeliveryExcessBuckets(rows, personIdOf, SUPABASE_MAX_GAP_TOLERANCE_SECONDS), [])
  })
})
