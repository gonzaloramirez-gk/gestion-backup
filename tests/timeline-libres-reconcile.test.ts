/**
 * Header vs modal del timeline (fix 2026-09-24, rama `rework-baches`):
 *
 * Caso reportado (Santiago Salinas): el header decía "2 h 16 min libres ·
 * 19 pausas (16 excesos · 3 baches)" mientras el modal listaba baches por
 * 25′ + 15′ + 11′ = 51′ y buckets de exceso por 14′ + 26′ = 40′. Cuenta del
 * usuario: 51 + 40 = 91 ≈ 1 h 31 contra 2 h 16 del header — faltaban 45 min
 * sin listar en ningún lado.
 *
 * Diagnóstico (término por término, ver `docs/architecture.md`):
 * - "libres" suma DURACIONES COMPLETAS de excesos + baches (`counted.seconds`).
 * - Los buckets del modal suman NETO (pieza − tolerancia) y solo en período.
 * - Los 45 min = descuento por tolerancia (13 excesos en período × 120 s =
 *   1560 s = 26 min, visible por fila como "X − 2 min tol. = Z" pero sin total)
 *   + excesos fuera de período (3 gaps × 1140 s = 19 min, no listados en
 *   ningún lado: el header contaba 16 excesos y el audit mostraba 13).
 * - Micros bajo tolerancia y cubiertos: excluidos de ambos (no son la causa).
 *
 * Fix: el header muestra el desglose en 4 términos exactos a nivel segundos
 * (`libresBreakdownParts`) y el audit lista TODO lo contado (sección fuera de
 * período + filas de aporte ~0). Este test fija la identidad:
 * `libres == baches + exceso neto + fuera de período + tolerancia`, con los
 * números del reporte (8160 s = 2 h 16; 3060 + 2400 + 1140 + 1560).
 *
 * Puro, sin DB: `countCountedPauses` + `groupTimelineGapsByExcessBucket`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  countCountedPauses,
  formatBacheMinutes,
  libresBreakdownParts,
} from "@/lib/domain/baches"
import {
  excessBucketFormKey,
  excessOutsidePeriodKey,
  groupTimelineGapsByExcessBucket,
} from "@/components/feature/baches/excess-by-period"

const DAY = "2026-09-24"
const TOL = 120
// ART = UTC−3 fijo: los horarios ART del reporte se escriben en Z (+3 h).

/** Baches del modal: 12:49→14:24 (25′), 16:17→16:32 (15′), 14:51→15:02 (11′). */
const BACHES = [
  { seconds: 1500, period: "morning" as const },
  { seconds: 900, period: "morning" as const },
  { seconds: 660, period: "afternoon" as const },
]
/** 6 excesos de mañana (neto 840 s = 14′) con sus ISOs ART→Z. */
const MORNING_FULLS = [300, 300, 260, 240, 240, 220]
const MORNING_ISOS: Array<[string, string]> = [
  ["2026-09-24T13:00:00.000Z", "2026-09-24T13:05:00.000Z"],
  ["2026-09-24T13:10:00.000Z", "2026-09-24T13:15:00.000Z"],
  ["2026-09-24T13:20:00.000Z", "2026-09-24T13:24:20.000Z"],
  ["2026-09-24T13:30:00.000Z", "2026-09-24T13:34:00.000Z"],
  ["2026-09-24T13:40:00.000Z", "2026-09-24T13:44:00.000Z"],
  ["2026-09-24T13:50:00.000Z", "2026-09-24T13:53:40.000Z"],
]
/** 7 excesos de tarde (neto 1560 s = 26′). */
const AFTERNOON_FULLS = [420, 400, 360, 340, 320, 300, 260]
const AFTERNOON_ISOS: Array<[string, string]> = [
  ["2026-09-24T18:00:00.000Z", "2026-09-24T18:07:00.000Z"],
  ["2026-09-24T18:10:00.000Z", "2026-09-24T18:16:40.000Z"],
  ["2026-09-24T18:20:00.000Z", "2026-09-24T18:26:00.000Z"],
  ["2026-09-24T18:30:00.000Z", "2026-09-24T18:35:40.000Z"],
  ["2026-09-24T18:40:00.000Z", "2026-09-24T18:45:20.000Z"],
  ["2026-09-24T18:50:00.000Z", "2026-09-24T18:55:00.000Z"],
  ["2026-09-24T19:00:00.000Z", "2026-09-24T19:04:20.000Z"],
]
/** 3 excesos fuera de período (08:10, 13:30, 17:20 ART): 1140 s = 19 min. */
const OFF_FULLS = [420, 380, 340]
const OFF_ISOS: Array<[string, string]> = [
  ["2026-09-24T11:10:00.000Z", "2026-09-24T11:17:00.000Z"],
  ["2026-09-24T16:30:00.000Z", "2026-09-24T16:36:20.000Z"],
  ["2026-09-24T20:20:00.000Z", "2026-09-24T20:25:40.000Z"],
]

function countedInputs() {
  return [
    ...BACHES.map((b) => ({ seconds: b.seconds, period: b.period })),
    ...MORNING_FULLS.map((seconds) => ({ seconds, period: "morning" as const })),
    ...AFTERNOON_FULLS.map((seconds) => ({ seconds, period: "afternoon" as const })),
    ...OFF_FULLS.map((seconds) => ({ seconds, period: null })),
    { seconds: 60, period: "morning" as const }, // micro → fuera
    { seconds: 120, period: "morning" as const }, // borde == tol → fuera
    { seconds: 300, period: "morning" as const, covered: true }, // switch → fuera
  ]
}

function timelineGaps() {
  const iso = (pairs: Array<[string, string]>, fulls: number[]) =>
    pairs.map(([fromIso, toIso], i) => ({ fromIso, toIso, seconds: fulls[i]! }))
  return [
    ...iso(MORNING_ISOS, MORNING_FULLS),
    ...iso(AFTERNOON_ISOS, AFTERNOON_FULLS),
    ...iso(OFF_ISOS, OFF_FULLS),
    { fromIso: "2026-09-24T13:05:00.000Z", toIso: "2026-09-24T13:06:00.000Z", seconds: 60 },
    {
      fromIso: "2026-09-24T13:06:00.000Z",
      toIso: "2026-09-24T13:11:00.000Z",
      seconds: 300,
      coveredByInitiative: ["Otra"],
    },
  ]
}

describe("caso reportado: header 2 h 16 libres == detalle reconstruible", () => {
  it("counted.seconds = 8160 (2 h 16) con el conteo del reporte (19 · 16 + 3)", () => {
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.equal(counted.seconds, 8160)
    assert.equal(formatBacheMinutes(counted.seconds), "2 h 16 min")
    assert.equal(counted.count, 19)
    assert.equal(counted.excessCount, 16)
    assert.equal(counted.bacheCount, 3)
  })

  it("identidad a nivel segundos: libres = baches + neto + fuera + tolerancia", () => {
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.deepEqual(
      [counted.bacheSeconds, counted.excessNetSeconds, counted.offPeriodSeconds, counted.toleranceSeconds],
      [3060, 2400, 1140, 1560],
      "51 min baches + 40 min exceso neto + 19 min fuera + 26 min tolerancia",
    )
    assert.equal(
      counted.seconds,
      counted.bacheSeconds + counted.excessNetSeconds + counted.offPeriodSeconds + counted.toleranceSeconds,
    )
    assert.equal(counted.toleranceSeconds, 13 * TOL, "tolerancia exacta: excesos en período × tol")
  })

  it("el audit lista los 16 excesos: 6 + 7 en buckets y 3 fuera de período", () => {
    const byBucket = groupTimelineGapsByExcessBucket(timelineGaps(), DAY, TOL)
    const morning = byBucket.get(excessBucketFormKey(DAY, "morning"))!
    const afternoon = byBucket.get(excessBucketFormKey(DAY, "afternoon"))!
    const outside = byBucket.get(excessOutsidePeriodKey(DAY))!
    assert.equal(morning.length, 6)
    assert.equal(afternoon.length, 7)
    assert.equal(outside.length, 3)
    assert.equal(
      morning.reduce((s, g) => s + g.excessSeconds, 0),
      840,
      "Σ aportes mañana = bucket 14′",
    )
    assert.equal(
      afternoon.reduce((s, g) => s + g.excessSeconds, 0),
      1560,
      "Σ aportes tarde = bucket 26′",
    )
    assert.equal(
      outside.reduce((s, g) => s + g.seconds, 0),
      1140,
      "Σ crudas fuera de período = término del header",
    )
    assert.ok(outside.every((g) => g.outsidePeriod === true))
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.equal(
      morning.reduce((s, g) => s + g.seconds, 0) +
        afternoon.reduce((s, g) => s + g.seconds, 0) +
        outside.reduce((s, g) => s + g.seconds, 0),
      counted.excessNetSeconds + counted.toleranceSeconds + counted.offPeriodSeconds,
      "todo segundo de exceso del header está listado en el audit",
    )
  })

  it("libresBreakdownParts: los 4 términos del header con el copy exacto", () => {
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.deepEqual(libresBreakdownParts(counted), [
      "51 min baches",
      "40 min exceso",
      "19 min fuera de período",
      "26 min tolerancia",
    ])
  })

  it("libresBreakdownParts: sin términos > 0 no hay paréntesis", () => {
    assert.deepEqual(
      libresBreakdownParts({ bacheSeconds: 0, excessNetSeconds: 0, offPeriodSeconds: 0, toleranceSeconds: 0 }),
      [],
    )
    assert.deepEqual(
      libresBreakdownParts({ bacheSeconds: 600, excessNetSeconds: 0, offPeriodSeconds: 0, toleranceSeconds: 0 }),
      ["10 min baches"],
    )
  })
})
