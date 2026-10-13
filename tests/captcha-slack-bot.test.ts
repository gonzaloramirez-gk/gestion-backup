/**
 * Bot de Slack de captchas — dominio puro (lib/domain/captcha-slack-bot.ts).
 *
 * Sin red ni BD: cubre render de plantillas, rotación, armado del ranking,
 * edge-trigger del aviso, ventana del poll de pendientes y cortes de ranking
 * ART. Todas las fechas se construyen en UTC (ART = UTC-3, sin DST).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  artHHMM,
  buildPendingVars,
  buildRankingLines,
  buildRankingVars,
  isPendingPollWindow,
  parseHHMM,
  pickTemplateIndex,
  rankingCutFor,
  renderTemplate,
  shouldAlert,
} from "@/lib/domain/captcha-slack-bot"

// 2026-01-05 = lunes; 2026-01-10 = sábado; 2026-01-11 = domingo.
const MON = (hh: number, mm: number) => new Date(Date.UTC(2026, 0, 5, hh + 3, mm))
const SAT = (hh: number, mm: number) => new Date(Date.UTC(2026, 0, 10, hh + 3, mm))
const SUN = (hh: number, mm: number) => new Date(Date.UTC(2026, 0, 11, hh + 3, mm))

const TIMES = { weekdayTemporal: "11:15", weekdayCierre: "17:00", saturdayCut: "12:00" }

describe("renderTemplate", () => {
  it("replaces known vars and keeps unknown placeholders intact", () => {
    assert.equal(renderTemplate("Hola {nombre}, hay {n}", { nombre: "Ana", n: 3 }), "Hola Ana, hay 3")
    assert.equal(renderTemplate("faltó {otro}", { x: 1 }), "faltó {otro}")
  })
})

describe("pickTemplateIndex", () => {
  it("returns 0 with zero or one template", () => {
    assert.equal(pickTemplateIndex(0, null), 0)
    assert.equal(pickTemplateIndex(1, 0), 0)
  })

  it("avoids repeating the previous index", () => {
    // random 0.5 → floor(1.5) = 1, que es el anterior → salta a 2.
    assert.equal(pickTemplateIndex(3, 1, () => 0.5), 2)
    // random 0 → 0, distinto del anterior → se queda.
    assert.equal(pickTemplateIndex(3, 1, () => 0), 0)
  })

  it("wraps around when the last index is the final one", () => {
    assert.equal(pickTemplateIndex(3, 2, () => 0.99), 0)
  })
})

describe("buildRankingLines", () => {
  it("renders numbered lines and an honest empty message", () => {
    assert.equal(buildRankingLines([]), "Sin movimiento hoy.")
    assert.equal(
      buildRankingLines([
        { displayName: "Ana", completed: 42 },
        { displayName: "Beto", completed: 30 },
      ]),
      "1. Ana — 42\n2. Beto — 30",
    )
  })
})

describe("buildRankingVars", () => {
  it("sums total across all rows and counts participants", () => {
    const vars = buildRankingVars({
      fecha: "2026-01-05",
      hora: "11:15",
      rows: [
        { displayName: "Ana", completed: 10 },
        { displayName: "Beto", completed: 5 },
      ],
    })
    assert.equal(vars.total, 15)
    assert.equal(vars.participantes, 2)
    assert.equal(vars.fecha, "2026-01-05")
    assert.match(String(vars.ranking), /1\. Ana — 10/)
  })
})

describe("buildPendingVars", () => {
  it("exposes the pending count, threshold, date and time", () => {
    assert.deepEqual(buildPendingVars({ fecha: "2026-01-05", hora: "10:00", pendientes: 12, umbral: 10 }), {
      fecha: "2026-01-05",
      hora: "10:00",
      pendientes: 12,
      umbral: 10,
    })
  })
})

describe("shouldAlert (edge-trigger)", () => {
  it("fires crossing up, stays quiet while above, re-arms after dropping", () => {
    assert.deepEqual(shouldAlert(11, 10, false), { alert: true, nextAbove: true })
    assert.deepEqual(shouldAlert(12, 10, true), { alert: false, nextAbove: true })
    assert.deepEqual(shouldAlert(10, 10, true), { alert: false, nextAbove: false })
    assert.deepEqual(shouldAlert(3, 10, false), { alert: false, nextAbove: false })
  })
})

describe("isPendingPollWindow", () => {
  it("weekdays 09:15–17:35 inclusive", () => {
    assert.equal(isPendingPollWindow(MON(9, 14)), false)
    assert.equal(isPendingPollWindow(MON(9, 15)), true)
    assert.equal(isPendingPollWindow(MON(17, 35)), true)
    assert.equal(isPendingPollWindow(MON(17, 36)), false)
  })

  it("blocks the 13:00–14:00 band", () => {
    assert.equal(isPendingPollWindow(MON(12, 59)), true)
    assert.equal(isPendingPollWindow(MON(13, 0)), false)
    assert.equal(isPendingPollWindow(MON(13, 59)), false)
    assert.equal(isPendingPollWindow(MON(14, 0)), true)
  })

  it("saturday 09:00–13:00 inclusive", () => {
    assert.equal(isPendingPollWindow(SAT(8, 59)), false)
    assert.equal(isPendingPollWindow(SAT(9, 0)), true)
    assert.equal(isPendingPollWindow(SAT(13, 0)), true)
    assert.equal(isPendingPollWindow(SAT(13, 1)), false)
  })

  it("never on sunday", () => {
    assert.equal(isPendingPollWindow(SUN(12, 0)), false)
  })
})

describe("rankingCutFor", () => {
  it("weekdays resolve temporal then cierre within the 15-min grace", () => {
    assert.equal(rankingCutFor(MON(11, 15), TIMES), "temporal")
    assert.equal(rankingCutFor(MON(11, 29), TIMES), "temporal")
    assert.equal(rankingCutFor(MON(11, 30), TIMES), null)
    assert.equal(rankingCutFor(MON(17, 0), TIMES), "cierre")
    assert.equal(rankingCutFor(MON(17, 14), TIMES), "cierre")
    assert.equal(rankingCutFor(MON(17, 15), TIMES), null)
    assert.equal(rankingCutFor(MON(9, 0), TIMES), null)
  })

  it("saturday has a single cut and sunday none", () => {
    assert.equal(rankingCutFor(SAT(12, 0), TIMES), "saturday")
    assert.equal(rankingCutFor(SAT(11, 0), TIMES), null)
    assert.equal(rankingCutFor(SUN(12, 0), TIMES), null)
  })
})

describe("parseHHMM / artHHMM", () => {
  it("parses valid times and rejects invalid ones", () => {
    assert.deepEqual(parseHHMM("11:15"), { hour: 11, minute: 15 })
    assert.deepEqual(parseHHMM("9:05"), { hour: 9, minute: 5 })
    assert.equal(parseHHMM("24:00"), null)
    assert.equal(parseHHMM("11:60"), null)
    assert.equal(parseHHMM("nope"), null)
  })

  it("formats an instant as ART HH:MM", () => {
    assert.equal(artHHMM(MON(9, 5)), "09:05")
  })
})
