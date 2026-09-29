/**
 * Tramos del encabezado de iniciativa (2026-09-25): Mañana 09:15–13:00 y
 * Tarde 14:00–17:00 ART, ventanas EXACTAS de exceso. Una tarea (y un bache)
 * pertenece al tramo donde cae su INICIO; lo que arranca fuera (lunch/off)
 * no entra a ningún tramo, solo al Día. El Día NO cambia.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { InitiativeDayHeader } from "@/components/feature/seguimiento/initiative-day-header"
import {
  headersFromDeliveries,
  initiativeHeaderTitle,
  initiativePeriodHeadersFromTimelines,
  initiativePeriodOfStartMs,
  type InitiativeDayDelivery,
  type InitiativeDayHeader as InitiativeDayHeaderData,
} from "@/lib/domain/initiative-day-header"
import type { DayTimeline } from "@/lib/domain/seguimiento"

const DAY = "2026-09-25"
/** ART → ms UTC. */
const artStart = (h: number, m: number, s = 0): number => Date.UTC(2026, 8, 25, h + 3, m, s)
const artIso = (h: number, m: number, s = 0): string => new Date(artStart(h, m, s)).toISOString()

describe("tramo del inicio (ventanas de exceso)", () => {
  it("09:15 y 12:59:59 son mañana; 13:00 (borde) y 13:00:01 no", () => {
    assert.equal(initiativePeriodOfStartMs(artStart(9, 15)), "manana")
    assert.equal(initiativePeriodOfStartMs(artStart(12, 59, 59)), "manana")
    assert.equal(initiativePeriodOfStartMs(artStart(13, 0)), null, "borde = no cuenta")
    assert.equal(initiativePeriodOfStartMs(artStart(13, 0, 1)), null)
  })

  it("14:00 y 16:59:59 son tarde; 17:00 (borde) no", () => {
    assert.equal(initiativePeriodOfStartMs(artStart(14, 0)), "tarde")
    assert.equal(initiativePeriodOfStartMs(artStart(16, 59, 59)), "tarde")
    assert.equal(initiativePeriodOfStartMs(artStart(17, 0)), null)
  })

  it("fuera de horario e inválido → null", () => {
    assert.equal(initiativePeriodOfStartMs(artStart(9, 14, 59)), null)
    assert.equal(initiativePeriodOfStartMs(Number.NaN), null)
  })

  it("títulos: día / mañana / tarde", () => {
    assert.equal(initiativeHeaderTitle("dia"), "Promedio del día")
    assert.equal(initiativeHeaderTitle("manana"), "Promedio de mañana")
    assert.equal(initiativeHeaderTitle("tarde"), "Promedio de tarde")
  })
})

describe("headersFromDeliveries con tramos (plataforma)", () => {
  let seq = 0
  function delivery(user: string, endArtH: number, endArtM: number, durSec: number): InitiativeDayDelivery {
    seq += 1
    return {
      task_id: `t-${seq}`,
      art_date: DAY,
      rpc_username: user,
      submitted_at: new Date(Date.UTC(2026, 8, 25, endArtH + 3, endArtM)).toISOString(),
      duration_seconds: durSec,
      attempt_number: 1,
    }
  }

  it("el Día no cambia y los tramos reparten por el inicio de cada tarea", () => {
    const rows = [
      delivery("ana", 10, 0, 600), // inicia 09:50 → mañana
      delivery("ana", 11, 0, 600), // inicia 10:50 → mañana
      delivery("ana", 15, 0, 1200), // inicia 14:40 → tarde
      delivery("bru", 13, 30, 600), // inicia 13:20 → lunch, solo día
      delivery("bru", 16, 0, 600), // inicia 15:50 → tarde
    ]
    const header = headersFromDeliveries(rows).get(DAY)!
    assert.equal(header.totalTareas, 5, "el Día cuenta todas")
    assert.equal(header.usuarios, 2)
    assert.ok(header.manana && header.tarde, "ambos tramos con datos")
    assert.equal(header.manana.totalTareas, 2)
    assert.equal(header.manana.usuarios, 1)
    assert.equal(header.manana.avgTareasPorUsuario, 2)
    assert.equal(header.tarde.totalTareas, 2)
    assert.equal(header.tarde.usuarios, 2)
    assert.equal(header.tarde.avgTareasPorUsuario, 1)
  })
})

describe("initiativePeriodHeadersFromTimelines (planilla)", () => {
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

  it("tareas/tiempo por tramo y baches con la regla de padre", () => {
    const tl = timelineOf(
      [interval(10, 0, 300), interval(10, 5, 300), interval(15, 0, 600)],
      [
        gap(11, 30, 900), // bache 15' arranca mañana
        gap(16, 0, 420, 1500), // pieza 7' de un padre bache (regla R4.3) arranca tarde
        gap(13, 30, 300, 1200), // arranca en el lunch → no entra a ningún tramo
      ],
    )
    const periods = initiativePeriodHeadersFromTimelines({ m1: tl })
    const manana = periods.manana
    const tarde = periods.tarde
    assert.ok(manana && tarde)
    assert.equal(manana.totalTareas, 2)
    assert.equal(manana.usuarios, 1)
    assert.equal(manana.avgTareaSeconds, 300)
    assert.equal(manana.avgBacheSeconds, 900, "solo el bache que arranca en mañana")
    assert.equal(tarde.totalTareas, 1)
    assert.equal(tarde.avgBacheSeconds, 420, "la pieza con padre ≥10' cuenta como bache de tarde")
  })

  it("intervals idle/bache no cuentan como tareas del tramo", () => {
    const tl = timelineOf(
      [interval(10, 0, 300), interval(11, 0, 900, { isBache: true }), interval(15, 0, 600, { isIdle: true })],
      [],
    )
    const periods = initiativePeriodHeadersFromTimelines({ m1: tl })
    assert.equal(periods.manana?.totalTareas, 1, "el isBache no es tarea")
    assert.equal(periods.tarde, undefined, "el idle no abre el tramo")
  })
})

describe("UI del encabezado con toggle", () => {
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

  it("render: título del día por default + toggle Día|Mañana|Tarde", () => {
    const html = renderToStaticMarkup(createElement(InitiativeDayHeader, { header }))
    assert.match(html, /Promedio del día/)
    assert.match(html, /33 usuarios/)
    assert.match(html, /4054/)
    assert.match(html, /Día/)
    assert.match(html, /Mañana/)
    assert.match(html, /Tarde/)
    assert.doesNotMatch(html, /Promedio de mañana/, "default = día")
  })

  it("sin tramos no se renderiza el toggle", () => {
    const html = renderToStaticMarkup(
      createElement(InitiativeDayHeader, {
        header: {
          totalTareas: 1,
          usuarios: 1,
          avgTareasPorUsuario: 1,
          avgTareaSeconds: 60,
          avgBacheSeconds: 0,
        },
      }),
    )
    assert.doesNotMatch(html, /Mañana/)
    assert.doesNotMatch(html, /Tarde/)
  })
})
