/**
 * Modelo "bache overtime in-tarea" (2026-09-30): el span de UNA fila de
 * planilla NO es todo trabajo. La fila aporta `min(net, M)` de trabajo y su
 * remanente `net − M` viaja al stream canónico como intra (bache si `>= 600`,
 * cortito si no) — así, en la MISMA ventana, trabajo + intra = net.
 *
 * Re-ancla la decisión previa (2026-09-25: "el span de una fila es trabajo") al
 * modelo vigente. La extracción INTER (`buildGapDetails`) NO cambia: sigue sin
 * emitir el span propio de la fila como hueco entre-tareas.
 *
 * Puro y sin BD.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { buildGapDetails, gapBetweenRows } from "@/lib/services/task-sheets"
import { buildUnifiedDayTimeline } from "@/lib/domain/seguimiento"

const DAY = "2026-09-16"
const M = 180

type Row = {
  memberId: string
  date: string
  timestampStart: string
  timestampEnd: string
}

const row = (start: string, end: string, memberId = "m1"): Row => ({
  memberId,
  date: DAY,
  timestampStart: `${DAY} ${start}`,
  timestampEnd: `${DAY} ${end}`,
})

/** Filas reales de Martina Lapenta 2026-09-16 (ventana 14:06–14:51). */
const MARTINA_ROWS: Row[] = [
  row("14:06:00", "14:37:17"),
  row("14:37:32", "14:39:22"),
  row("14:39:39", "14:40:13"),
  row("14:40:29", "14:41:06"),
  row("14:41:24", "14:47:07"),
  row("14:47:25", "14:49:46"),
  row("14:49:57", "14:51:05"),
]

describe("el span de una fila no es todo trabajo: min(net, M) + intra (2026-09-30)", () => {
  it("buildGapDetails (INTER) sigue sin emitir el span propio de la fila", () => {
    // La extracción entre-tareas no cambia: los únicos huecos son los pares
    // consecutivos reales (< 10 min); la fila larga NO aparece como hueco.
    const details = buildGapDetails(MARTINA_ROWS as never, 0, new Map(), Infinity, 0)
    const allGaps = details.get("m1")?.get(DAY) ?? []
    const baches = allGaps.filter((gap) => gap.seconds >= 10 * 60)

    assert.equal(baches.length, 0, "ningún hueco INTER ≥10 min")
    assert.ok(
      !allGaps.some((gap) => gap.from === `${DAY} 14:06:00` && gap.to === `${DAY} 14:37:17`),
      "la fila larga no es un hueco entre-tareas",
    )
    for (let i = 1; i < MARTINA_ROWS.length; i++) {
      const seconds = gapBetweenRows(
        MARTINA_ROWS[i - 1].timestampEnd,
        MARTINA_ROWS[i].timestampStart,
        MARTINA_ROWS[i].timestampEnd,
      )
      assert.ok(seconds < 10 * 60, `hueco sub-umbral entre filas ${i - 1}/${i}: ${seconds}s`)
    }
  })

  it("la fila 14:06→14:37 (31', 1877 s netos) emite su BACHE intra y aporta 3' de trabajo", () => {
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [
        {
          taskId: "planilla-m6",
          taskTitle: "M6",
          windows: MARTINA_ROWS.map((r) => ({ start: r.timestampStart, end: r.timestampEnd })),
          maxToleranceSeconds: M,
        },
      ],
    })

    // 1877 − 180 = 1697 s de bache (>= 600) en el stream canónico.
    assert.equal(
      timeline.gaps.filter((gap) => gap.seconds >= 10 * 60).length,
      1,
      "el intra-bache de la fila larga aparece",
    )
    assert.ok(
      timeline.gaps.some((gap) => gap.seconds === 1697),
      "bache = net − M de la fila larga",
    )
    // La fila aporta min(net, M) = 180 s (no los 1877 s del span).
    const largeRowWork = 180
    const otherWork = 110 + 34 + 37 + 180 + 141 + 68
    assert.equal(timeline.totals.workSeconds, largeRowWork + otherWork)
    assert.equal(timeline.intervals.length, MARTINA_ROWS.length)
    assert.equal(timeline.totals.coveredGapSeconds ?? 0, 0)
    // No hay minutos faltantes: work + intra = net total del día.
    const intraSeconds = timeline.gaps
      .filter((gap) => gap.kind === "self")
      .reduce((sum, gap) => sum + gap.seconds, 0)
    assert.equal(timeline.totals.workSeconds + intraSeconds, 1877 + 110 + 34 + 37 + 343 + 141 + 68)
  })

  it("contraprueba: un hueco real ENTRE filas (14:24 → 14:37) sigue contando 13'", () => {
    const rows: Row[] = [row("14:06:00", "14:24:00"), row("14:37:00", "14:39:00")]

    const details = buildGapDetails(rows as never, 0, new Map(), Infinity, 0)
    const gaps = details.get("m1")?.get(DAY) ?? []

    assert.equal(gaps.length, 1)
    assert.equal(gaps[0].from, `${DAY} 14:24:00`)
    assert.equal(gaps[0].to, `${DAY} 14:37:00`)
    assert.equal(gaps[0].seconds, 13 * 60)
  })
})

describe("caso lote: el gap finish→finish (INTER) sigue siendo bache", () => {
  it("filas con el MISMO Timestamp_Init (14:06) y finishes 14:12 / 14:37 → 25'", () => {
    const rows: Row[] = [row("14:06:00", "14:12:00"), row("14:06:00", "14:37:00")]

    const details = buildGapDetails(rows as never, 0, new Map(), Infinity, 0)
    const gaps = details.get("m1")?.get(DAY) ?? []

    assert.equal(gaps.length, 1)
    assert.equal(gaps[0].from, `${DAY} 14:12:00`)
    assert.equal(gaps[0].to, `${DAY} 14:37:00`, "el fin es el finish actual (no el inicio)")
    assert.equal(gaps[0].seconds, 25 * 60)
  })

  it("el timeline unificado mantiene los 2 bloques y emite el intra de la fila larga", () => {
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [
        {
          taskId: "planilla-1688",
          taskTitle: "1688",
          windows: [
            { start: `${DAY} 14:06:00`, end: `${DAY} 14:12:00` },
            { start: `${DAY} 14:06:00`, end: `${DAY} 14:37:00` },
          ],
          maxToleranceSeconds: M,
        },
      ],
    })

    assert.equal(timeline.intervals.length, 2, "los dos bloques del lote siguen siendo trabajo")
    // La fila larga (1860 s netos) aporta 180 s de trabajo + 1680 s de intra.
    assert.equal(
      timeline.gaps.filter((gap) => gap.seconds >= 10 * 60).length,
      1,
      "un solo intra-bache grande (la fila larga)",
    )
    assert.ok(timeline.gaps.some((gap) => gap.seconds === 1680))
  })
})
