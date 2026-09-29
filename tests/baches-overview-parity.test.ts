/**
 * Paridad de la extracción del net canónico (seguimiento-baches-consistency
 * T2 — R6/R7, 2026-09-24).
 *
 * La matemática inline del neto que vivía en `baches-overview.ts`
 * (`residualSeconds`/`bacheNetSeconds`, minutos-aware) se movió a
 * `@/lib/domain/bache-summary`. Este test la BLINDA:
 *
 * 1. `legacyTotals` es la copia LITERAL del cálculo previo (pre-extracción) —
 *    para cada fixture debe devolver EXACTAMENTE lo mismo que
 *    `summarizeBacheTotals` (la extracción es neutra).
 * 2. Los números dorados del overview (ruta de producción pura, sin BD) no
 *    cambian: fixture de hopping A→B→A (cobertura) y fixture del self.
 *
 * Offline: node:test puro, sin BD.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { summarizeBacheTotals } from "@/lib/domain/bache-summary"
import {
  aggregateBachesOverview,
  type BacheCelulaGroup,
  type BacheItem,
  type SupabaseBacheEntry,
} from "@/lib/services/baches-overview"

const BACHE_MIN_SECONDS = 600
const DATE = "2026-08-25"

type CountableWindow = { seconds: number; justifiedSeconds?: number; justified?: boolean }

/**
 * Copia LITERAL de la matemática previa del task entry del overview
 * (`baches-overview.ts` antes de la extracción). No se toca: es el oráculo.
 */
function legacyTotals(
  windows: CountableWindow[],
  excessByPeriod: Array<{ seconds: number }>,
  justifiedExcessSeconds: number,
) {
  const bacheSeconds = windows.reduce((sum, bache) => sum + bache.seconds, 0)
  const justifiedSeconds = windows.reduce(
    (sum, bache) => sum + Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0)),
    0,
  )
  const isFull = (bache: CountableWindow): boolean => {
    if (!bache.justified) return false
    const covered = Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0))
    return covered >= bache.seconds
  }
  const justifiedCount = windows.reduce((sum, bache) => sum + (isFull(bache) ? 1 : 0), 0)
  const partialCount = windows.reduce((sum, bache) => sum + (bache.justified && !isFull(bache) ? 1 : 0), 0)
  const residualSeconds = (bache: CountableWindow): number => {
    const justified = Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0))
    return Math.max(0, bache.seconds - justified)
  }
  const countedResiduals = windows.map((bache) => residualSeconds(bache)).filter((s) => s >= BACHE_MIN_SECONDS)
  const bacheNetSeconds = countedResiduals.reduce((sum, seconds) => sum + seconds, 0)
  const excessSeconds = excessByPeriod.reduce((sum, bucket) => sum + bucket.seconds, 0)
  return {
    bacheSeconds,
    excessSeconds,
    justifiedSeconds,
    justifiedExcessSeconds,
    netSeconds: bacheNetSeconds + Math.max(0, excessSeconds - justifiedExcessSeconds),
    bacheCount: windows.length,
    justifiedCount,
    partialCount,
    netCount: countedResiduals.length,
  }
}

type Fixture = {
  name: string
  windows: CountableWindow[]
  excess: Array<{ seconds: number }>
  justifiedExcess: number
}

const PARITY_FIXTURES: Fixture[] = [
  {
    name: "sin justificar: el neto es la suma de los baches",
    windows: [{ seconds: 1500 }, { seconds: 600 }],
    excess: [],
    justifiedExcess: 0,
  },
  {
    name: "full justificado: sale del conteo y del neto",
    windows: [{ seconds: 1500, justified: true, justifiedSeconds: 1500 }],
    excess: [],
    justifiedExcess: 0,
  },
  {
    name: "parcial minutes-aware: el residuo ≥ piso cuenta",
    windows: [{ seconds: 1500, justified: true, justifiedSeconds: 900 }],
    excess: [],
    justifiedExcess: 0,
  },
  {
    name: "parcial con residuo < piso: no cuenta ni suma",
    windows: [{ seconds: 1000, justified: true, justifiedSeconds: 500 }],
    excess: [],
    justifiedExcess: 0,
  },
  {
    name: "legacy sin justifiedSeconds: el boolean cubre full",
    windows: [{ seconds: 900, justified: true }],
    excess: [],
    justifiedExcess: 0,
  },
  {
    name: "exceso solo: entra al neto",
    windows: [],
    excess: [{ seconds: 3600 }],
    justifiedExcess: 0,
  },
  {
    name: "exceso justificado: descuenta el neto",
    windows: [],
    excess: [{ seconds: 2400 }],
    justifiedExcess: 1500,
  },
  {
    name: "exceso justificado de más: clamp ≥ 0",
    windows: [],
    excess: [{ seconds: 3600 }],
    justifiedExcess: 4200,
  },
  {
    name: "mixto bache + exceso justificado",
    windows: [{ seconds: 1200 }],
    excess: [{ seconds: 2400 }],
    justifiedExcess: 1500,
  },
]

describe("paridad before/after — summarizeBacheTotals == matemática inline previa", () => {
  for (const fixture of PARITY_FIXTURES) {
    it(fixture.name, () => {
      const shared = summarizeBacheTotals({
        baches: fixture.windows,
        excessByPeriod: fixture.excess,
        justifiedExcessSeconds: fixture.justifiedExcess,
      })
      assert.deepEqual(shared, legacyTotals(fixture.windows, fixture.excess, fixture.justifiedExcess))
    })
  }
})

// ---------------------------------------------------------------------------
// Números dorados del overview (ruta de producción pura, sin BD)
// ---------------------------------------------------------------------------

function bache(date: string, from: string, to: string, seconds: number): BacheItem {
  return { date, from, to, seconds, justified: false, justificationMotive: null }
}

function cov(date: string, fromH: number, fromM: number, toH: number, toM: number) {
  return { date, startSec: fromH * 3600 + fromM * 60, endSec: toH * 3600 + toM * 60 }
}

function supaEntry(
  personKey: string,
  taskId: string,
  baches: BacheItem[],
  coverage: Array<{ date: string; startSec: number; endSec: number }>,
): SupabaseBacheEntry {
  return { personKey, displayName: personKey, celula: "Alfa", taskId, taskTitle: taskId, baches, coverage }
}

function pureOverview(supaEntries: SupabaseBacheEntry[]): BacheCelulaGroup[] {
  return aggregateBachesOverview({
    tasks: [{ id: "t1", title: "t1", maxGapToleranceSeconds: 120 }],
    members: [{ id: "m1", name: "m1", displayName: "m1", personId: "p1", celula: "Alfa" }],
    rowsByTask: new Map() as never,
    busy: new Map(),
    scopeCelulas: ["Alfa"],
    supabaseBaches: supaEntries,
  })
}

describe("números dorados del overview (extracción neutra)", () => {
  it("hopping A→B→A: el gap cubierto es switch y el self de B queda neto", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "09:05", "09:40", 35 * 60)], [cov(DATE, 9, 0, 9, 5), cov(DATE, 9, 40, 9, 45)]),
      supaEntry("p1", "supabase:b", [bache(DATE, "09:15", "09:35", 20 * 60)], [cov(DATE, 9, 15, 9, 35)]),
    ])
    const person = groups.flatMap((g) => g.persons).find((p) => p.key === "p1")
    assert.ok(person)
    // Solo el self de B (20 min); el gap de A viaja como switch (fuera de totales).
    assert.equal(person.bacheCount, 1)
    assert.equal(person.totalSeconds, 20 * 60)
    assert.equal(person.netSeconds, 20 * 60)
    assert.equal(person.netCount, 1)
    assert.equal(person.justifiedSeconds, 0)
    assert.equal(person.excessSeconds, 0)
    assert.equal(person.switchCount, 1)
    assert.equal(person.switchSeconds, 35 * 60)
  })

  it("dos baches sin cobertura: el neto suma ambos (1500 + 600)", () => {
    const groups = pureOverview([
      supaEntry("p1", "supabase:a", [bache(DATE, "09:00", "09:25", 25 * 60), bache(DATE, "10:00", "10:10", 10 * 60)], []),
    ])
    const person = groups.flatMap((g) => g.persons).find((p) => p.key === "p1")
    assert.ok(person)
    assert.equal(person.bacheCount, 2)
    assert.equal(person.totalSeconds, 35 * 60)
    assert.equal(person.netSeconds, 35 * 60)
    assert.equal(person.netCount, 2)
    // El mismo input por la capa compartida da idénticos totales.
    const shared = summarizeBacheTotals({
      baches: [{ seconds: 25 * 60 }, { seconds: 10 * 60 }],
      excessByPeriod: [],
      justifiedExcessSeconds: 0,
    })
    assert.equal(shared.bacheSeconds, person.totalSeconds)
    assert.equal(shared.netSeconds, person.netSeconds)
    assert.equal(shared.netCount, person.netCount)
    assert.equal(shared.bacheCount, person.bacheCount)
  })
})
