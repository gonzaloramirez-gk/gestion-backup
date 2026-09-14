/**
 * Seguimiento — timeline del día por miembro (lib/domain/seguimiento.ts).
 *
 * Solo presentación sobre agregaciones ya verificadas: segmentos ordenados,
 * severidades con los umbrales de task-sheet-detail, waterfill, cobertura
 * dinámica e intento ganador. Sin DB.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { buildDayTimeline, getDayTimelineSeverity } from "@/lib/domain/seguimiento"

describe("getDayTimelineSeverity — umbrales de task-sheet-detail", () => {
  it("micro ≤ 5 min, descanso ≤ 30 min, largo el resto", () => {
    assert.equal(getDayTimelineSeverity(60), "micro")
    assert.equal(getDayTimelineSeverity(300), "micro")
    assert.equal(getDayTimelineSeverity(301), "descanso")
    assert.equal(getDayTimelineSeverity(1800), "descanso")
    assert.equal(getDayTimelineSeverity(1801), "descanso-largo")
  })
})

describe("buildDayTimeline — segmentos ordenados con inicio derivado", () => {
  it("ordena por inicio y deriva inicio = submitted_at − duration (numérico)", () => {
    const timeline = buildDayTimeline([
      { task_id: "t2", submitted_at: "2026-10-09T13:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
      { task_id: "t1", submitted_at: "2026-10-09T10:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
    ])
    assert.equal(timeline.intervals.length, 2)
    assert.equal(timeline.intervals[0].taskId, "t1")
    assert.equal(timeline.intervals[0].startIso, "2026-10-09T09:55:00.000Z")
    assert.equal(timeline.intervals[0].endIso, "2026-10-09T10:00:00.000Z")
    assert.equal(timeline.intervals[1].taskId, "t2")
    // Un bache largo entre ambas (no hay merge en datos), sin cruzar break
    // (tareas cortas <10 min net: sin self, solo el inter).
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].severity, "descanso-largo")
  })

  it("por task gana el intento mayor (misma regla que dedupeDeliveries)", () => {
    const timeline = buildDayTimeline([
      { task_id: "t1", submitted_at: "2026-10-09T10:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
      { task_id: "t1", submitted_at: "2026-10-09T10:05:00.000Z", duration_seconds: 120, attempt_number: 2 },
    ])
    assert.equal(timeline.intervals.length, 1)
    assert.equal(timeline.intervals[0].attemptNumber, 2)
    assert.equal(timeline.intervals[0].durationSeconds, 120)
    assert.equal(timeline.intervals[0].startIso, "2026-10-09T10:03:00.000Z")
    assert.equal(timeline.totals.workSeconds, 120)
  })

  it("filas con fecha inválida se ignoran; sin válidas → cobertura null", () => {
    const timeline = buildDayTimeline([
      { task_id: "t1", submitted_at: "basura", duration_seconds: 100, attempt_number: 1 },
    ])
    assert.deepEqual(timeline.intervals, [])
    assert.deepEqual(timeline.gaps, [])
    assert.equal(timeline.coverage, null)
    assert.deepEqual(timeline.totals, { workSeconds: 0, gapSeconds: 0, activePct: 100 })
  })

  it("vacío → cobertura null y 100 % activo", () => {
    const timeline = buildDayTimeline([])
    assert.equal(timeline.coverage, null)
    assert.equal(timeline.totals.activePct, 100)
  })
})

describe("buildDayTimeline — severidades por duración del bache", () => {
  // t1 trabaja [09:59−10:00]; t2 dura 60 s y termina X min después de las
  // 10:00 → el bache entre ambas mide X min exactos.
  function twoTasks(gapMinutes: number) {
    const end2 = new Date(Date.UTC(2026, 9, 9, 10, 0, 0) + (gapMinutes * 60 + 60) * 1000).toISOString()
    return buildDayTimeline([
      { task_id: "t1", submitted_at: "2026-10-09T10:00:00.000Z", duration_seconds: 60, attempt_number: 1 },
      { task_id: "t2", submitted_at: end2, duration_seconds: 60, attempt_number: 1 },
    ])
  }
  it("2 min → micro, 10 min → descanso, 2 h → descanso largo", () => {
    assert.equal(twoTasks(2).gaps[0].severity, "micro")
    assert.equal(twoTasks(10).gaps[0].severity, "descanso")
    assert.equal(twoTasks(120).gaps[0].severity, "descanso-largo")
  })
  it("expone segundos exactos y minutos redondeados", () => {
    const gap = twoTasks(10).gaps[0]
    assert.equal(gap.seconds, 10 * 60)
    assert.equal(gap.minutes, 10)
  })
})

describe("buildDayTimeline — waterfill (cursor = máximo fin visto)", () => {
  it("intervalos anidados no generan bache fantasma", () => {
    const timeline = buildDayTimeline([
      // [10:05−10:10] contiene [10:06−10:07]: el bache inter real es 0
      // (tareas cortas <10 min net: sin self, solo se evalúa el inter).
      { task_id: "t1", submitted_at: "2026-10-09T10:10:00.000Z", duration_seconds: 300, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T10:07:00.000Z", duration_seconds: 60, attempt_number: 1 },
    ])
    assert.equal(timeline.gaps.length, 0)
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.totals.activePct, 100)
  })

  it("el bache se mide desde el máximo fin visto, no desde el fin previo", () => {
    const timeline = buildDayTimeline([
      { task_id: "t1", submitted_at: "2026-10-09T10:05:00.000Z", duration_seconds: 240, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T10:10:00.000Z", duration_seconds: 480, attempt_number: 1 },
      { task_id: "t3", submitted_at: "2026-10-09T10:12:00.000Z", duration_seconds: 60, attempt_number: 1 },
    ])
    // t1 [10:01−10:05], t2 [10:02−10:10], t3 [10:11−10:12] → un bache de 60 s.
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 60)
    assert.equal(timeline.gaps[0].fromIso, "2026-10-09T10:10:00.000Z")
  })
})

describe("buildDayTimeline — cobertura dinámica y totales", () => {
  it("cobertura = [min inicio, max fin] aunque el horario sea atípico", () => {
    const timeline = buildDayTimeline([
      { task_id: "t1", submitted_at: "2026-10-09T03:30:00.000Z", duration_seconds: 600, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T04:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
    ])
    assert.deepEqual(timeline.coverage, {
      startIso: "2026-10-09T03:20:00.000Z",
      endIso: "2026-10-09T04:00:00.000Z",
    })
  })

  it("totales: trabajo + baches y % activo redondeado", () => {
    const timeline = buildDayTimeline([
      { task_id: "t1", submitted_at: "2026-10-09T10:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T10:15:00.000Z", duration_seconds: 300, attempt_number: 1 },
    ])
    // Trabajo 600 s (2×300, ambas <10 min net: sin self), bache inter 600 s
    // (10:00→10:10) → 50 % activo.
    assert.equal(timeline.totals.workSeconds, 600)
    assert.equal(timeline.totals.gapSeconds, 600)
    assert.equal(timeline.totals.activePct, 50)
  })
})

describe("buildDayTimeline — gracia de almuerzo (12:55–14:05 ART)", () => {
  // Misma ventana que task-sheets (LUNCH_GRACE_START/END_SEC) y que el test
  // de referencia pm-dashboard-baches (la gracia no genera bache). Los ISO
  // de acá son instantes UTC: ART = UTC−3 (sin DST), así que la ventana
  // 12:55–14:05 ART corresponde a 15:55–17:05 UTC.

  it("gap dentro de la ventana → sin bache, expuesto en lunchWindows", () => {
    const timeline = buildDayTimeline([
      // t1 [12:54–12:55 ART] = [15:54–15:55 UTC]
      { task_id: "t1", submitted_at: "2026-10-09T15:55:00.000Z", duration_seconds: 60, attempt_number: 1 },
      // t2 [14:04–14:05 ART] = [17:04–17:05 UTC]
      { task_id: "t2", submitted_at: "2026-10-09T17:05:00.000Z", duration_seconds: 60, attempt_number: 1 },
    ])
    // Gap bruto 15:55→17:04 (69 min), todo dentro de la ventana → 0 bache.
    assert.deepEqual(timeline.gaps, [])
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.totals.activePct, 100)
    assert.equal(timeline.lunchWindows.length, 1)
    assert.deepEqual(timeline.lunchWindows[0], {
      fromIso: "2026-10-09T15:55:00.000Z",
      toIso: "2026-10-09T17:04:00.000Z",
      seconds: 69 * 60,
    })
  })

  it("gap parcial (12:50→14:10 ART) → se parte en tramos efectivos que excluyen el almuerzo", () => {
    const timeline = buildDayTimeline([
      // t1 [12:49–12:50 ART] = [15:49–15:50 UTC]
      { task_id: "t1", submitted_at: "2026-10-09T15:50:00.000Z", duration_seconds: 60, attempt_number: 1 },
      // t2 [14:10–14:11 ART] = [17:10–17:11 UTC]
      { task_id: "t2", submitted_at: "2026-10-09T17:11:00.000Z", duration_seconds: 60, attempt_number: 1 },
    ])
    // Bruto 80 min − almuerzo 70 min (12:55–14:05) = 10 min efectivos en DOS
    // tramos: 12:50→12:55 (5 min) y 14:05→14:10 (5 min). El rango dibujado
    // NO puede incluir el almuerzo (bug visual: bloque amarillo enorme para
    // 8 min reales — cada tramo se pinta con su tamaño real).
    assert.equal(timeline.gaps.length, 2)
    assert.deepEqual(
      timeline.gaps.map((g) => g.seconds),
      [5 * 60, 5 * 60],
    )
    assert.deepEqual(
      timeline.gaps.map((g) => g.severity),
      ["micro", "micro"],
    )
    // El tramo posterior arranca JUSTO al terminar la ventana de almuerzo.
    assert.equal(timeline.gaps[1].fromIso, "2026-10-09T17:05:00.000Z")
    assert.equal(timeline.gaps[1].toIso, "2026-10-09T17:10:00.000Z")
    // El total efectivo no cambia: 10 min de bache (el almuerzo no cuenta).
    assert.equal(timeline.totals.gapSeconds, 600)
    // El almuerzo no contamina los totales: 120 s de trabajo sobre 720 s.
    assert.equal(timeline.totals.activePct, 17)
    assert.deepEqual(timeline.lunchWindows[0], {
      fromIso: "2026-10-09T15:55:00.000Z",
      toIso: "2026-10-09T17:05:00.000Z",
      seconds: 70 * 60,
    })
  })

  it("gap fuera de la ventana → sin almuerzo y bache intacto", () => {
    const timeline = buildDayTimeline([
      // t1 [14:59–15:00 ART], t2 [15:29–15:30 ART] — después de las 14:05.
      { task_id: "t1", submitted_at: "2026-10-09T18:00:00.000Z", duration_seconds: 60, attempt_number: 1 },
      { task_id: "t2", submitted_at: "2026-10-09T18:30:00.000Z", duration_seconds: 60, attempt_number: 1 },
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 29 * 60)
    assert.equal(timeline.gaps[0].severity, "descanso")
    assert.deepEqual(timeline.lunchWindows, [])
  })

  it("un gap por ventana: el que cae adentro no es bache, el otro sigue (1 almuerzo por gap)", () => {
    const timeline = buildDayTimeline([
      // t1 [12:59–13:00 ART] = [15:59–16:00 UTC]
      { task_id: "t1", submitted_at: "2026-10-09T16:00:00.000Z", duration_seconds: 60, attempt_number: 1 },
      // t2 [13:30–13:31 ART] = [16:30–16:31 UTC]
      { task_id: "t2", submitted_at: "2026-10-09T16:31:00.000Z", duration_seconds: 60, attempt_number: 1 },
      // t3 [16:00–16:01 ART] = [19:00–19:01 UTC]
      { task_id: "t3", submitted_at: "2026-10-09T19:01:00.000Z", duration_seconds: 60, attempt_number: 1 },
    ])
    // Gap 1 (13:00→13:30 ART) cae entero en la ventana → no es bache.
    // Gap 2 (13:31→16:00 ART): bruto 2h29m − almuerzo 34 min = 1h55m.
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].seconds, 6900)
    assert.equal(timeline.gaps[0].severity, "descanso-largo")
    assert.equal(timeline.totals.gapSeconds, 6900)
    assert.equal(timeline.lunchWindows.length, 2)
    assert.deepEqual(timeline.lunchWindows[0], {
      fromIso: "2026-10-09T16:00:00.000Z",
      toIso: "2026-10-09T16:30:00.000Z",
      seconds: 30 * 60,
    })
    assert.deepEqual(timeline.lunchWindows[1], {
      fromIso: "2026-10-09T16:31:00.000Z",
      toIso: "2026-10-09T17:05:00.000Z",
      seconds: 34 * 60,
    })
  })
})
