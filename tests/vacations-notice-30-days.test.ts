/**
 * Regla de 30 días de anticipación (VR-9 extendida a pedidos NUEVOS) —
 * cobertura por TODOS los meses del año.
 *
 * Regla confirmada: al pedir vacaciones el inicio REAL del bloque tiene que
 * estar ≥ 30 días corridos desde hoy, salvo excepción de OCTUBRE (mes de
 * planificación). Esta suite prueba:
 *  1. La matemática pura en los 12 meses (borde 29/30 días).
 *  2. El engine (validateVacationRequest) con "hoy" en cada uno de los 12
 *     meses del calendario: ningún lunes a <30 días pasa; el primer lunes
 *     ≥30 días en mes habilitado pasa.
 *  3. La paridad UI↔engine: noticeBlocked (la función que deshabilita el
 *     calendario y el dialog de edición) coincide 1:1 con el veredicto del
 *     engine.
 *  4. Escenario real del usuario + multi-bloque + excepción de octubre en
 *     edición/cancelación.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  blocksNoticeIssue,
  canEditOrCancel,
  isWeekEnabled,
  mondayOf,
  NOTICE_DAYS,
  noticeBlocked,
  noticeWaived,
  validateVacationRequest,
  type VacationValidation,
} from "@/lib/domain/vacations"
import { addDays } from "@/lib/domain/date"

function validate(today: string, startDate: string): VacationValidation {
  return validateVacationRequest({
    blocks: [{ startDate }],
    config: { seniorityYears: 1, maxBlocks: 2 },
    cellRanges: [],
    holidays: new Set(),
    today,
  })
}

/** Todos los lunes en (today, today+45]. */
function mondaysAhead(today: string, horizon = 45): string[] {
  const out: string[] = []
  for (let i = 1; i <= horizon; i++) {
    const iso = addDays(today, i)
    if (mondayOf(iso) === iso) out.push(iso)
  }
  return out
}

/** ¿El engine reporta notice-too-short para el bloque 0? */
function hasNoticeIssue(result: VacationValidation): boolean {
  return result.issues.some((issue) => issue.code === "notice-too-short" && issue.blockIndex === 0)
}

// ---------------------------------------------------------------------------
// 1. Matemática pura: los 12 meses, borde 29/30 días
// ---------------------------------------------------------------------------

describe("regla de 30 días — matemática pura en los 12 meses", () => {
  const months = Array.from({ length: 12 }, (_, i) => {
    const mm = String(i + 1).padStart(2, "0")
    return { mm, today: `2026-${mm}-10` }
  })

  for (const { mm, today } of months) {
    it(`mes ${mm}: 29 días NO alcanzan, 30 alcanzan; excepción solo en octubre`, () => {
      assert.equal(noticeWaived(today), mm === "10", `noticeWaived(${today}) debería ser ${mm === "10"}`)

      const at29 = addDays(today, NOTICE_DAYS - 1)
      const at30 = addDays(today, NOTICE_DAYS)

      // La matemática de antelación NO depende del mes: 29 → bloqueado, 30 → libre.
      assert.equal(canEditOrCancel(today, at29), false, `${at29} está a 29 días → no debería alcanzar`)
      assert.equal(canEditOrCancel(today, at30), true, `${at30} está a 30 días → debería alcanzar`)

      if (mm === "10") {
        // Octubre: la antelación NO bloquea NADA (ni siquiera +7 días).
        assert.equal(noticeBlocked(today, at29), false, "en octubre la antelación no bloquea")
        assert.equal(noticeBlocked(today, addDays(today, 7)), false, "en octubre +7 días no bloquea")
      } else {
        assert.equal(noticeBlocked(today, at29), true, `${at29} debería estar bloqueado por antelación`)
        assert.equal(noticeBlocked(today, at30), false, `${at30} no debería estar bloqueado por antelación`)
      }
    })
  }
})

// ---------------------------------------------------------------------------
// 2. Engine: "hoy" en cada uno de los 12 meses del calendario
//    (sep-2026 … ago-2027 = los 12 meses del año)
// ---------------------------------------------------------------------------

describe("engine — ningún lunes a <30 días pasa, en ningún mes del año", () => {
  const months: Array<{ label: string; today: string }> = [
    { label: "septiembre", today: "2026-09-15" },
    { label: "octubre", today: "2026-10-15" },
    { label: "noviembre", today: "2026-11-15" },
    { label: "diciembre", today: "2026-12-15" },
    { label: "enero", today: "2027-01-15" },
    { label: "febrero", today: "2027-02-15" },
    { label: "marzo", today: "2027-03-15" },
    { label: "abril", today: "2027-04-15" },
    { label: "mayo", today: "2027-05-15" },
    { label: "junio", today: "2027-06-15" },
    { label: "julio", today: "2027-07-15" },
    { label: "agosto", today: "2027-08-15" },
  ]

  for (const { label, today } of months) {
    it(`${label} (hoy ${today}): <30 días → bloqueado SIEMPRE; ≥30 días en mes habilitado → pasa`, () => {
      const mondays = mondaysAhead(today)
      const bad = mondays.filter((iso) => !canEditOrCancel(today, iso))
      const good = mondays.filter((iso) => canEditOrCancel(today, iso))
      const october = label === "octubre"

      // -- Lunes a MENOS de 30 días: NUNCA puede pasar un pedido. --
      for (const iso of bad) {
        const result = validate(today, iso)
        if (october) {
          // Octubre exime la ANTELACIÓN, no el calendario de meses:
          // una semana en mes habilitado pasa; en mes excluido sigue bloqueada.
          if (isWeekEnabled(iso)) {
            assert.equal(result.ok, true, `${label}: ${iso} (mes habilitado) debería pasar en octubre`)
            assert.equal(hasNoticeIssue(result), false, `${label}: no debería haber issue de antelación`)
          } else {
            assert.equal(result.ok, false, `${label}: ${iso} en mes excluido sigue bloqueado en octubre`)
          }
        } else {
          assert.equal(result.ok, false, `${label}: ${iso} está a <30 días y pasó la validación`)
          // Fuera de octubre: o lo bloquea la antelación (mes habilitado) o el mes (excluido).
          if (isWeekEnabled(iso)) {
            assert.equal(hasNoticeIssue(result), true, `${label}: ${iso} debería fallar por antelación (30 días)`)
          }
        }
      }

      // -- Lunes a ≥30 días que tocan un mes habilitado: el PRIMERO pasa limpio. --
      const firstGood = good.find((iso) => isWeekEnabled(iso))
      if (firstGood) {
        const result = validate(today, firstGood)
        assert.equal(result.ok, true, `${label}: ${firstGood} (≥30 días, mes habilitado) debería pasar`)
        assert.equal(hasNoticeIssue(result), false, `${label}: ${firstGood} no debería tener issue de antelación`)
      }

      // -- Ningún lunes ≥30 días reporta antelación. --
      for (const iso of good) {
        assert.equal(hasNoticeIssue(validate(today, iso)), false, `${label}: ${iso} no debería fallar por antelación`)
      }
    })
  }
})

// ---------------------------------------------------------------------------
// 3. Paridad UI ↔ engine: noticeBlocked es la función que deshabilita
//    el calendario (tooSoon) y el dialog de edición (isDayDisabled).
// ---------------------------------------------------------------------------

describe("paridad UI↔engine — noticeBlocked coincide con el veredicto del engine", () => {
  const samples = [
    "2026-09-15",
    "2026-10-15",
    "2026-11-15",
    "2026-12-14",
    "2027-01-15",
    "2027-02-15",
    "2027-03-15",
    "2027-04-15",
    "2027-05-15",
    "2027-06-15",
    "2027-07-15",
    "2027-08-15",
  ]

  for (const today of samples) {
    it(`hoy ${today}: para cada lunes del horizonte, UI y engine coinciden`, () => {
      for (const iso of mondaysAhead(today)) {
        const result = validate(today, iso)
        assert.equal(
          hasNoticeIssue(result),
          noticeBlocked(today, iso),
          `desacuerdo en ${iso}: engine=${hasNoticeIssue(result)} UI(noticeBlocked)=${noticeBlocked(today, iso)}`,
        )
      }
    })
  }
})

// ---------------------------------------------------------------------------
// 4. Escenarios concretos
// ---------------------------------------------------------------------------

describe("escenarios reales", () => {
  it("14 dic: 11 ene (28 días) bloqueado; 18 ene (35 días) habilitado", () => {
    const today = "2026-12-14"
    const bad = validate(today, "2027-01-11")
    const good = validate(today, "2027-01-18")

    assert.equal(bad.ok, false)
    assert.equal(hasNoticeIssue(bad), true)
    assert.equal(good.ok, true)
    assert.equal(hasNoticeIssue(good), false)
  })

  it("multi-bloque: un bloque a <30 días tumba el pedido completo", () => {
    const today = "2026-12-14"
    const mixed = validateVacationRequest({
      blocks: [{ startDate: "2027-01-11" }, { startDate: "2027-01-18" }],
      config: { seniorityYears: 1, maxBlocks: 2 },
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(mixed.ok, false)
    const notice = mixed.issues.find((issue) => issue.code === "notice-too-short")
    assert.ok(notice, "debería existir el issue de antelación")
    assert.equal(notice?.blockIndex, 0, "el issue debe apuntar al bloque 1 (11 ene)")

    const allGood = validateVacationRequest({
      blocks: [{ startDate: "2027-01-18" }, { startDate: "2027-01-25" }],
      config: { seniorityYears: 1, maxBlocks: 2 },
      cellRanges: [],
      holidays: new Set(),
      today,
    })
    assert.equal(allGood.ok, true)
  })

  it("octubre: la excepción aplica también a edición/cancelación (blocksNoticeIssue)", () => {
    assert.equal(
      blocksNoticeIssue("2026-10-05", [{ startDate: "2026-10-12", endDate: "2026-10-18" }]),
      null,
      "en octubre no se exige antelación para editar/cancelar",
    )
    const blocked = blocksNoticeIssue("2026-12-14", [{ startDate: "2027-01-11", endDate: "2027-01-17" }])
    assert.equal(blocked?.code, "notice-too-short")
  })

  it("octubre no exime el calendario de meses: noviembre sigue excluido", () => {
    const result = validate("2026-10-15", "2026-11-09")
    assert.equal(result.ok, false, "noviembre está excluido aunque sea octubre")
    assert.ok(
      result.issues.some((issue) => issue.code === "excluded-month" || issue.code === "not-enabled-month"),
      "el bloqueo debe ser por mes excluido, no por antelación",
    )
    assert.equal(hasNoticeIssue(result), false)
  })

  it("desde 2027 NO se puede pedir ningún mes de 2026 (ni en engine ni en UI)", () => {
    const today = "2027-01-15"
    const pastMondays = ["2026-10-05", "2026-12-07", "2026-12-14", "2026-12-21", "2026-12-28"]
    for (const iso of pastMondays) {
      const result = validate(today, iso)
      assert.equal(result.ok, false, `${iso} no debería poder pedirse desde ${today}`)
      assert.ok(
        result.issues.some((issue) => issue.code === "start-in-past"),
        `${iso} debería fallar por start-in-past, no por otra regla`,
      )
      // UI: la misma función que deshabilita el calendario (tooSoon).
      assert.equal(noticeBlocked(today, iso), true, `${iso} debería estar deshabilitado en el calendario`)
    }
    // El primer lunes pedible desde 15/01/2027: 15/02 (31 días).
    const firstAllowed = validate(today, "2027-02-15")
    assert.equal(firstAllowed.ok, true, "15/02/2027 (≥30 días) debería ser el primer lunes pedible")
    assert.equal(noticeBlocked(today, "2027-02-15"), false)
  })
})