/**
 * Prueba de unicidad de la capa de cálculo (seguimiento-baches-consistency T4,
 * R6 — design "Uniqueness Proof", 2026-09-24).
 *
 * DOS comprobaciones concretas:
 *
 * 1. COMPORTAMIENTO — un fixture dorado produce bache/exceso/net IDÉNTICOS por
 *    la ruta del overview (`summarizeInitiativeDay`) y por la ruta de seguimiento
 *    (`buildDayTimeline`, exactamente lo que `buildDailyReport` consume). Además
 *    los números de `aggregateMemberDeliveries` (el net de seguimiento) siguen
 *    siendo los mismos.
 * 2. FUENTE — `baches-overview.ts` y `seguimiento.ts` importan
 *    `@/lib/domain/bache-summary` y NO reimplementan la matemática local del
 *    neto (`residualSeconds`, `bacheNetSeconds`,
 *    `Math.max(0, excessSeconds - justifiedExcessSeconds)`).
 *
 * Offline: node:test puro, sin BD (ART = UTC−3 fijo).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"

import { summarizeBacheTotals, summarizeInitiativeDay } from "@/lib/domain/bache-summary"
import {
  aggregateMemberDeliveries,
  buildDayTimeline,
  dedupeDeliveries,
  toInterval,
  type DeliveryLike,
} from "@/lib/domain/seguimiento"

const DATE = "2026-09-24"
const BACHE_MIN_SECONDS = 600
const SUPABASE_TOLERANCE = 120

/** Fecha ISO con hora ART (ART = UTC−3, sin DST): "09:05 ART" → 12:05Z. */
function artIso(hours: number, minutes: number): string {
  return new Date(Date.UTC(2026, 8, 24, hours + 3, minutes)).toISOString()
}

/**
 * Día de plataforma con: hueco de 15 min (bache), self de 10 min (bache) y
 * hueco de 9 min (exceso = 540 − 120 = 420 s).
 */
function goldenDayRows(): DeliveryLike[] {
  return [
    { task_id: "t1", submitted_at: artIso(9, 5), duration_seconds: 300, attempt_number: 1, schema_id: "s1", initiative_name: "Init 1" },
    { task_id: "t2", submitted_at: artIso(9, 30), duration_seconds: 600, attempt_number: 1, schema_id: "s1", initiative_name: "Init 1" },
    { task_id: "t3", submitted_at: artIso(9, 40), duration_seconds: 60, attempt_number: 1, schema_id: "s1", initiative_name: "Init 1" },
  ]
}

describe("unicidad — fixture dorado por ambas rutas", () => {
  it("la ruta de seguimiento (timeline) y la del overview (initiative-day) dan el mismo net", () => {
    const rows = goldenDayRows()

    // Ruta SEGUIMIENTO: exactamente lo que hace `buildDailyReport` con la
    // timeline (threshold 0 para el render) + el piso aplicado al consumir.
    const timeline = buildDayTimeline(rows, { date: DATE, intraToleranceSeconds: SUPABASE_TOLERANCE })
    const seguimiento = summarizeBacheTotals({
      baches: timeline.gaps
        .filter((gap) => gap.seconds >= BACHE_MIN_SECONDS)
        .map((gap) => ({ seconds: gap.seconds })),
      excessByPeriod: [],
      justifiedExcessSeconds: 0,
    })

    // Ruta OVERVIEW: el primitivo canónico sobre los MISMOS intervalos.
    const intervals = dedupeDeliveries(rows)
      .map((row) => toInterval(row.submitted_at, row.duration_seconds))
      .filter((interval): interval is { startMs: number; endMs: number } => interval !== null)
    const day = summarizeInitiativeDay({
      date: DATE,
      intervals,
      maxToleranceSeconds: SUPABASE_TOLERANCE,
    })
    const overview = summarizeBacheTotals({
      baches: day.baches,
      excessByPeriod: [],
      justifiedExcessSeconds: 0,
    })

    // Paridad entre rutas.
    assert.deepEqual(overview, seguimiento)
    // Números dorados (modelo intra 2026-11-13, M=120): el gap de 15 min es
    // bache completo; el self de 10 min aporta su remanente `600 − 120 = 480 s`
    // como cortito, no como bache.
    assert.equal(overview.bacheSeconds, 15 * 60)
    assert.equal(overview.netSeconds, 15 * 60)
    assert.equal(overview.bacheCount, 1)
    assert.equal(overview.netCount, 1)
    // El exceso del día: remanente intra (480 s) + cortito inter de 9 min
    // (540 s, tramo completo) = 1020 s en el período mañana.
    assert.equal(day.excessByPeriod.find((bucket) => bucket.period === "morning")?.excessSeconds, 480 + 540)
  })

  it("el net de seguimiento no cambia: aggregateMemberDeliveries == capa compartida", () => {
    const rows = goldenDayRows()
    const stats = aggregateMemberDeliveries(rows, undefined, SUPABASE_TOLERANCE)
    const timeline = buildDayTimeline(rows, { date: DATE, intraToleranceSeconds: SUPABASE_TOLERANCE })
    const shared = summarizeBacheTotals({
      baches: timeline.gaps
        .filter((gap) => gap.seconds >= BACHE_MIN_SECONDS)
        .map((gap) => ({ seconds: gap.seconds })),
      excessByPeriod: [],
      justifiedExcessSeconds: 0,
    })
    assert.equal(stats.baches, shared.bacheSeconds)
    assert.equal(stats.baches, 15 * 60)
  })
})

// ---------------------------------------------------------------------------
// Aserción de fuente (R6): la matemática local no puede reaparecer
// ---------------------------------------------------------------------------

function readServiceSource(relativePath: string): string {
  return readFileSync(fileURLToPath(new URL(`../${relativePath}`, import.meta.url)), "utf8")
}

const CONSUMERS = ["lib/services/baches-overview.ts", "lib/services/seguimiento.ts"]

const FORBIDDEN_LOCAL_MATH: Array<{ name: string; pattern: RegExp }> = [
  { name: "residualSeconds", pattern: /residualSeconds/ },
  { name: "bacheNetSeconds", pattern: /bacheNetSeconds/ },
  { name: "clamp inline del exceso", pattern: /Math\.max\(0,\s*excessSeconds\s*-\s*justifiedExcessSeconds\)/ },
]

describe("unicidad — aserción de fuente", () => {
  for (const consumer of CONSUMERS) {
    it(`${consumer} consume la capa compartida`, () => {
      const source = readServiceSource(consumer)
      assert.match(source, /@\/lib\/domain\/bache-summary/, "debe importar la capa compartida")
      assert.match(source, /summarizeBacheTotals/, "debe usar el net canónico")
    })

    it(`${consumer} no reimplementa la matemática local del neto`, () => {
      const source = readServiceSource(consumer)
      for (const forbidden of FORBIDDEN_LOCAL_MATH) {
        assert.doesNotMatch(source, forbidden.pattern, `patrón local prohibido: ${forbidden.name}`)
      }
    })
  }
})
