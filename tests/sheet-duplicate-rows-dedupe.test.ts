/**
 * D2 (2026-09-25): las filas repetidas de planilla cuentan UNA sola vez.
 *
 * El insumo puede traer la MISMA fila física dos veces (id/site distinto,
 * mismo `Timestamp_Start|Timestamp_End`): el span duplicado no debe sumar dos
 * veces ni como trabajo (ventanas de la timeline) ni como hueco (modelo de
 * pausas/baches). El listado crudo de filas y el conteo de tareas NO se tocan.
 *
 * Aclaración de la decisión de pausas (mismo día): si hay trabajo cargado
 * dentro de un break/almuerzo, ese tiempo CUENTA como trabajo (la fila es
 * evidencia); las pausas se descuentan SOLO de los huecos, que ya vienen netos.
 *
 * Puro, sin BD.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { buildGapDetails, buildTaskWindows, secondsOfDay } from "@/lib/services/task-sheets"
import { buildUnifiedDayTimeline } from "@/lib/domain/seguimiento"

const DAY = "2026-09-16"

type Row = {
  memberId: string
  date: string
  timestampStart: string
  timestampEnd: string
}

function row(start: string, end: string, memberId = "m1"): Row {
  return {
    memberId,
    date: DAY,
    timestampStart: `${DAY} ${start}`,
    timestampEnd: `${DAY} ${end}`,
  }
}

function spanSeconds(start: string, end: string): number {
  return secondsOfDay(end) - secondsOfDay(start)
}

describe("D2 — filas idénticas cuentan una sola vez", () => {
  it("buildGapDetails: el par idéntico no crea un hueco fantasma y deja el inter real", () => {
    // Antes del dedupe, las dos copias de 09:00→10:00 generaban un hueco de 0 s
    // (y consumían cupo del día); el único hueco real es 10:00→10:30.
    const rows = [
      row("09:00:00", "10:00:00"),
      row("09:00:00", "10:00:00"),
      row("10:30:00", "11:00:00"),
    ]

    const gaps = buildGapDetails(rows as never, 0, new Map(), Infinity, 0).get("m1")?.get(DAY) ?? []

    assert.equal(gaps.length, 1, "solo el hueco real entre tareas")
    assert.equal(gaps[0].from, `${DAY} 10:00:00`)
    assert.equal(gaps[0].to, `${DAY} 10:30:00`)
    assert.equal(gaps[0].seconds, 30 * 60)
    assert.ok(!gaps.some((gap) => gap.seconds === 0), "sin hueco de 0 s del par idéntico")
  })

  it("buildTaskWindows: dos filas idénticas → UNA ventana de trabajo (span una sola vez)", () => {
    // Caso real (Martina Lapenta · M6 · 2026-09-16): 10:51→11:20 duplicada.
    const rows = [
      row("10:51:00", "11:20:00"),
      row("10:51:00", "11:20:00"),
      row("11:30:00", "11:45:00"),
    ]

    const windows = buildTaskWindows(rows as never).get("m1")?.get(DAY) ?? []

    assert.equal(windows.length, 2, "una ventana por span único")
    assert.deepEqual(windows[0], { start: `${DAY} 10:51:00`, end: `${DAY} 11:20:00` })
    assert.equal(windows[1].start, `${DAY} 11:30:00`)
    // 29' + 15' = 44': el span duplicado NO suma dos veces.
    const total = windows.reduce((sum, w) => sum + spanSeconds(w.start, w.end), 0)
    assert.equal(total, 29 * 60 + 15 * 60)
  })

  it("contraprueba: mismo start con distinto fin (caso lote) NO se deduplica", () => {
    // El lote real comparte Timestamp_Init: la regla es span EXACTO, no solo start.
    const rows = [row("14:06:00", "14:12:00"), row("14:06:00", "14:37:00")]

    const windows = buildTaskWindows(rows as never).get("m1")?.get(DAY) ?? []

    assert.equal(windows.length, 2, "dos bloques del lote siguen siendo trabajo")
  })
})

describe("trabajo de una fila = min(net, M): el NET define el aporte (modelo 2026-09-30)", () => {
  it("una ventana 10:51→11:20 (cruza el break 11:00–11:15) aporta min(net, M) = 3 min", () => {
    const timeline = buildUnifiedDayTimeline({
      sheetTasks: [
        {
          taskId: "m6",
          taskTitle: "M6",
          windows: [{ start: `${DAY} 10:51:00`, end: `${DAY} 11:20:00` }],
        },
      ],
    })

    // net = 29' − 15' de break = 14' (840 s); work = min(840, M=180) = 180 s.
    assert.equal(timeline.totals.workSeconds, 180, "trabajo = min(net, M), no el span crudo")
    // El remanente (net − M = 660 s) viaja al stream canónico como gap: el
    // tramo de pausa no se atribuye y el intra no se pierde (no hay minutos
    // faltantes: work + gap = net).
    assert.equal(timeline.totals.gapSeconds, 11 * 60)
    assert.equal(spanSeconds(`${DAY} 10:51:00`, `${DAY} 11:20:00`), 29 * 60, "el span crudo sigue siendo 29'")
    assert.equal(timeline.totals.workSeconds + timeline.totals.gapSeconds, 14 * 60, "work + intra = net")
  })
})
