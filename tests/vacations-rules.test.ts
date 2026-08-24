/**
 * Rules engine de vacaciones multi-bloque — escenarios del spec VR-1..VR-6,
 * VR-9 + regla confirmada de bloques consecutivos/salteados.
 *
 * 100% offline (dominio puro, sin DB). Cubre: inicio lunes/válido e inválido,
 * corrección por feriado (lun→mar, lun+mar→mié, puente), feriado en medio,
 * mes de inicio habilitado/excluido (mes diferido LIBRE: el bloque puede
 * terminar en el mes siguiente sin restricción),
 * máximo de bloques SOLO por config (max_blocks; seniority informativo, no
 * gatea), bloques salteados/consecutivos válidos, solapamiento entre bloques
 * del mismo pedido, solapamiento de célula, preaviso de 30 días per-bloque y
 * fechas en el pasado.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  blockConflictEnd,
  blocksNoticeIssue,
  canEditOrCancel,
  daysBetween,
  noticeIssue,
  planVacationBlock,
  validateVacationRequest,
  vacationStatus,
  type VacationBlockInput,
  type VacationConfig,
} from "@/lib/domain/vacations"

const TODAY = "2026-08-22"
const NO_HOLIDAYS = new Set<string>()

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
    holidays: input.holidays ?? NO_HOLIDAYS,
    today: TODAY,
  })
}

function codes(result: ReturnType<typeof validate>): string[] {
  return result.issues.map((issue) => issue.code)
}

/** Shorthand: un solo bloque. */
function one(startDate: string, overrides: Omit<Parameters<typeof validate>[0], "blocks"> = {}) {
  return validate({ ...overrides, blocks: [{ startDate }] })
}

describe("VR-1 — bloques de 7 días (lun→dom)", () => {
  it("inicio lunes en mes habilitado → aceptado con start lunes y end domingo (7 días)", () => {
    const result = one("2026-10-05")
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2026-10-05")
    assert.equal(result.plans[0].endDate, "2026-10-11") // domingo
    assert.equal(result.plans[0].reintegrationDate, "2026-10-12")
    assert.equal(daysBetween("2026-10-05", "2026-10-11"), 6)
  })

  it("inicio que no es lunes (ni día corrido por feriado) → rechazado", () => {
    const result = one("2026-10-08") // jueves
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-monday"])
    assert.match(result.issues[0].message, /Bloque 1/)
  })

  it("martes sin lunes feriado previo → rechazado (no es corrección)", () => {
    const result = one("2026-10-06") // martes, lunes 05 normal
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-monday"])
  })
})

describe("VR-2 — corrección por feriado", () => {
  it("lunes feriado → arranca martes, termina lunes siguiente, reincorporación martes siguiente", () => {
    const holidays = new Set(["2026-12-07"]) // puente de diciembre
    const result = one("2026-12-07", { holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2026-12-08")
    assert.equal(result.plans[0].endDate, "2026-12-14") // lunes siguiente (7 días)
    assert.equal(result.plans[0].reintegrationDate, "2026-12-15")
    assert.deepEqual(result.plans[0].correction, { monday: "2026-12-07", holidayDates: ["2026-12-07"] })
    // Warning de corrección (no bloquea).
    assert.ok(codes(result).includes("holiday-correction"))
  })

  it("lunes y martes feriados → arranca miércoles", () => {
    const holidays = new Set(["2027-02-08", "2027-02-09"]) // Carnaval 2027
    const result = one("2027-02-08", { holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2027-02-10")
    assert.equal(result.plans[0].endDate, "2027-02-16")
    assert.deepEqual(result.plans[0].correction?.holidayDates, ["2027-02-08", "2027-02-09"])
  })

  it("puente (tipo 'puente') corre el bloque como día no laborable", () => {
    const holidays = new Set(["2026-12-07"]) // puente turístico
    const plan = planVacationBlock("2026-12-07", holidays)
    assert.equal(plan.startDate, "2026-12-08")
  })

  it("feriado en medio del bloque → no corre, mantiene fin domingo", () => {
    const holidays = new Set(["2026-10-08"]) // jueves dentro del bloque
    const result = one("2026-10-05", { holidays })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2026-10-05") // sin corrección
    assert.equal(result.plans[0].endDate, "2026-10-11") // domingo
    assert.equal(result.plans[0].correction, undefined)
  })

  it("override 2027: Güemes 21/6 y San Martín 16/8 como lunes feriado corren el bloque", () => {
    const holidays = new Set(["2027-06-21", "2027-08-16"])
    const guemes = one("2027-06-21", { holidays })
    assert.equal(guemes.plans[0].startDate, "2027-06-22")
    const sanMartin = one("2027-08-16", { holidays })
    assert.equal(sanMartin.plans[0].startDate, "2027-08-17")
  })
})

describe("VR-3 — máximo de bloques por configuración (max_blocks)", () => {
  it("configuración default + 2 bloques consecutivos (14 días) → válido", () => {
    const result = validate({ blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }] })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2026-10-11")
    assert.equal(result.plans[1].endDate, "2026-10-18")
  })

  it("max_blocks=3 → 3 bloques válido aunque la antigüedad sea 0 (seniority no gatea)", () => {
    const config: VacationConfig = { seniorityYears: 0, maxBlocks: 3 }
    const result = validate({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }, { startDate: "2026-10-19" }],
      config,
    })
    assert.equal(result.ok, true)
    assert.equal(result.plans.length, 3)
  })

  it("max_blocks=2 → 3 bloques rechazado (too-many-blocks)", () => {
    const result = validate({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }, { startDate: "2026-10-19" }],
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
  })

  it("seniority_years alto NO habilita 3 bloques si max_blocks=2 (dato informativo)", () => {
    const config: VacationConfig = { seniorityYears: 10, maxBlocks: 2 }
    const result = validate({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }, { startDate: "2026-10-19" }],
      config,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
  })

  it("cero bloques → rechazado", () => {
    const result = validate({ blocks: [] })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
  })
})

describe("Regla confirmada — límite ACUMULADO de bloques (usedBlocks)", () => {
  // maxBlocks es el TOTAL de semanas del member (todos sus pedidos activos),
  // no por pedido. usedBlocks = bloques ya pedidos (activos, no cancelados).
  const today = "2026-10-05"

  it("usedBlocks=2 + 2 bloques con maxBlocks=2 → rechazado con mensaje acumulado", () => {
    const result = validateVacationRequest({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }],
      config: { seniorityYears: 0, maxBlocks: 2 },
      usedBlocks: 2,
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
    // Mensaje del total (semanas, no bloques) cuando ya hay semanas usadas.
    assert.match(result.issues[0].message, /Ya tenés 2 semanas pedidas/)
  })

  it("usedBlocks=1 + 1 bloque con maxBlocks=2 → aceptado (1+1 ≤ 2)", () => {
    const result = validateVacationRequest({
      blocks: [{ startDate: "2026-10-05" }],
      config: { seniorityYears: 0, maxBlocks: 2 },
      usedBlocks: 1,
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(result.ok, true)
  })

  it("usedBlocks=0 + 2 bloques con maxBlocks=2 → aceptado (sin acumular)", () => {
    const result = validateVacationRequest({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }],
      config: { seniorityYears: 0, maxBlocks: 2 },
      usedBlocks: 0,
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(result.ok, true)
  })

  it("maxBlocks=3 con usedBlocks=2 + 2 bloques → rechazado (2+2 > 3)", () => {
    const result = validateVacationRequest({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }],
      config: { seniorityYears: 0, maxBlocks: 3 },
      usedBlocks: 2,
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["too-many-blocks"])
  })

  it("maxBlocks=3 con usedBlocks=1 + 2 bloques → aceptado (1+2 ≤ 3)", () => {
    const result = validateVacationRequest({
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }],
      config: { seniorityYears: 0, maxBlocks: 3 },
      usedBlocks: 1,
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(result.ok, true)
  })
})

describe("Regla confirmada — bloques salteados", () => {
  it("dos bloques SALTEADOS (octubre + diciembre) → válido", () => {
    const result = validate({ blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-12-21" }] })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].startDate, "2026-10-05")
    assert.equal(result.plans[1].startDate, "2026-12-21")
  })

  it("bloque salteado en mes excluido → inválido aunque el otro sea válido", () => {
    const result = validate({ blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-11-23" }] })
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("excluded-month"))
    // El issue identifica el bloque 2.
    assert.match(result.issues.find((issue) => issue.code === "excluded-month")?.message ?? "", /Bloque 2/)
  })

  it("cruce de mes SIN restricción → válido aunque el mes siguiente sea excluido", () => {
    // Bloque 1: lunes 29/03/2027 → termina 04/04 (4 días en abril) → válido.
    const result = validate({ blocks: [{ startDate: "2027-03-29" }, { startDate: "2027-04-05" }] })
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2027-04-04")
  })

  it("bloques del MISMO pedido que se tocan SOLO por el día prestado del corrimiento → válido", () => {
    // Bloque 1: lun 07/12 feriado → mar 08/12..lun 14/12 (bloquea hasta dom 13).
    // Bloque 2: lunes 14/12 → 20/12. Comparten el 14 (día prestado) → OK.
    const holidays = new Set(["2026-12-07"])
    const result = validate({ blocks: [{ startDate: "2026-12-07" }, { startDate: "2026-12-14" }], holidays })
    assert.equal(result.ok, true)
    assert.ok(!codes(result).includes("block-overlap"))
  })

  it("bloques del MISMO pedido que se superponen de verdad → rechazado", () => {
    const result = validate({ blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-05" }] })
    assert.equal(result.ok, false)
    assert.ok(codes(result).includes("block-overlap"))
  })

  it("bloques consecutivos adyacentes (fin domingo / inicio lunes siguiente) → no solapan", () => {
    const result = validate({ blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-10-12" }] })
    assert.equal(result.ok, true)
    assert.ok(!codes(result).includes("block-overlap"))
  })
})

describe("VR-4 — meses habilitados para INICIAR (mes diferido libre)", () => {
  it("bloque que termina en el mes siguiente (3 días) → válido", () => {
    const result = one("2026-12-28") // 28/12 → 03/01 (3 días en enero)
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2027-01-03")
  })

  it("bloque que termina en el mes siguiente con MÁS de 3 días → válido (sin restricción)", () => {
    const result = one("2027-03-29") // 29/03 → 04/04 (4 días en abril)
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2027-04-04")
  })

  it("bloque que inicia en mes habilitado y termina en mes EXCLUIDO → válido (mes diferido libre)", () => {
    const result = one("2026-10-26") // 26/10 → 01/11 (termina en nov, excluido)
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2026-11-01")
  })

  it("bloque que inicia en mes habilitado y termina en mes excluido (may-2027) → válido", () => {
    const result = one("2027-04-26") // 26/04 → 02/05 (termina en may, excluido)
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2027-05-02")
  })

  it("30/11/2026 (último lunes de nov, termina en dic habilitado) → válido", () => {
    const result = one("2026-11-30") // 30/11 → 06/12
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2026-12-06")
  })

  it("31/05/2027 (último lunes de may, termina en jun habilitado) → válido", () => {
    const result = one("2027-05-31") // 31/05 → 06/06
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2027-06-06")
  })

  it("bloque que inicia en mes excluido → rechazado", () => {
    const result = one("2026-11-23")
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["excluded-month"])
  })

  it("mes no habilitado (sep-2027+) → rechazado al INICIAR", () => {
    const result = one("2027-09-06")
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["not-enabled-month"])
  })

  it("bloque que inicia en el último mes habilitado y termina en sep-2027 → válido", () => {
    const result = one("2027-08-30") // 30/08 → 05/09
    assert.equal(result.ok, true)
    assert.equal(result.plans[0].endDate, "2027-09-05")
  })
})

describe("Regla del usuario — corrimiento por feriado NO bloquea el día prestado (blockConflictEnd)", () => {
  it("lunes feriado (1 día de corrimiento) → bloquea hasta el domingo (endDate - 1)", () => {
    const holidays = new Set(["2026-12-07"])
    const plan = planVacationBlock("2026-12-07", holidays)
    assert.equal(plan.correction?.holidayDates.length, 1)
    // El lunes 14 (día prestado del corrimiento) queda LIBRE para la célula.
    assert.equal(blockConflictEnd(plan), "2026-12-13")
  })

  it("lunes y martes feriados (2 días) → bloquea hasta el domingo (endDate - 2)", () => {
    const holidays = new Set(["2027-02-08", "2027-02-09"])
    const plan = planVacationBlock("2027-02-08", holidays)
    assert.equal(plan.correction?.holidayDates.length, 2)
    // Lunes 15 y martes 16 (días prestados) quedan libres para la célula.
    assert.equal(blockConflictEnd(plan), "2027-02-14")
  })

  it("sin corrección → bloquea hasta endDate", () => {
    const plan = planVacationBlock("2026-10-05", new Set())
    assert.equal(plan.correction, undefined)
    assert.equal(blockConflictEnd(plan), "2026-10-11")
  })
})

describe("VR-5 — sin solapamiento de célula (pre-check)", () => {
  it("sin pedidos solapados en la célula → aceptado", () => {
    const result = one("2026-10-05", { cellRanges: [{ start: "2026-09-01", end: "2026-09-30" }] })
    assert.equal(result.ok, true)
  })

  it("compañero de la misma célula ya tiene el bloque → rechazado (cell-overlap)", () => {
    const result = one("2026-10-05", { cellRanges: [{ start: "2026-10-07", end: "2026-10-20" }] })
    assert.equal(result.ok, false)
    assert.deepEqual(codes(result), ["cell-overlap"])
  })

  it("rango que toca justo el borde (termina el día anterior) → no solapa", () => {
    const result = one("2026-10-05", { cellRanges: [{ start: "2026-09-20", end: "2026-10-04" }] })
    assert.equal(result.ok, true)
  })
})

describe("VR-9 + edge cases", () => {
  it("fecha de inicio en el pasado → rechazado (start-in-past)", () => {
    const result = one("2026-08-01")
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

  it("30 días per-bloque: TODOS ≥ 30d → editable; UNO < 30d → bloquea y lo nombra", () => {
    const blocks = [
      { startDate: "2026-10-05", endDate: "2026-10-11" },
      { startDate: "2026-09-01", endDate: "2026-09-07" }, // < 30 días desde 2026-08-22
    ]
    const issue = blocksNoticeIssue("2026-08-22", blocks)
    assert.equal(issue?.code, "notice-too-short")
    assert.match(issue?.message ?? "", /1 sep/)
    assert.equal(
      blocksNoticeIssue("2026-08-22", [
        { startDate: "2026-10-05", endDate: "2026-10-11" },
        { startDate: "2026-12-21", endDate: "2026-12-27" },
      ]),
      null,
    )
  })

  it("estado derivado (D3): cancelled → rejected → approved (ambas) → pending", () => {
    assert.equal(vacationStatus({ statusSupervisor: "pending", statusPm: "pending", cancelledAt: "2026-10-01T00:00:00Z" }), "cancelled")
    assert.equal(vacationStatus({ statusSupervisor: "rejected", statusPm: "approved", cancelledAt: null }), "rejected")
    assert.equal(vacationStatus({ statusSupervisor: "approved", statusPm: "approved", cancelledAt: null }), "approved")
    assert.equal(vacationStatus({ statusSupervisor: "approved", statusPm: "pending", cancelledAt: null }), "pending")
  })
})
