/**
 * Stats por miembro por tramo para los badges de desvío (2026-09-25):
 * `initiativePeriodUserStatsFromTimeline` deriva de la MISMA timeline ya
 * cargada (0 queries) las tareas/promedio/baches de Mañana y Tarde de UN
 * miembro, y los badges reaccionan al tramo seleccionado del encabezado
 * (`classifyDeviation` contra el header del tramo + el dato del tramo).
 *
 * Reglas cubiertas:
 * - intervals idle/bache NO cuentan como tareas del tramo.
 * - tareas/tiempo por tramo por el INICIO del intervalo (ventanas de
 *   exceso); lunch/fuera no entra a ningún tramo.
 * - baches con la regla de padre R4.3 (parentNetSeconds ?? seconds).
 * - Un miembro con bache pero SIN tareas en el tramo ENTRA igual (su bache
 *   es un bache); con 0 tareas y 0 baches queda FUERA (sin entrada).
 * - Reactividad: el mismo usuario puede quedar limpio contra el Día y con
 *   badge contra el tramo (o al revés) — el badge usa el MISMO promedio
 *   que muestra el encabezado.
 * - `InitiativeDayHeader` controlado (`period`/`onPeriodChange`): renderiza
 *   el tramo pedido; sin props conserva el estado local (default Día).
 *
 * Harness: node:test puro (sin BD — helpers y componente puros),
 * mismo patrón que tests/initiative-day-header-periods.test.ts.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { InitiativeDayHeader } from "@/components/feature/seguimiento/initiative-day-header"
import { classifyDeviation } from "@/lib/domain/initiative-day-deviation"
import {
  initiativePeriodUserStatsFromTimeline,
  type InitiativeDayHeader as InitiativeDayHeaderData,
} from "@/lib/domain/initiative-day-header"
import type { DayTimeline } from "@/lib/domain/seguimiento"

const artStart = (h: number, m: number, s = 0): number => Date.UTC(2026, 8, 25, h + 3, m, s) // día 2026-09-25 ART
const artIso = (h: number, m: number, s = 0): string => new Date(artStart(h, m, s)).toISOString()

describe("initiativePeriodUserStatsFromTimeline — stats por miembro por tramo", () => {
  function interval(startH: number, startM: number, durSec: number, over: Partial<DayTimeline["intervals"][number]> = {}) {
    const startMs = artStart(startH, startM)
    return {
      taskId: "t",
      startIso: new Date(startMs).toISOString(),
      endIso: new Date(startMs + durSec * 1000).toISOString(),
      durationSeconds: durSec,
      attemptNumber: 1,
      schemaId: "sch",
      initiativeName: "A",
      ...over,
    }
  }

  function gap(fromH: number, fromM: number, seconds: number, parentNetSeconds?: number): DayTimeline["gaps"][number] {
    const fromMs = artStart(fromH, fromM)
    return {
      fromIso: new Date(fromMs).toISOString(),
      toIso: new Date(fromMs + seconds * 1000).toISOString(),
      seconds,
      minutes: Math.round(seconds / 60),
      severity: seconds >= 600 ? "descanso-largo" : "descanso",
      coveredBySwitch: false,
      kind: "gap",
      ...(parentNetSeconds !== undefined ? { parentNetSeconds } : null),
    }
  }

  function timelineOf(intervals: ReturnType<typeof interval>[], gaps: ReturnType<typeof gap>[]): DayTimeline {
    return {
      intervals,
      gaps,
      lunchWindows: [],
      breakWindows: [],
      coverage: { startIso: artIso(8, 0), endIso: artIso(18, 0) },
      totals: { workSeconds: 0, gapSeconds: 0, activePct: 100 },
      switches: [],
    } as unknown as DayTimeline
  }

  it("intervals idle/bache no son tareas; tareas y tiempo por tramo por el inicio", () => {
    const tl = timelineOf(
      [
        interval(10, 0, 300), // mañana
        interval(10, 5, 900, { isBache: true }), // mañana pero bache-tarea → no cuenta
        interval(11, 0, 600, { isIdle: true }), // mañana pero idle → no cuenta
        interval(15, 0, 600), // tarde
      ],
      [],
    )
    const stats = initiativePeriodUserStatsFromTimeline(tl)
    assert.deepEqual(stats.manana, { tareas: 1, promedio: 300, baches: 0 })
    assert.deepEqual(stats.tarde, { tareas: 1, promedio: 600, baches: 0 })
  })

  it("baches con la regla de padre (parentNetSeconds ?? seconds) y por el inicio del gap", () => {
    const tl = timelineOf(
      [interval(10, 0, 300)],
      [
        gap(11, 30, 900), // bache 15' arranca mañana
        gap(16, 0, 420, 1500), // pieza 7' de un padre bache (R4.3) arranca tarde
        gap(13, 30, 300, 1200), // arranca en el lunch → no entra a ningún tramo
      ],
    )
    const stats = initiativePeriodUserStatsFromTimeline(tl)
    assert.equal(stats.manana?.baches, 900, "solo el bache que arranca en mañana")
    assert.equal(stats.tarde?.baches, 420, "la pieza con padre ≥10' cuenta como bache de tarde")
  })

  it("miembro con bache pero SIN tareas en el tramo ENTRA igual (su bache es un bache)", () => {
    const tl = timelineOf([interval(10, 0, 300)], [gap(16, 0, 1200)])
    const stats = initiativePeriodUserStatsFromTimeline(tl)
    assert.ok(stats.tarde, "el bache de tarde abre la entrada aunque no haya tareas ahí")
    assert.deepEqual(stats.tarde, { tareas: 0, promedio: null, baches: 1200 })
  })

  it("lunch/fuera de horario no entra a ningún tramo (queda sin entrada)", () => {
    const tl = timelineOf(
      [interval(13, 30, 300), interval(18, 0, 300)],
      [gap(13, 45, 900)],
    )
    const stats = initiativePeriodUserStatsFromTimeline(tl)
    assert.equal(stats.manana, undefined)
    assert.equal(stats.tarde, undefined)
  })

  it("null → objeto vacío (nunca throw)", () => {
    assert.deepEqual(initiativePeriodUserStatsFromTimeline(null), {})
  })
})

describe("badges reactivos al tramo — classifyDeviation contra el header del tramo", () => {
  it("usuario que produce fuerte de mañana: limpio contra el Día, 'muy pocas tareas' contra la Mañana", () => {
    // Día: promedio 5 tareas por usuario; Mañana: promedio 10 (pocos
    // concentran la producción del tramo).
    const header: InitiativeDayHeaderData = {
      totalTareas: 100,
      usuarios: 20,
      avgTareasPorUsuario: 5,
      avgTareaSeconds: 120,
      avgBacheSeconds: 300,
      manana: {
        totalTareas: 80,
        usuarios: 8,
        avgTareasPorUsuario: 10,
        avgTareaSeconds: 120,
        avgBacheSeconds: 300,
      },
    }
    const rowDayStats = { tareas: 8, promedio: 120, baches: 300 } // 8/5 → ok
    const userMananaStats = { tareas: 6, promedio: 120, baches: 300 } // 6/10 = 0.6 → severe
    assert.equal(classifyDeviation(rowDayStats, header).tasks, null)
    const againstManana = classifyDeviation(userMananaStats, header.manana as InitiativeDayHeaderData)
    assert.equal(againstManana.tasks, "severe", "contra el promedio de mañana el badge aparece")
    assert.notDeepEqual(
      classifyDeviation(rowDayStats, header),
      againstManana,
      "el badge cambia al elegir el tramo",
    )
  })

  it("el dato del usuario del tramo difiere del dato del día (promedio de mañana ≠ promedio del día)", () => {
    const header: InitiativeDayHeaderData = {
      totalTareas: 10,
      usuarios: 2,
      avgTareasPorUsuario: 5,
      avgTareaSeconds: 120,
      avgBacheSeconds: 300,
      manana: {
        totalTareas: 6,
        usuarios: 2,
        avgTareasPorUsuario: 3,
        avgTareaSeconds: 900, // mañana lenta (15 min por tarea)
        avgBacheSeconds: 300,
      },
    }
    // Día del usuario: 120 s por tarea contra 120 s promedio → sin badge.
    // Mañana del usuario: 1200 s por tarea contra 900 s → 133% → ritmo leve.
    assert.equal(classifyDeviation({ tareas: 5, promedio: 120, baches: 300 }, header).taskTime, null)
    const mananaFlags = classifyDeviation(
      { tareas: 2, promedio: 1200, baches: 300 },
      header.manana as InitiativeDayHeaderData,
    )
    assert.equal(mananaFlags.taskTime, "mild")
  })
})

describe("InitiativeDayHeader controlado", () => {
  const period = {
    totalTareas: 2000,
    usuarios: 20,
    avgTareasPorUsuario: 100,
    avgTareaSeconds: 90,
    avgBacheSeconds: 1200,
  }
  const header: InitiativeDayHeaderData = {
    totalTareas: 4054,
    usuarios: 33,
    avgTareasPorUsuario: 122.8,
    avgTareaSeconds: 120,
    avgBacheSeconds: 2040,
    manana: { ...period },
    tarde: { ...period, totalTareas: 2054 },
  }

  it("period='manana' renderiza el título y los valores del tramo", () => {
    const html = renderToStaticMarkup(createElement(InitiativeDayHeader, { header, period: "manana" }))
    assert.match(html, /Promedio de mañana/)
    assert.doesNotMatch(html, /Promedio del día/)
    assert.match(html, /20 usuarios/)
    assert.match(html, /2000/, "total de tareas del tramo")
  })

  it("period='tarde' controlado renderiza el tramo tarde", () => {
    const html = renderToStaticMarkup(createElement(InitiativeDayHeader, { header, period: "tarde" }))
    assert.match(html, /Promedio de tarde/)
    assert.match(html, /2054/)
  })

  it("sin props conserva el estado local (default 'Promedio del día')", () => {
    const html = renderToStaticMarkup(createElement(InitiativeDayHeader, { header }))
    assert.match(html, /Promedio del día/)
    assert.doesNotMatch(html, /Promedio de mañana/)
  })

  it("tramo controlado SIN datos en el header → fallback al día (no rompe)", () => {
    const html = renderToStaticMarkup(
      createElement(InitiativeDayHeader, {
        header: {
          totalTareas: 1,
          usuarios: 1,
          avgTareasPorUsuario: 1,
          avgTareaSeconds: 60,
          avgBacheSeconds: 0,
        },
        period: "manana",
      }),
    )
    assert.match(html, /Promedio del día/)
  })
})
