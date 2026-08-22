/**
 * Rules engine de vacaciones — escenarios del spec VR-1..VR-6, VR-9.
 *
 * 100% offline (dominio puro, sin DB). Cubre: inicio lunes/válido e inválido,
 * corrección por feriado (lun→mar, lun+mar→mié, puente), feriado en medio,
 * spill de mes ≤ 3 / > 3, meses excluidos siempre inválidos, máximo de
 * bloques SOLO por config (max_blocks; seniority informativo, no gatea),
 * solapamiento de célula, preaviso de 30 días y fechas en el pasado.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  canEditOrCancel,
  daysBetween,
  noticeIssue,
  planVacationBlock,
  validateVacationRequest,
  vacationStatus,
  type VacationConfig,
} from "@/lib/domain/vacations"

const TODAY = "2026-08-22"
const NO_HOLIDAYS = new Set<string>()

const DEFAULT_CONFIG: VacationConfig = { seniorityYears: 0, maxBlocks: 2 }

function validate(input: {
  startDate: string
  blocks?: number
  config?: VacationConfig
  cellRanges?: Array<{ start: string; end: string }>
  holidays?: ReadonlySet<string>
}) {
  return validateVacationRequest({
    startDate: input.startDate,
    blocks: input.blocks ?? 1,
    config: input.config ?? DEFAULT_CONFIG,
    cellRanges: input.cellRanges ?? [],
    holidays: input.holidays ?? NO_HOLIDAYS,
    today: TODAY,
  })
}

function codes(result: ReturnType<typeof validate>): string[] {
  return result.issues.map((issue) => issue.code)
}

describe("VR-1 — bloques de 7 días (lun→dom)", () => {
  it("inicio lunes en mes habilitado → aceptado con start lunes y end domingo (7 días)", () => {
    const result = validate({ startDate: "2026-10-05", blocks: 1 })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.startDate, "2026-10-05")
    assert.equal(result.plan?.endDate, "2026-10-11") // domingo
    assert.equal(result.plan?.reintegrationDate, "2026-10-12")
    assert.equal(daysBetween("2026-10-05", "2026-10-11"), 6)
  })

  it("inicio que no es lunes (ni día corrido por feriado) → rechazado", () => {
    const result = validate({ startDate: "2026-10-08" }) // jueves
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-monday"])
  })

  it("martes sin lunes feriado previo → rechazado (no es corrección)", () => {
    const result = validate({ startDate: "2026-10-06" }) // martes, lunes 05 normal
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-monday"])
  })
})

describe("VR-2 — corrección por feriado", () => {
  it("lunes feriado → arranca martes, termina lunes siguiente, reincorporación martes siguiente", () => {
    const holidays = new Set(["2026-12-07"]) // puente de diciembre
    const result = validate({ startDate: "2026-12-07", holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.startDate, "2026-12-08")
    assert.equal(result.plan?.endDate, "2026-12-14") // lunes siguiente (7 días)
    assert.equal(result.plan?.reintegrationDate, "2026-12-15")
    assert.deepEqual(result.plan?.correction, { monday: "2026-12-07", holidayDates: ["2026-12-07"] })
  })

  it("lunes y martes feriados → arranca miércoles", () => {
    const holidays = new Set(["2027-02-08", "2027-02-09"]) // Carnaval 2027
    const result = validate({ startDate: "2027-02-08", holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.startDate, "2027-02-10")
    assert.equal(result.plan?.endDate, "2027-02-16")
    assert.deepEqual(result.plan?.correction?.holidayDates, ["2027-02-08", "2027-02-09"])
  })

  it("puente (tipo 'puente') corre el bloque como día no laborable", () => {
    const holidays = new Set(["2026-12-07"]) // puente turístico
    const plan = planVacationBlock("2026-12-07", 1, holidays)
    assert.equal(plan.startDate, "2026-12-08")
  })

  it("feriado en medio del bloque → no corre, mantiene fin domingo", () => {
    const holidays = new Set(["2026-10-12"]) // feriado dentro del bloque
    const result = validate({ startDate: "2026-10-05", blocks: 2, holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.startDate, "2026-10-05") // sin corrección
    assert.equal(result.plan?.endDate, "2026-10-18") // domingo
    assert.equal(result.plan?.correction, undefined)
  })

  it("lunes feriado con 2 bloques → martes + 13 días (14 días corridos)", () => {
    const holidays = new Set(["2026-12-07"])
    const result = validate({ startDate: "2026-12-07", blocks: 2, holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.startDate, "2026-12-08")
    assert.equal(result.plan?.endDate, "2026-12-21")
    assert.equal(daysBetween("2026-12-08", "2026-12-21"), 13)
  })

  it("un día feriado en un lunes de otra semana no afecta bloques de otras fechas", () => {
    const holidays = new Set(["2026-10-12"])
    const result = validate({ startDate: "2026-10-19", holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.startDate, "2026-10-19")
  })
})

describe("VR-3 — duración y máximo por configuración (max_blocks)", () => {
  it("configuración default + 2 bloques (14 días) → válido", () => {
    const result = validate({ startDate: "2026-10-05", blocks: 2, config: DEFAULT_CONFIG })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.endDate, "2026-10-18")
  })

  it("max_blocks=3 → 3 bloques válido aunque la antigüedad sea 0 (seniority no gatea)", () => {
    const config: VacationConfig = { seniorityYears: 0, maxBlocks: 3 }
    const result = validate({ startDate: "2026-10-05", blocks: 3, config })
    assert.equal(result.ok, true)
    assert.equal(result.plan?.endDate, "2026-10-25")
  })

  it("max_blocks=2 → 3 bloques rechazado (too-many-blocks)", () => {
    const result = validate({ startDate: "2026-10-05", blocks: 3, config: DEFAULT_CONFIG })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
  })

  it("seniority_years alto NO habilita 3 bloques si max_blocks=2 (dato informativo)", () => {
    const config: VacationConfig = { seniorityYears: 10, maxBlocks: 2 }
    const result = validate({ startDate: "2026-10-05", blocks: 3, config })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
  })

  it("2 bloques con max_blocks=3 → válido (sin requisito de antigüedad)", () => {
    const config: VacationConfig = { seniorityYears: 0, maxBlocks: 3 }
    const result = validate({ startDate: "2026-10-05", blocks: 2, config })
    assert.equal(result.ok, true)
  })
})

describe("VR-4 — meses habilitados y cruce de mes", () => {
  it("spill de 3 días corridos en mes siguiente habilitado → válido", () => {
    const result = validate({ startDate: "2026-12-28", blocks: 1 }) // 28/12 → 03/01
    assert.equal(result.ok, true)
    assert.equal(result.plan?.endDate, "2027-01-03")
  })

  it("spill de más de 3 días → rechazado (month-spill)", () => {
    const result = validate({ startDate: "2026-12-28", blocks: 2 }) // 28/12 → 10/01 (10 días)
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["month-spill"])
  })

  it("mes excluido (nov-2026) siempre inválido, aun con spill ≤ 3", () => {
    const result = validate({ startDate: "2026-10-26", blocks: 1 }) // toca 1 día de nov
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["excluded-month"])
  })

  it("mes excluido (may-2027) siempre inválido, aun con spill ≤ 3", () => {
    const result = validate({ startDate: "2027-04-26", blocks: 1 }) // toca 2 días de may
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["excluded-month"])
  })

  it("bloque que inicia en mes excluido → rechazado", () => {
    const result = validate({ startDate: "2026-11-23", blocks: 1 })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["excluded-month"])
  })

  it("mes no habilitado (sep-2027+) → rechazado", () => {
    const result = validate({ startDate: "2027-09-06", blocks: 1 })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-enabled-month"])
  })

  it("bloque que toca mes no habilitado (sep-2027) → rechazado aunque el inicio sea válido", () => {
    const result = validate({ startDate: "2027-08-30", blocks: 1 }) // 30/08 → 05/09
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-enabled-month"])
  })
})

describe("VR-5 — sin solapamiento de célula (pre-check)", () => {
  it("sin pedidos solapados en la célula → aceptado", () => {
    const result = validate({ startDate: "2026-10-05", cellRanges: [{ start: "2026-09-01", end: "2026-09-30" }] })
    assert.equal(result.ok, true)
  })

  it("compañero de la misma célula ya tiene el bloque → rechazado (cell-overlap)", () => {
    const result = validate({
      startDate: "2026-10-05",
      cellRanges: [{ start: "2026-10-07", end: "2026-10-20" }],
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["cell-overlap"])
  })

  it("rango que toca justo el borde (termina el día anterior) → no solapa", () => {
    const result = validate({
      startDate: "2026-10-05",
      cellRanges: [{ start: "2026-09-20", end: "2026-10-04" }],
    })
    assert.equal(result.ok, true)
  })
})

describe("VR-9 + edge cases", () => {
  it("fecha de inicio en el pasado → rechazado (start-in-past)", () => {
    const result = validate({ startDate: "2026-08-01" })
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("start-in-past"))
  })

  it("preaviso: 30 días exactos → editable; 29 → bloqueado", () => {
    assert.equal(canEditOrCancel("2026-08-22", "2026-09-21"), true) // 30 días
    assert.equal(canEditOrCancel("2026-08-22", "2026-09-20"), false) // 29 días
    const issue = noticeIssue("2026-08-22", "2026-09-20")
    assert.equal(issue?.code, "notice-too-short")
    assert.equal(noticeIssue("2026-08-22", "2026-09-21"), null)
  })

  it("estado derivado (D3): cancelled → rejected → approved (ambas) → pending", () => {
    assert.equal(vacationStatus({ statusSupervisor: "pending", statusPm: "pending", cancelledAt: "2026-10-01T00:00:00Z" }), "cancelled")
    assert.equal(vacationStatus({ statusSupervisor: "rejected", statusPm: "approved", cancelledAt: null }), "rejected")
    assert.equal(vacationStatus({ statusSupervisor: "approved", statusPm: "approved", cancelledAt: null }), "approved")
    assert.equal(vacationStatus({ statusSupervisor: "approved", statusPm: "pending", cancelledAt: null }), "pending")
  })

  it("override 2027: Güemes 21/6 y San Martín 16/8 como lunes feriado corren el bloque", () => {
    const holidays = new Set(["2027-06-21", "2027-08-16"])
    const guemes = validate({ startDate: "2027-06-21", holidays })
    assert.equal(guemes.plan?.startDate, "2027-06-22")
    const sanMartin = validate({ startDate: "2027-08-16", holidays })
    assert.equal(sanMartin.plan?.startDate, "2027-08-17")
  })
})