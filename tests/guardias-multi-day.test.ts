/**
 * Verificación del caso EXCLUSIVO del pedido Meli (2026-11-04): guardias de
 * sábado 7, domingo 8, lunes 9 y martes 10 de noviembre, 9 a 13 hs.
 *
 * Camino completo, de punta a punta y sin DB:
 *   texto de la encuesta → días del poll → ventana (`resolveGuardiasWindow`)
 *   → columnas del Armado (`LINEUP_KEY_BY_WINDOW_DAY`)
 *   → candidatos por día (`candidateAvailability` / `validDaysForCandidate`).
 *
 * Y el contracaso: un poll de finde normal (o con un solo día extra) sigue
 * dando 2 (o 3) días — el cambio NO se aplica a otros findes.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { pollWindowDates } from "@/lib/services/slack-weekend-poll"
import { isValidWeekendKey, resolveGuardiasWindow } from "@/lib/actions/guardias-board-core"
import { candidateAvailability, type AvailabilityDay } from "@/lib/domain/weekend-availability"
import {
  LINEUP_KEY_BY_WINDOW_DAY,
  availabilityDayOfDate,
  poolPresence,
  validDaysForCandidate,
} from "@/components/feature/guardias/guardias-board"
import type { GuardiasCandidate } from "@/components/feature/guardias/guardias-board"

const SAT = "2026-11-07"
const SUN = "2026-11-08"
const MON = "2026-11-09"
const TUE = "2026-11-10"

const SURVEY_TEXT = [
  "Buenas! <!channel>",
  "Este Sabado 7, Domingo 8, lunes 9 y Martes 10 de Noviembre.",
  "Horario 9 a 13 hs",
  ":large_yellow_circle: Sábado",
  ":large_orange_circle: Domingo",
  ":large_blue_circle: Lunes",
  ":white_circle: Martes",
  ":red_circle: Ningún día disponible",
].join("\n")

const poll = {
  saturdayDate: SAT,
  sundayDate: SUN,
  extraDate: null as string | null,
  rawText: SURVEY_TEXT,
  scannedAt: "2026-11-04T12:00:00.000Z",
}

function candidate(overrides: Partial<GuardiasCandidate>): GuardiasCandidate {
  return {
    personId: "persona-1",
    displayName: "Persona 1",
    slackUserId: "U1",
    choice: "both",
    availableDays: null,
    conflict: false,
    workedLastSaturday: false,
    workedLastSunday: false,
    ...overrides,
  }
}

describe("guardias 7-10 nov: armado y candidatos en los 4 días", () => {
  const dayDates = pollWindowDates({ ...poll, days: [] })
  const window = resolveGuardiasWindow(SAT, SUN, new Set([MON]), dayDates)

  it("la ventana tiene sábado, domingo, lunes y martes en orden", () => {
    assert.deepEqual(dayDates, [SAT, SUN, MON, TUE])
    assert.deepEqual(window.days, ["saturday", "sunday", "monday", "tuesday"])
    assert.equal(window.startDate, SAT)
    assert.equal(window.endDate, TUE, "el tablero no se cierra el lunes")
    assert.equal(isValidWeekendKey(window.weekendKey), true)
  })

  it("el Armado recibe 4 columnas: sab, dom, lun, mar", () => {
    const columns = window.days.map((day) => LINEUP_KEY_BY_WINDOW_DAY[day])
    assert.deepEqual(columns, ["sab", "dom", "lun", "mar"])
  })

  it("cada fecha extra mapea a su día real (el martes ya no cae en lunes)", () => {
    assert.equal(availabilityDayOfDate(SAT, MON), "monday")
    assert.equal(availabilityDayOfDate(SAT, TUE), "tuesday")
    assert.equal(availabilityDayOfDate(SAT, "2026-11-06"), "friday")
  })

  it("los candidatos se filtran por el día EXACTO de cada columna", () => {
    const onlyTuesday = candidate({ choice: "tuesday", availableDays: ["tuesday"] })
    assert.deepEqual(candidateAvailability(onlyTuesday, window.days as AvailabilityDay[]), ["tuesday"])
    assert.deepEqual(validDaysForCandidate(onlyTuesday, SAT, SUN, [MON, TUE]), [TUE])
    assert.deepEqual(validDaysForCandidate(onlyTuesday, SAT, SUN, [MON]), [], "no entra el lunes")

    const weekendOnly = candidate({ availableDays: ["saturday", "sunday"] })
    assert.deepEqual(validDaysForCandidate(weekendOnly, SAT, SUN, [MON, TUE]), [SAT, SUN])

    const allFour = candidate({ choice: "both", availableDays: ["saturday", "sunday", "monday", "tuesday"] })
    assert.deepEqual(validDaysForCandidate(allFour, SAT, SUN, [MON, TUE]), [SAT, SUN, MON, TUE])
  })
})

describe("el cambio no toca otros findes", () => {
  it("poll de finde normal (sin días extra) sigue en 2 días", () => {
    const plainText = "Este Sábado 14 y Domingo 15 de noviembre.\n:large_green_circle: Sábado\n:large_orange_circle: Domingo"
    const days = pollWindowDates({
      saturdayDate: "2026-11-14",
      sundayDate: "2026-11-15",
      extraDate: null,
      rawText: plainText,
      scannedAt: "2026-11-11T12:00:00.000Z",
      days: [],
    })
    const window = resolveGuardiasWindow("2026-11-14", "2026-11-15", new Set(), days)
    assert.deepEqual(window.days, ["saturday", "sunday"])
    assert.equal(window.endDate, "2026-11-15")
  })

  it("poll con feriado pegado (lunes) sigue en 3 días", () => {
    const threeDayText = "Este Sábado 7, Domingo 8 y lunes 9 de noviembre.\n:large_green_circle: Sábado y Domingo\n:large_blue_circle: Lunes"
    const days = pollWindowDates({ ...poll, rawText: threeDayText, days: [] })
    const window = resolveGuardiasWindow(SAT, SUN, new Set([MON]), days)
    assert.deepEqual(window.days, ["saturday", "sunday", "monday"])
    assert.equal(window.endDate, MON)
  })

  it("cuando days_json ya viene del poll, se usa tal cual", () => {
    assert.deepEqual(
      pollWindowDates({ ...poll, days: [SAT, SUN, MON, TUE] }),
      [SAT, SUN, MON, TUE],
    )
  })
})

describe("pool de Candidatos: quién entra en cada día y quién va a Otros", () => {
  const windowDays = ["saturday", "sunday", "monday", "tuesday"] as const

  it("disponible solo el martes entra en la columna del martes, NO en Otros", () => {
    const onlyTuesday = candidate({ choice: "tuesday", availableDays: ["tuesday"] })
    const presence = poolPresence(onlyTuesday, [...windowDays])
    assert.deepEqual(presence, { vie: false, sab: false, dom: false, lun: false, mar: true })
    assert.equal(Object.values(presence).some(Boolean), true, "no cae en Otros")
  })

  it("sin ningún día de la ventana va a Otros (no se lista en columnas)", () => {
    const onlyFriday = candidate({ choice: "friday", availableDays: ["friday"] })
    const presence = poolPresence(onlyFriday, [...windowDays])
    assert.equal(Object.values(presence).some(Boolean), false)
  })
})