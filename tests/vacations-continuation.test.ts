/**
 * Continuación consecutiva (edge case de feriado): cuando el plan de un ancla
 * lunes se superpone con el rango REAL del bloque anterior (el anterior se
 * corrió por feriado y el ancla siguiente cae dentro de su semana), el bloque
 * arranca el día después de que termina el anterior (start = prev.end + 1,
 * end = start + 6) con `continuation.previousEndDate` — nunca se solapan días
 * reales. Determinista: feriados explícitos, sin depender del service real.
 *
 * Fixture: Carnaval 2027 — lunes 08/02 y martes 09/02 feriados → el bloque del
 * lunes 08 corre a miércoles 10/02..martes 16/02.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  planVacationBlock,
  planVacationBlocks,
  validateVacationRequest,
  type VacationBlockInput,
  type VacationConfig,
} from "@/lib/domain/vacations"

const TODAY = "2026-08-22"
const HOLIDAYS_CARNIVAL = new Set(["2027-02-08", "2027-02-09"])

const DEFAULT_CONFIG: VacationConfig = { seniorityYears: 0, maxBlocks: 2 }

function validate(input: {
  blocks: VacationBlockInput[]
  config?: VacationConfig
  cellRanges?: Array<{ start: string; end: string }>
  holidays?: ReadonlySet<string>
}) {
  return validateVacationRequest({
    blocks: input.blocks,
    config: input.config ?? DEFAULT_CONFIG,
    cellRanges: input.cellRanges ?? [],
    holidays: input.holidays ?? new Set<string>(),
    today: TODAY,
  })
}

function codes(result: ReturnType<typeof validate>): string[] {
  return result.issues.map((issue) => issue.code)
}

describe("Continuación consecutiva tras corrimiento por feriado", () => {
  it("bloque único con lunes y martes feriados → ok, plan 10..16 con correction y SIN continuation", () => {
    const result = validate({ blocks: [{ startDate: "2027-02-08" }], holidays: HOLIDAYS_CARNIVAL })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-02-10")
    assert.equal(result.plans[0].endDate, "2027-02-16")
    assert.equal(result.plans[0].reintegrationDate, "2027-02-17")
    assert.deepEqual(result.plans[0].correction, {
      monday: "2027-02-08",
      holidayDates: ["2027-02-08", "2027-02-09"],
    })
    assert.equal(result.plans[0].continuation, undefined)
    // Referencia del planificador puro: mismo resultado que el engine.
    const pure = planVacationBlocks(["2027-02-08"], HOLIDAYS_CARNIVAL)
    assert.deepEqual(pure[0], result.plans[0])
    assert.equal(planVacationBlock("2027-02-08", HOLIDAYS_CARNIVAL).startDate, "2027-02-10")
  })

  it("ancla 15/02 cae dentro del bloque anterior (10..16) → continúa 17..23 con continuation", () => {
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }, { startDate: "2027-02-15" }],
      holidays: HOLIDAYS_CARNIVAL,
    })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-02-10")
    assert.equal(result.plans[0].endDate, "2027-02-16")
    assert.equal(result.plans[1].startDate, "2027-02-17")
    assert.equal(result.plans[1].endDate, "2027-02-23")
    assert.equal(result.plans[1].reintegrationDate, "2027-02-24")
    assert.deepEqual(result.plans[1].continuation, { previousEndDate: "2027-02-16" })
    // La continuación NO es una corrección por feriado.
    assert.equal(result.plans[1].correction, undefined)
    // Sin fricción de reglas: ni overlap entre bloques ni not-monday.
    assert.ok(!codes(result).includes("block-overlap"))
    assert.ok(!codes(result).includes("not-monday"))
  })

  it("ancla 22/02 NO cae dentro del bloque anterior → plan 22..28 sin continuation", () => {
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }, { startDate: "2027-02-22" }],
      holidays: HOLIDAYS_CARNIVAL,
    })
    assert.equal(result.ok, true)
    assert.equal(result.plans[1].startDate, "2027-02-22")
    assert.equal(result.plans[1].endDate, "2027-02-28")
    assert.equal(result.plans[1].continuation, undefined)
  })

  it("ancla ANTERIOR al bloque previo no se corre (overlap bilateral): 30/08 + 23/08 quedan como elegidos", () => {
    // Bloque 1: lunes 30/08/2027 → 05/09. Bloque 2: lunes 23/08 → 29/08.
    // El one-sided check corría el bloque 2 a septiembre ("mes no habilitado").
    const result = validate({
      blocks: [{ startDate: "2027-08-30" }, { startDate: "2027-08-23" }],
      holidays: new Set<string>(),
    })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-08-30")
    assert.equal(result.plans[0].endDate, "2027-09-05")
    assert.equal(result.plans[0].continuation, undefined)
    assert.equal(result.plans[1].startDate, "2027-08-23")
    assert.equal(result.plans[1].endDate, "2027-08-29")
    assert.equal(result.plans[1].continuation, undefined)
    assert.ok(!codes(result).includes("block-overlap"))
    assert.ok(!codes(result).includes("not-enabled-month"))
  })

  it("cadena de tres: 10..16 → 17..23 → 24..30 (el tercero también continúa)", () => {
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }, { startDate: "2027-02-15" }, { startDate: "2027-02-22" }],
      holidays: HOLIDAYS_CARNIVAL,
      config: { seniorityYears: 0, maxBlocks: 3 },
    })
    assert.equal(result.ok, true)
    assert.deepEqual(result.plans.map((plan) => plan.startDate), ["2027-02-10", "2027-02-17", "2027-02-24"])
    assert.deepEqual(result.plans.map((plan) => plan.endDate), ["2027-02-16", "2027-02-23", "2027-03-02"])
    assert.deepEqual(result.plans[1].continuation, { previousEndDate: "2027-02-16" })
    assert.deepEqual(result.plans[2].continuation, { previousEndDate: "2027-02-23" })
  })

  it("sin feriados: bloques adyacentes normales → sin continuation", () => {
    const result = validate({
      blocks: [{ startDate: "2027-02-01" }, { startDate: "2027-02-08" }],
      holidays: new Set<string>(),
    })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-02-01")
    assert.equal(result.plans[0].endDate, "2027-02-07")
    assert.equal(result.plans[1].startDate, "2027-02-08")
    assert.equal(result.plans[1].endDate, "2027-02-14")
    assert.equal(result.plans[1].continuation, undefined)
  })

  it("cell-overlap corre sobre el rango de bloqueo (exclEnd): 15..16 es día prestado del bloque 0", () => {
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }, { startDate: "2027-02-15" }],
      holidays: HOLIDAYS_CARNIVAL,
      cellRanges: [{ start: "2027-02-15", end: "2027-02-16" }],
    })
    // El bloque 0 (10..16 corrido por feriado) solo BLOQUEA hasta su exclEnd
    // (14): 15..16 son días prestados → no choca contra la celda. El bloque 1
    // continuado (17..23) tampoco toca 15..16 → sin cell-overlap en ninguno.
    assert.ok(!result.issues.some((issue) => issue.code === "cell-overlap"))
  })

  it("cell-overlap se sigue detectando sobre el rango REAL del bloque continuado", () => {
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }, { startDate: "2027-02-15" }],
      holidays: HOLIDAYS_CARNIVAL,
      cellRanges: [{ start: "2027-02-17", end: "2027-02-23" }],
    })
    assert.equal(result.ok, false)
    const firstError = result.issues.find((issue) => issue.severity === "error")
    assert.equal(firstError?.code, "cell-overlap")
    assert.equal(firstError?.blockIndex, 1)
  })

  it("salvedad: bloque corrido por feriado NO choca por sus días prestados", () => {
    // A pide la semana del 15/02 (15..21). B quiere el lunes 08/02 (feriado
    // lun+mar) → plan 10..16: los días 15 y 16 son "prestados" del corrimiento
    // y no bloquean — la superposición es la salvedad, B puede pedir.
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }],
      holidays: HOLIDAYS_CARNIVAL,
      cellRanges: [{ start: "2027-02-15", end: "2027-02-21" }],
    })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-02-10")
    assert.equal(result.plans[0].endDate, "2027-02-16")
    assert.ok(!result.issues.some((issue) => issue.code === "cell-overlap"))
  })

  it("sin salvedad: el solapamiento REAL de un bloque corrido sigue bloqueado", () => {
    // Otro miembro tiene 12..14 (dentro del rango de bloqueo real 10..14).
    const result = validate({
      blocks: [{ startDate: "2027-02-08" }],
      holidays: HOLIDAYS_CARNIVAL,
      cellRanges: [{ start: "2027-02-12", end: "2027-02-14" }],
    })
    assert.equal(result.ok, false)
    assert.ok(result.issues.some((issue) => issue.code === "cell-overlap"))
  })
})