/**
 * Carnaval 2027 + semana consecutiva inmediata — regla del ancla +7.
 *
 * Regla confirmada: si un ancla es EXACTAMENTE la semana siguiente del ancla
 * previo (anchor = prevAnchor + 7), el bloque se planifica como semana
 * COMPLETA del ancla SIN corrimiento por feriado — la persona ya está de
 * vacaciones desde la semana anterior, el feriado cae dentro de sus
 * vacaciones continuas y no hay nada que correr. La corrección por feriado
 * sigue aplicando a bloques sueltos o salteados, y la continuación
 * consecutiva (tras un previo corrido) sigue funcionando igual.
 *
 * Caso: carnaval 2027 = lunes 08/02 y martes 09/02.
 *  1. Anclas 01/02 + 08/02 → bloques 1..7 y 8..14 (SIN corrimiento; antes
 *     era un BUG que el segundo saliera 10..16).
 *  2. Ancla 08/02 suelto → 10..16 con warning holiday-correction (regresión
 *     del comportamiento actual).
 *  3. Anclas 25/01 + 08/02 (salteado) → el segundo SÍ corre a 10..16.
 *  4. Anclas 08/02 + 15/02 → 10..16 y 17..23 con continuation (regresión de
 *     la continuación existente).
 *  5. Consecutivo sin feriado: anclas 01/02 + 08/02 sin holidays → 1..7 y
 *     8..14 limpios.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { planVacationBlocks, validateVacationRequest } from "@/lib/domain/vacations"

/** Carnaval 2027: lunes 08/02 y martes 09/02. */
const CARNIVAL_2027 = new Set(["2027-02-08", "2027-02-09"])

/** Hoy lejano: todos los anclas del caso quedan ≥ 30 días de antelación. */
const TODAY = "2026-09-01"

function validate(anchors: string[], holidays: ReadonlySet<string> = CARNIVAL_2027) {
  return validateVacationRequest({
    blocks: anchors.map((startDate) => ({ startDate })),
    config: { seniorityYears: 1, maxBlocks: 2 },
    cellRanges: [],
    holidays,
    today: TODAY,
  })
}

function codes(result: ReturnType<typeof validate>): string[] {
  return result.issues.map((issue) => issue.code)
}

describe("carnaval 2027 — semana consecutiva inmediata (ancla = prevAnchor + 7)", () => {
  it("anclas 01/02 + 08/02: el bloque 2 es la semana COMPLETA 8..14 sin corrimiento ni warning", () => {
    const plans = planVacationBlocks(["2027-02-01", "2027-02-08"], CARNIVAL_2027)

    assert.deepEqual(
      { startDate: plans[0].startDate, endDate: plans[0].endDate, reintegrationDate: plans[0].reintegrationDate },
      { startDate: "2027-02-01", endDate: "2027-02-07", reintegrationDate: "2027-02-08" },
    )
    assert.equal(plans[0].correction, undefined)
    assert.equal(plans[0].continuation, undefined)

    // La semana siguiente es consecutiva inmediata → semana completa 8..14,
    // SIN corrimiento por el feriado del lunes 08/02 (el feriado cae dentro
    // de vacaciones ya empezadas).
    assert.deepEqual(
      { startDate: plans[1].startDate, endDate: plans[1].endDate, reintegrationDate: plans[1].reintegrationDate },
      { startDate: "2027-02-08", endDate: "2027-02-14", reintegrationDate: "2027-02-15" },
    )
    assert.equal(plans[1].correction, undefined, "el bloque consecutivo no se corre por feriado")
    assert.equal(plans[1].continuation, undefined, "no es continuación: no se superpone con el previo")

    // Engine: pedido válido, sin warning de corrección ni solapamiento.
    const result = validate(["2027-02-01", "2027-02-08"])
    assert.equal(result.ok, true)
    assert.ok(!result.issues.some((issue) => issue.code === "holiday-correction"), "no debe avisar corrección por feriado")
    assert.ok(!result.issues.some((issue) => issue.code === "block-overlap"), "8..14 no se superpone con 1..7")
  })

  it("ancla 08/02 suelto (PRIMER bloque): sí corre a 10..16 con warning holiday-correction", () => {
    const plans = planVacationBlocks(["2027-02-08"], CARNIVAL_2027)

    assert.equal(plans[0].startDate, "2027-02-10")
    assert.equal(plans[0].endDate, "2027-02-16")
    assert.equal(plans[0].reintegrationDate, "2027-02-17")
    assert.deepEqual(plans[0].correction, {
      monday: "2027-02-08",
      holidayDates: ["2027-02-08", "2027-02-09"],
    })

    const result = validate(["2027-02-08"])
    assert.equal(result.ok, true, "el corrimiento es warning, no error")
    const warning = result.issues.find((issue) => issue.code === "holiday-correction")
    assert.ok(warning, "debe avisar la corrección por feriado")
    assert.equal(warning?.blockIndex, 0)
    assert.equal(warning?.severity, "warning")
  })

  it("anclas 25/01 + 08/02 (SALTEADO): la corrección por feriado sigue aplicando → 10..16", () => {
    const plans = planVacationBlocks(["2027-01-25", "2027-02-08"], CARNIVAL_2027)

    // 25/01 + 7 = 01/02 ≠ 08/02 → NO es semana consecutiva inmediata.
    assert.equal(plans[0].startDate, "2027-01-25")
    assert.equal(plans[1].startDate, "2027-02-10", "el bloque salteado sí se corre por el feriado")
    assert.equal(plans[1].endDate, "2027-02-16")
    assert.deepEqual(plans[1].correction, {
      monday: "2027-02-08",
      holidayDates: ["2027-02-08", "2027-02-09"],
    })

    const result = validate(["2027-01-25", "2027-02-08"])
    assert.equal(result.ok, true)
    assert.ok(
      result.issues.some((issue) => issue.code === "holiday-correction" && issue.blockIndex === 1),
      "el bloque salteado debe avisar la corrección",
    )
  })

  it("anclas 08/02 + 15/02: el previo corre a 10..16 y el consecutivo CONTINÚA 17..23 (regresión)", () => {
    const plans = planVacationBlocks(["2027-02-08", "2027-02-15"], CARNIVAL_2027)

    assert.equal(plans[0].startDate, "2027-02-10")
    assert.deepEqual(plans[0].correction, {
      monday: "2027-02-08",
      holidayDates: ["2027-02-08", "2027-02-09"],
    })

    // 15/02 es la semana siguiente de 08/02 → plan limpio 15..21, pero se
    // superpone con el rango REAL del previo (10..16) → continuación 17..23.
    assert.equal(plans[1].startDate, "2027-02-17")
    assert.equal(plans[1].endDate, "2027-02-23")
    assert.equal(plans[1].reintegrationDate, "2027-02-24")
    assert.deepEqual(plans[1].continuation, { previousEndDate: "2027-02-16" })
    assert.equal(plans[1].correction, undefined, "la continuación no es una corrección por feriado")

    // Warning SOLO en el bloque 1 (el que se corrió de verdad), nunca en el 2.
    const result = validate(["2027-02-08", "2027-02-15"])
    assert.equal(result.ok, true)
    assert.deepEqual(
      result.issues.filter((issue) => issue.code === "holiday-correction").map((issue) => issue.blockIndex),
      [0],
      "solo el bloque corrido avisa holiday-correction",
    )
  })

  it("consecutivo sin feriado: anclas 01/02 + 08/02 sin holidays → 1..7 y 8..14 limpios", () => {
    const plans = planVacationBlocks(["2027-02-01", "2027-02-08"], new Set())

    assert.equal(plans[0].startDate, "2027-02-01")
    assert.equal(plans[0].endDate, "2027-02-07")
    assert.equal(plans[1].startDate, "2027-02-08")
    assert.equal(plans[1].endDate, "2027-02-14")
    assert.equal(plans[1].correction, undefined)
    assert.equal(plans[1].continuation, undefined)

    const result = validate(["2027-02-01", "2027-02-08"], new Set())
    assert.equal(result.ok, true)
    assert.deepEqual(codes(result), [], "sin holidays no debe haber ningún issue")
  })
})