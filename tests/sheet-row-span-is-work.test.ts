/**
 * Decisión 2026-09-25: el span de UNA fila de planilla es TRABAJO, nunca un
 * bache. Caso real verificado (planilla M6, 2026-09-16): el modal listaba una
 * ventana "intra-tarea" igual al span de una fila (Martina Lapenta 14:06:00→
 * 14:37:17 = 31', Franco Gegon 14:08→14:29 = 22') que el timeline unificado y
 * los KPIs descartaban (la barra de trabajo la cubre) → "justificados 31'" en
 * el modal contra 0' en el header.
 *
 * Este suite pina AMBOS lados de la regla, puro y sin BD:
 * a) las filas reales de Martina (fila larga 14:06:00→14:37:17 + filas
 *    contiguas desde 14:37:32, huecos sub-2-min) ya NO emiten ventana en
 *    `buildGapDetails`, y el timeline unificado reporta 0 bache;
 * b) el caso lote (filas que comparten Timestamp_Init con finishes ≥15 min de
 *    distancia) SIGUE emitiendo el bache finish→finish — no se tocó.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { buildGapDetails, gapBetweenRows } from "@/lib/services/task-sheets"
import { buildUnifiedDayTimeline } from "@/lib/domain/seguimiento"

const DAY = "2026-09-16"

/** Hora local ART (UTC−3 fijo, sin DST) del día de prueba. */
const artMs = (h: number, m: number, s = 0): number => Date.UTC(2026, 8, 16, h + 3, m, s)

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

describe("el span de una fila de planilla es trabajo (no bache intra-tarea)", () => {
  it("filas reales de Martina (fila 14:06→14:37 = 31') → sin bache ≥10 min en buildGapDetails", () => {
    // `buildGapDetails` con piso 0 (la extracción que sirve al modal y al
    // exceso) devuelve TAMBIÉN los micros sub-10-min. Antes, la fila larga
    // 14:06:00→14:37:17 agregaba por sí sola una ventana intra de 31' (el
    // "bache fantasma" del modal); ahora esos 31' solo pueden aparecer como
    // span de la fila, nunca como bache.
    const details = buildGapDetails(MARTINA_ROWS as never, 0, new Map(), Infinity, 0)
    const allGaps = details.get("m1")?.get(DAY) ?? []
    const baches = allGaps.filter((gap) => gap.seconds >= 10 * 60)

    assert.equal(baches.length, 0, "ningún hueco real ≥10 min (los pares son sub-umbral)")
    assert.ok(
      !allGaps.some((gap) => gap.from === `${DAY} 14:06:00` && gap.to === `${DAY} 14:37:17`),
      "la ventana intra 14:06→14:37 ya no existe",
    )
    // Contraprueba del modelo: los pares consecutivos reales son todos <10 min.
    for (let i = 1; i < MARTINA_ROWS.length; i++) {
      const seconds = gapBetweenRows(
        MARTINA_ROWS[i - 1].timestampEnd,
        MARTINA_ROWS[i].timestampStart,
        MARTINA_ROWS[i].timestampEnd,
      )
      assert.ok(seconds < 10 * 60, `hueco sub-umbral entre filas ${i - 1}/${i}: ${seconds}s`)
    }
  })

  it("fila 14:06→14:37 → el timeline unificado reporta 0 bache (la cubre el trabajo)", () => {
    // La timeline unificada ya trataba la fila como trabajo: el hueco
    // "intra-fila" queda cubierto por su propia barra. Fija la paridad
    // modal == timeline que motiva la decisión (los micros sub-10-min del
    // render no son bache).
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [
        {
          taskId: "planilla-m6",
          taskTitle: "M6",
          windows: MARTINA_ROWS.map((r) => ({ start: r.timestampStart, end: r.timestampEnd })),
        },
      ],
    })

    const baches = timeline.gaps.filter((gap) => gap.seconds >= 10 * 60)
    assert.equal(baches.length, 0, "sin baches: el span de la fila es trabajo continuo")
    // `totals.gapSeconds` acumula TODOS los micros del render (threshold 0): acá
    // solo verificamos que ninguno alcanza el piso de bache.
    assert.ok(timeline.totals.gapSeconds < 10 * 60, "ningún hueco alcanza el piso de bache")
    assert.equal(timeline.totals.coveredGapSeconds ?? 0, 0)
    assert.equal(timeline.intervals.length, MARTINA_ROWS.length)
  })

  it("contraprueba: un hueco real ENTRE filas (14:24 → 14:37) sigue contando 13'", () => {
    // La rama eliminada era solo el span propio de la fila: los gaps
    // entre tareas quedan exactamente como estaban.
    const rows: Row[] = [row("14:06:00", "14:24:00"), row("14:37:00", "14:39:00")]

    const details = buildGapDetails(rows as never, 0, new Map(), Infinity, 0)
    const gaps = details.get("m1")?.get(DAY) ?? []

    assert.equal(gaps.length, 1)
    assert.equal(gaps[0].from, `${DAY} 14:24:00`)
    assert.equal(gaps[0].to, `${DAY} 14:37:00`)
    assert.equal(gaps[0].seconds, 13 * 60)
  })
})

describe("caso lote intacto: finish→finish sigue siendo bache", () => {
  it("filas con el MISMO Timestamp_Init (14:06) y finishes 14:12 / 14:37 → 25'", () => {
    // El lote (tag_dataset) comparte Timestamp_Init: el tiempo libre real va
    // del finish anterior al finish actual. La rama eliminada no lo tocaba y
    // este test lo congela.
    const rows: Row[] = [row("14:06:00", "14:12:00"), row("14:06:00", "14:37:00")]

    const details = buildGapDetails(rows as never, 0, new Map(), Infinity, 0)
    const gaps = details.get("m1")?.get(DAY) ?? []

    assert.equal(gaps.length, 1)
    assert.equal(gaps[0].from, `${DAY} 14:12:00`)
    assert.equal(gaps[0].to, `${DAY} 14:37:00`, "el fin es el finish actual (no el inicio)")
    assert.equal(gaps[0].seconds, 25 * 60)
  })

  it("el timeline unificado trata el lote como UN span de trabajo (no inventa bache solapado)", () => {
    // La regla finish→finish vive en el modelo de planilla (`gapBetweenRows`);
    // la timeline unificada normaliza los dos bloques solapados del lote por
    // waterfill — el span compartido es trabajo y no se duplica como bache. Es
    // la MISMA razón por la que el modal ya no listaba un hueco que el header
    // no contaba: por eso el bache del lote se mide en `buildGapDetails`.
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [
        {
          taskId: "planilla-1688",
          taskTitle: "1688",
          windows: [
            { start: `${DAY} 14:06:00`, end: `${DAY} 14:12:00` },
            { start: `${DAY} 14:06:00`, end: `${DAY} 14:37:00` },
          ],
        },
      ],
    })

    assert.equal(timeline.gaps.filter((gap) => gap.seconds >= 10 * 60).length, 0)
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.intervals.length, 2, "los dos bloques del lote siguen siendo trabajo")
  })
})
