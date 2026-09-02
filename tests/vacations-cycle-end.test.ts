/**
 * Fin del ciclo de vacaciones (regla del usuario): la semana del último
 * lunes de agosto 2027 (30/08) termina en septiembre — fuera del ciclo
 * habilitado (hasta 2027-08 inclusive) — y NO se puede pedir, aunque su
 * inicio toque un mes habilitado. Los últimos lunes de meses EXCLUIDOS
 * (30/11/2026, 31/05/2027) siguen valiendo porque terminan en el mes
 * habilitado siguiente (regresión).
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { isWeekEnabled, validateVacationRequest } from "@/lib/domain/vacations"

const NO_HOLIDAYS = new Set<string>()

function validate(monday: string) {
  return validateVacationRequest({
    blocks: [{ startDate: monday }],
    config: { seniorityYears: 0, maxBlocks: 2 },
    cellRanges: [],
    holidays: NO_HOLIDAYS,
    today: "2026-09-01", // antelación siempre OK para 2027
  })
}

describe("isWeekEnabled — fin del ciclo (regla del usuario)", () => {
  it("el lunes 30/08/2027 NO está habilitado (termina en septiembre)", () => {
    assert.equal(isWeekEnabled("2027-08-30"), false)
  })

  it("el lunes 23/08/2027 está habilitado (termina dentro de agosto)", () => {
    assert.equal(isWeekEnabled("2027-08-23"), true)
  })

  it("regresión: los últimos lunes de meses EXCLUIDOS siguen valiendo (30/11/2026, 31/05/2027)", () => {
    assert.equal(isWeekEnabled("2026-11-30"), true)
    assert.equal(isWeekEnabled("2027-05-31"), true)
  })
})

describe("validateVacationRequest — bloque del 30/08/2027 rechazado", () => {
  it("rechaza el bloque ancla 30/08/2027 con not-enabled-month", () => {
    const result = validate("2027-08-30")
    assert.equal(result.ok, false)
    const issue = result.issues.find((i) => i.code === "not-enabled-month")
    assert.ok(issue, "debería emitir not-enabled-month")
    assert.match(issue.message, /septiembre 2027/)
  })

  it("acepta el bloque ancla 23/08/2027 (última semana completa del ciclo)", () => {
    const result = validate("2027-08-23")
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-08-23")
    assert.equal(result.plans[0].endDate, "2027-08-29")
  })
})