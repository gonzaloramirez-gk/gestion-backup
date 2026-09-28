/**
 * Header vs modal del timeline (regla exacta 2026-09-24, rama `rework-baches`):
 *
 * Caso reportado (Santiago Salinas): el header decía "2 h 16 min libres ·
 * 19 pausas (16 excesos · 3 baches)" mientras el modal listaba baches por
 * 25′ + 15′ + 11′ = 51′ y buckets de exceso por 14′ + 26′ = 40′. Cuenta del
 * usuario: 51 + 40 = 91 ≈ 1 h 31 contra 2 h 16 del header — faltaban 45 min
 * sin listar en ningún lado.
 *
 * Diagnóstico (término por término, ver `docs/architecture.md`):
 * - "libres" sumaba DURACIONES COMPLETAS de excesos + baches.
 * - Los buckets del modal suman NETO (pieza − tolerancia) y solo en período.
 * - Los 45 min = descuento por tolerancia (13 excesos en período × 120 s =
 *   1560 s = 26 min, visible por fila como "X − 2 min tol. = Z" pero sumado al
 *   total) + excesos fuera de período en bruto (3 gaps × full = 19 min, con
 *   6 min de tolerancia adentro).
 *
 * Regla exacta del usuario (autoritativa, 2026-09-24): la tolerancia NUNCA
 * suma. El header vuelve a la forma CORTA y legible con el desglose en 3
 * términos NETOS exactos a nivel segundos (`libresBreakdownParts`) en el
 * tooltip del hover (`title`); el audit NUNCA lista filas de aporte 0 y los
 * excesos fuera de período van en su sección dedicada MOSTRANDO EL NETO.
 * Identidad nueva: `libres == baches + exceso neto + fuera de período
 * (neto)`, con los números del reporte (6240 s = 1 h 44; 3060 + 2400 + 780).
 *
 * Puro, sin DB: `countCountedPauses` + `groupTimelineGapsByExcessBucket`.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import {
  bacheMinutes,
  countCountedPauses,
  formatBacheMinutes,
  libresBreakdownParts,
} from "@/lib/domain/baches"
import { buildDayTimeline } from "@/lib/domain/seguimiento"
import { MemberTimeline } from "@/components/feature/seguimiento/member-timeline"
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
/** 3 excesos fuera de período (08:10, 13:30, 17:20 ART): neto 780 s = 13 min. */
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

describe("caso reportado: header neto == detalle reconstruible", () => {
  it("counted.seconds = 6240 (1 h 44) con el conteo del reporte (19 · 16 + 3)", () => {
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.equal(counted.seconds, 6240)
    assert.equal(formatBacheMinutes(counted.seconds), "1 h 44 min")
    assert.equal(counted.count, 19)
    assert.equal(counted.excessCount, 16)
    assert.equal(counted.bacheCount, 3)
  })

  it("identidad a nivel segundos: libres = baches + neto + fuera (neto, sin tolerancia)", () => {
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.deepEqual(
      [counted.bacheSeconds, counted.excessNetSeconds, counted.offPeriodSeconds],
      [3060, 2400, 780],
      "51 min baches + 40 min exceso neto + 13 min fuera (neto)",
    )
    assert.equal(
      counted.seconds,
      counted.bacheSeconds + counted.excessNetSeconds + counted.offPeriodSeconds,
    )
  })

  it("el audit lista los 16 excesos: 6 + 7 en buckets y 3 fuera de período (neto)", () => {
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
      outside.reduce((s, g) => s + g.excessSeconds, 0),
      780,
      "Σ netos fuera de período = término del header (13 min)",
    )
    assert.ok(outside.every((g) => g.outsidePeriod === true))
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.equal(
      morning.reduce((s, g) => s + g.excessSeconds, 0) +
        afternoon.reduce((s, g) => s + g.excessSeconds, 0) +
        outside.reduce((s, g) => s + g.excessSeconds, 0),
      counted.excessNetSeconds + counted.offPeriodSeconds,
      "todo segundo de exceso del header está listado en el audit (en neto)",
    )
  })

  it("libresBreakdownParts: los 3 términos del header con el copy exacto", () => {
    const counted = countCountedPauses(countedInputs(), TOL)
    assert.deepEqual(libresBreakdownParts(counted), [
      "51 min baches",
      "40 min exceso",
      "13 min fuera de período",
    ])
  })

  it("libresBreakdownParts: sin términos > 0 no hay paréntesis", () => {
    assert.deepEqual(
      libresBreakdownParts({ bacheSeconds: 0, excessNetSeconds: 0, offPeriodSeconds: 0 }),
      [],
    )
    assert.deepEqual(
      libresBreakdownParts({ bacheSeconds: 600, excessNetSeconds: 0, offPeriodSeconds: 0 }),
      ["10 min baches"],
    )
  })
})

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST), día 2026-09-24. */
function artIso924(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 24, hour + 3, minute, second)).toISOString()
}

function delivery924(taskId: string, endH: number, endM: number, durationSeconds: number) {
  return {
    task_id: taskId,
    submitted_at: artIso924(endH, endM),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: "sch-a",
    initiative_name: "Iniciativa A",
  }
}

function headerHtml(rows: ReturnType<typeof delivery924>[]): string {
  const timeline = buildDayTimeline(rows)
  return renderToStaticMarkup(
    createElement(MemberTimeline, { timeline, artDate: DAY, toleranceSeconds: TOL }),
  )
}

describe("header corto y legible con desglose en segundo nivel (tooltip)", () => {
  it("bache solo: primera lectura corta, desglose en el title", () => {
    // t1 09:59–10:00, t2 10:19–10:20 → gap 10:00→10:19 = 19 min (bache).
    const html = headerHtml([delivery924("t1", 10, 0, 60), delivery924("t2", 10, 20, 60)])
    assert.match(html, /19 min libres · 1 pausa \(0 excesos · 1 bache\)/, "forma corta")
    assert.doesNotMatch(html, /libres \(/, "sin paréntesis de desglose en el texto visible")
    assert.match(html, /title="Desglose: 19 min bache/, "el desglose vive en el hover")
  })

  it("mixto exceso + bache: corto visible, 2 términos netos en el tooltip (sin tolerancia)", () => {
    // gap 09:30→09:39 = 9 min (exceso en período, neto 7) +
    // gap 09:40→10:29 = 49 min (bache) → 56 min libres, 2 pausas.
    const html = headerHtml([
      delivery924("t1", 9, 30, 60),
      delivery924("t2", 9, 40, 60),
      delivery924("t3", 10, 30, 60),
    ])
    assert.match(html, /56 min libres · 2 pausas \(1 exceso · 1 bache\)/, "forma corta en neto")
    assert.doesNotMatch(html, /libres \(/, "sin paréntesis de desglose en el texto visible")
    assert.match(
      html,
      /title="Desglose: 49 min baches \+ 7 min exceso/,
      "baches + exceso neto en el hover, sin término de tolerancia",
    )
    assert.doesNotMatch(html, /title="Desglose:[^"]*tolerancia/, "el desglose no lleva término de tolerancia")
  })
})

describe("audit sin aporte 0: minutos de display mandan, fuera de período intacto", () => {
  it("el agrupador excluye el aporte ~0 pero conserva bucket y fuera de período", () => {
    const byBucket = groupTimelineGapsByExcessBucket(
      [
        { fromIso: "2026-09-24T13:00:00.000Z", toIso: "2026-09-24T13:02:20.000Z", seconds: 140 }, // aporte 20 s → 0 min
        { fromIso: "2026-09-24T13:10:00.000Z", toIso: "2026-09-24T13:15:00.000Z", seconds: 300 }, // aporte 180 s → 3 min
        { fromIso: "2026-09-24T11:00:00.000Z", toIso: "2026-09-24T11:05:00.000Z", seconds: 300 }, // 08:00 ART, fuera
      ],
      DAY,
      TOL,
    )
    assert.deepEqual(
      byBucket.get(excessBucketFormKey(DAY, "morning"))!.map((gap) => gap.fromIso),
      ["2026-09-24T13:10:00.000Z"],
      "solo la fila con aporte visible",
    )
    assert.equal(byBucket.get(excessOutsidePeriodKey(DAY))!.length, 1, "fuera de período intacto")
  })

  it("reconciliación a nivel minutos: las filas visibles suman el total del bucket", () => {
    const morning = groupTimelineGapsByExcessBucket(
      [
        { fromIso: "2026-09-24T13:00:00.000Z", toIso: "2026-09-24T13:02:20.000Z", seconds: 140 }, // 20 s ocultos
        { fromIso: "2026-09-24T13:10:00.000Z", toIso: "2026-09-24T13:15:00.000Z", seconds: 300 }, // 180 s visibles
      ],
      DAY,
      TOL,
    ).get(excessBucketFormKey(DAY, "morning"))!
    const visibleSum = morning.reduce((sum, gap) => sum + gap.excessSeconds, 0)
    assert.equal(visibleSum, 180)
    // El bucket del server sumaría 200 s (180 + 20 ocultos): en minutos de
    // display es el mismo total (3 min), así que nada visible se pierde.
    assert.equal(bacheMinutes(visibleSum), bacheMinutes(200), "el total en minutos no se mueve")
  })
})
