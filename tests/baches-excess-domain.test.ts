/**
 * Motor puro de exceso por período (rework-baches Fase 3, R2–R5 + O2; Fase 4
 * T4.2: gate por hueco + paridad de partición).
 *
 * Cubre: clasificación por pieza (regla dura de cero doble conteo), acumulación
 * por período con tope de 1 h, partición en límites de período y en pausas
 * (break fijo y almuerzo), el gate por hueco (un bache aporta 0 exceso), la
 * PARIDAD del walk de pausas con el splitter canónico de seguimiento y el
 * clamp de justificación. Sin BD: dominio puro.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  accumulateExcessByPeriod,
  accumulateGapExcessByPeriod,
  classifyPieceSeconds,
  clampedExcessJustificationSeconds,
  EXCESS_CAP_SEC,
  EXCESS_PERIOD_LABEL,
  EXCESS_PERIODS_SEC,
  excessPeriodOfSecondsOfDay,
  netRangesAfterPausesSec,
  BACHE_MIN_SECONDS,
  type ExcessPiece,
} from "@/lib/domain/baches"
import { msToArtDaySeconds, splitGapByWindows } from "@/lib/domain/seguimiento"

const H = 3600
const M = 60
const at = (hours: number, minutes: number): number => hours * H + minutes * M

/** `count` piezas consecutivas de `pieceSeconds` desde `startSec`. */
function piecesFrom(startSec: number, pieceSeconds: number, count: number): ExcessPiece[] {
  return Array.from({ length: count }, (_, i) => ({
    fromSec: startSec + i * pieceSeconds,
    toSec: startSec + (i + 1) * pieceSeconds,
  }))
}

const bucketOf = (buckets: ReturnType<typeof accumulateExcessByPeriod>, period: "morning" | "afternoon"): number =>
  buckets.find((bucket) => bucket.period === period)?.excessSeconds ?? 0

describe("classifyPieceSeconds — regla dura (R3/R4)", () => {
  it(">= 600 s es bache (0 exceso), < 600 y > tolerancia es exceso, el resto ignorado", () => {
    assert.equal(BACHE_MIN_SECONDS, 600)
    assert.equal(classifyPieceSeconds(600, 60), "bache")
    assert.equal(classifyPieceSeconds(601, 60), "bache")
    assert.equal(classifyPieceSeconds(720, 60), "bache")
    assert.equal(classifyPieceSeconds(540, 60), "excess")
    assert.equal(classifyPieceSeconds(599, 60), "excess")
    assert.equal(classifyPieceSeconds(61, 60), "excess")
    assert.equal(classifyPieceSeconds(60, 60), "ignored")
    assert.equal(classifyPieceSeconds(30, 60), "ignored")
    assert.equal(classifyPieceSeconds(0, 60), "ignored")
    assert.equal(classifyPieceSeconds(-5, 60), "ignored")
    assert.equal(classifyPieceSeconds(Number.NaN, 60), "ignored")
  })
})

describe("accumulateExcessByPeriod — tope, períodos y cero doble conteo (R2/R4)", () => {
  it("caso canónico: 10 piezas de 9 min en la mañana, tolerancia 1 min → 60 min (tope)", () => {
    const buckets = accumulateExcessByPeriod(piecesFrom(at(9, 15), 540, 10), 60)
    // Crudo = 10 × (540 − 60) = 4800 s (80 min); el bucket se capea a 1 h.
    assert.equal(bucketOf(buckets, "morning"), EXCESS_CAP_SEC)
    assert.equal(bucketOf(buckets, "morning"), 3600)
    assert.equal(bucketOf(buckets, "afternoon"), 0)
  })

  it("las mismas piezas repartidas entre períodos: 40 min + 40 min (tope no alcanzado)", () => {
    const morning = piecesFrom(at(9, 15), 540, 5)
    // 14:05 (no 14:00): la gracia del almuerzo llega hasta 14:05 y ese tramo es pausa.
    const afternoon = piecesFrom(at(14, 5), 540, 5)
    const buckets = accumulateExcessByPeriod([...morning, ...afternoon], 60)
    assert.equal(bucketOf(buckets, "morning"), 2400)
    assert.equal(bucketOf(buckets, "afternoon"), 2400)
  })

  it("tope alcanzado sin carry-over: una pieza más no mueve el bucket ni pasa a la tarde", () => {
    const saturated = accumulateExcessByPeriod(piecesFrom(at(9, 15), 540, 10), 60)
    const withExtra = accumulateExcessByPeriod(piecesFrom(at(9, 15), 540, 11), 60)
    assert.equal(bucketOf(withExtra, "morning"), 3600)
    assert.equal(bucketOf(withExtra, "afternoon"), 0)
    assert.deepEqual(withExtra, saturated)
  })

  it("un bucket por llamada (una por tarea): dos tareas acumulan por separado", () => {
    const taskA = accumulateExcessByPeriod(piecesFrom(at(9, 15), 540, 10), 60)
    const taskB = accumulateExcessByPeriod(piecesFrom(at(9, 15), 540, 10), 60)
    assert.equal(bucketOf(taskA, "morning"), 3600)
    assert.equal(bucketOf(taskB, "morning"), 3600)
  })

  it("aporte parcial y cero (R3)", () => {
    const partial = accumulateExcessByPeriod([{ fromSec: at(9, 15), toSec: at(9, 16) + 30 }], 60)
    assert.equal(bucketOf(partial, "morning"), 30)
    const zero = accumulateExcessByPeriod([{ fromSec: at(9, 15), toSec: at(9, 15) + 30 }], 60)
    assert.equal(bucketOf(zero, "morning"), 0)
  })

  it("9 min aporta SOLO exceso; 10 min aporta SOLO bache (cero doble conteo)", () => {
    const nine = accumulateExcessByPeriod([{ fromSec: at(9, 15), toSec: at(9, 24) }], 60)
    assert.equal(bucketOf(nine, "morning"), 480)
    const ten = accumulateExcessByPeriod([{ fromSec: at(9, 15), toSec: at(9, 25) }], 60)
    assert.equal(bucketOf(ten, "morning"), 0)
    const twelve = accumulateExcessByPeriod([{ fromSec: at(9, 15), toSec: at(9, 27) }], 60)
    assert.equal(bucketOf(twelve, "morning"), 0)
  })

  it("día mixto sin doble conteo: 9 min (exceso 8) + 12 min (bache)", () => {
    const buckets = accumulateExcessByPeriod(
      [
        { fromSec: at(9, 15), toSec: at(9, 24) },
        { fromSec: at(9, 30), toSec: at(9, 42) },
      ],
      60,
    )
    assert.equal(bucketOf(buckets, "morning"), 480)
    assert.equal(classifyPieceSeconds(540, 60), "excess")
    assert.equal(classifyPieceSeconds(720, 60), "bache")
  })
})

describe("accumulateExcessByPeriod — partición por límites y pausas (R5)", () => {
  it("cruce del inicio del período: 09:10→09:20 → 4 min (solo 09:15–09:20)", () => {
    const buckets = accumulateExcessByPeriod([{ fromSec: at(9, 10), toSec: at(9, 20) }], 60)
    assert.equal(bucketOf(buckets, "morning"), 240)
    assert.equal(bucketOf(buckets, "afternoon"), 0)
  })

  it("cruce de break fijo: 10:50→11:30 parte en 10:50–11:00 y 11:15–11:30 (pausa descartada)", () => {
    const buckets = accumulateExcessByPeriod([{ fromSec: at(10, 50), toSec: at(11, 30) }], 60)
    // Ambas piezas netas son de exactamente 10 min → bache → 0 exceso.
    assert.equal(bucketOf(buckets, "morning"), 0)
  })

  it("break fijo con piezas cortas: 10:55→11:20 → 2×4 min (11:00–11:15 no aporta)", () => {
    const buckets = accumulateExcessByPeriod([{ fromSec: at(10, 55), toSec: at(11, 20) }], 60)
    assert.equal(bucketOf(buckets, "morning"), 240 + 240)
  })

  it("cruce de almuerzo: 12:50→14:10 → mañana 4 min + tarde 4 min", () => {
    const buckets = accumulateExcessByPeriod([{ fromSec: at(12, 50), toSec: at(14, 10) }], 60)
    assert.equal(bucketOf(buckets, "morning"), 240)
    assert.equal(bucketOf(buckets, "afternoon"), 240)
  })

  it("cruce de almuerzo con pieza tarde ≥10 min: 12:50→14:20 → mañana 4 min, tarde 0 (bache)", () => {
    const buckets = accumulateExcessByPeriod([{ fromSec: at(12, 50), toSec: at(14, 20) }], 60)
    assert.equal(bucketOf(buckets, "morning"), 240)
    assert.equal(bucketOf(buckets, "afternoon"), 0)
  })

  it("tiempo fuera de ambos períodos no aporta exceso", () => {
    const before = accumulateExcessByPeriod([{ fromSec: at(8, 0), toSec: at(8, 30) }], 60)
    assert.deepEqual(before, [
      { period: "morning", excessSeconds: 0 },
      { period: "afternoon", excessSeconds: 0 },
    ])
    const after = accumulateExcessByPeriod([{ fromSec: at(17, 30), toSec: at(18, 0) }], 60)
    assert.deepEqual(after, [
      { period: "morning", excessSeconds: 0 },
      { period: "afternoon", excessSeconds: 0 },
    ])
  })
})

describe("clampedExcessJustificationSeconds (O2) y helpers de período", () => {
  it("min(wall, bucket): el tope de 1 h limita la justificación", () => {
    assert.equal(clampedExcessJustificationSeconds(90, EXCESS_CAP_SEC), 3600)
    assert.equal(clampedExcessJustificationSeconds(30, EXCESS_CAP_SEC), 1800)
    assert.equal(clampedExcessJustificationSeconds(60, 1200), 1200)
    assert.equal(clampedExcessJustificationSeconds(-5, EXCESS_CAP_SEC), 0)
    assert.equal(clampedExcessJustificationSeconds(Number.NaN, EXCESS_CAP_SEC), 0)
  })

  it("EXCESS_PERIODS_SEC y labels cubren mañana 09:15–13:00 y tarde 14:00–17:00", () => {
    assert.deepEqual(
      EXCESS_PERIODS_SEC.map((period) => [period.period, period.startSec, period.endSec]),
      [
        ["morning", at(9, 15), at(13, 0)],
        ["afternoon", at(14, 0), at(17, 0)],
      ],
    )
    assert.equal(EXCESS_PERIOD_LABEL.morning, "Mañana (09:15–13:00)")
    assert.equal(EXCESS_PERIOD_LABEL.afternoon, "Tarde (14:00–17:00)")
  })

  it("excessPeriodOfSecondsOfDay resuelve el período de un instante (borde final exclusivo)", () => {
    assert.equal(excessPeriodOfSecondsOfDay(at(9, 14)), null)
    assert.equal(excessPeriodOfSecondsOfDay(at(9, 15)), "morning")
    assert.equal(excessPeriodOfSecondsOfDay(at(12, 59)), "morning")
    assert.equal(excessPeriodOfSecondsOfDay(at(13, 0)), null)
    assert.equal(excessPeriodOfSecondsOfDay(at(14, 0)), "afternoon")
    assert.equal(excessPeriodOfSecondsOfDay(at(16, 59)), "afternoon")
    assert.equal(excessPeriodOfSecondsOfDay(at(17, 0)), null)
  })
})

describe("accumulateGapExcessByPeriod — gate por hueco, cero doble conteo (R4.2/R4.3)", () => {
  it("un hueco que ES bache (net ≥ 10 min) aporta 0 exceso aunque sus tramos sean cortos", () => {
    // 12:50→14:10 netos = 5 + 5 min = 10 min = 600 s: el overview lo cuenta
    // como bache. Sus tramos NO se re-cuentan como exceso (regla dura R4.3).
    const buckets = accumulateGapExcessByPeriod(
      [
        {
          netSeconds: 600,
          ranges: [
            { fromSec: at(12, 50), toSec: at(12, 55) },
            { fromSec: at(14, 5), toSec: at(14, 10) },
          ],
        },
      ],
      60,
    )
    assert.deepEqual(buckets, [
      { period: "morning", excessSeconds: 0 },
      { period: "afternoon", excessSeconds: 0 },
    ])
  })

  it("caso canónico: 10 huecos de 9 min, tolerancia 1 min → 60 min (tope; 80 min crudo)", () => {
    const gaps = piecesFrom(at(9, 15), 540, 10).map((piece) => ({ netSeconds: 540, ranges: [piece] }))
    assert.equal(bucketOf(accumulateGapExcessByPeriod(gaps, 60), "morning"), EXCESS_CAP_SEC)
    // El tope tapa el crudo: 10 × (540 − 60) = 4800 s = 80 min. Con 5 huecos el
    // bucket queda a mitad de camino (2400 s), lo que confirma la escala lineal
    // del crudo y que el tope es lo único que recorta.
    assert.equal(bucketOf(accumulateGapExcessByPeriod(gaps.slice(0, 5), 60), "morning"), 2400)
    assert.equal(bucketOf(accumulateGapExcessByPeriod(gaps, 60), "afternoon"), 0)
  })

  it("día mixto: el hueco de 9 min aporta 8 min de exceso; el de 12 min aporta 0 (bache)", () => {
    const buckets = accumulateGapExcessByPeriod(
      [
        { netSeconds: 540, ranges: [{ fromSec: at(9, 15), toSec: at(9, 24) }] },
        { netSeconds: 720, ranges: [{ fromSec: at(9, 30), toSec: at(9, 42) }] },
      ],
      60,
    )
    assert.equal(bucketOf(buckets, "morning"), 480)
  })

  it("hueco sin tramos (todo pausa o reunión) o neto inválido aporta 0", () => {
    assert.equal(bucketOf(accumulateGapExcessByPeriod([{ netSeconds: 300, ranges: [] }], 60), "morning"), 0)
    const invalidNet = accumulateGapExcessByPeriod(
      [{ netSeconds: Number.NaN, ranges: [{ fromSec: at(9, 15), toSec: at(9, 24) }] }],
      60,
    )
    assert.equal(bucketOf(invalidNet, "morning"), 0)
  })
})

describe("paridad de partición — exceso (baches.ts) vs splitter canónico (seguimiento.ts)", () => {
  /** Medianoche ART del día de prueba en ms UTC (ART = UTC−3 fijo). */
  const DAY_MIDNIGHT_MS = Date.UTC(2026, 7, 25, 3, 0, 0)

  /** Tramos del splitter canónico, en segundos del día ART (unidad del exceso). */
  function splitterRanges(fromSec: number, toSec: number): ExcessPiece[] {
    return splitGapByWindows(DAY_MIDNIGHT_MS + fromSec * 1000, DAY_MIDNIGHT_MS + toSec * 1000).pieces.map((piece) => ({
      fromSec: msToArtDaySeconds(piece.startMs),
      toSec: msToArtDaySeconds(piece.endMs),
    }))
  }

  const totalSeconds = (ranges: ReadonlyArray<{ startSec: number; endSec: number }>): number =>
    ranges.reduce((sum, range) => sum + (range.endSec - range.startSec), 0)

  const CASES: Array<{ label: string; fromSec: number; toSec: number }> = [
    { label: "cruce de break fijo 10:50→11:30", fromSec: at(10, 50), toSec: at(11, 30) },
    { label: "break fijo con piezas cortas 10:55→11:20", fromSec: at(10, 55), toSec: at(11, 20) },
    { label: "cruce de almuerzo 12:50→14:20", fromSec: at(12, 50), toSec: at(14, 20) },
    { label: "cruce de almuerzo con tramos cortos 12:50→14:10", fromSec: at(12, 50), toSec: at(14, 10) },
    { label: "cruce del inicio del período 09:10→09:20", fromSec: at(9, 10), toSec: at(9, 20) },
    { label: "cruce del fin de período + almuerzo 12:50→13:10", fromSec: at(12, 50), toSec: at(13, 10) },
    { label: "break de la tarde 16:00→16:30", fromSec: at(16, 0), toSec: at(16, 30) },
    { label: "jornada completa 08:00→18:00", fromSec: at(8, 0), toSec: at(18, 0) },
    { label: "sin pausas 09:00→09:09", fromSec: at(9, 0), toSec: at(9, 9) },
    { label: "micro hueco 09:00→09:00:01", fromSec: at(9, 0), toSec: at(9, 0) + 1 },
    { label: "borde exacto del almuerzo 12:55→14:05 (todo pausa)", fromSec: at(12, 55), toSec: at(14, 5) },
  ]

  for (const testCase of CASES) {
    it(`mismos tramos y segundos: ${testCase.label}`, () => {
      const excessRanges = netRangesAfterPausesSec(testCase.fromSec, testCase.toSec)
      const splitter = splitterRanges(testCase.fromSec, testCase.toSec)
      assert.deepEqual(
        excessRanges.map((range) => [range.startSec, range.endSec]),
        splitter.map((piece) => [piece.fromSec, piece.toSec]),
      )
      assert.equal(
        totalSeconds(excessRanges),
        splitter.reduce((sum, piece) => sum + (piece.toSec - piece.fromSec), 0),
      )
    })
  }

  it("cruce de break 10:50→11:30 = 25 min netos (pausa 11:00–11:15 descartada)", () => {
    const ranges = netRangesAfterPausesSec(at(10, 50), at(11, 30))
    assert.deepEqual(ranges, [
      { startSec: at(10, 50), endSec: at(11, 0) },
      { startSec: at(11, 15), endSec: at(11, 30) },
    ])
    assert.equal(totalSeconds(ranges), 25 * 60)
  })

  it("los buckets de exceso son idénticos con ambas particiones", () => {
    for (const testCase of CASES) {
      const viaDomain = accumulateExcessByPeriod([{ fromSec: testCase.fromSec, toSec: testCase.toSec }], 60)
      const viaSplitter = accumulateExcessByPeriod(splitterRanges(testCase.fromSec, testCase.toSec), 60)
      assert.deepEqual(viaSplitter, viaDomain, testCase.label)
    }
  })
})
