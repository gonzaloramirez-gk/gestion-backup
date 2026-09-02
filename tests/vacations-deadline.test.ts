/**
 * Plazo de pedido de vacaciones de los MIEMBROS — hasta el 31/10/2026
 * INCLUSIVE (ART); desde el 1/11/2026 el autoservicio queda cerrado.
 *
 * 1. La función pura del dominio `vacationRequestsOpen` con fecha inyectada:
 *    abierto antes del plazo, borde exacto 31/10 permitido (inclusive),
 *    1/11 y siguientes cerrado.
 * 2. La defensa server-side: `requestVacation` rechaza después del plazo con
 *    el mensaje en español neutro, ANTES de tocar la DB (la puerta corre
 *    primero — misma fuente de verdad que el cartel de la UI).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { todayISO } from "@/lib/domain/date"
import {
  VACATION_REQUEST_DEADLINE,
  VACATION_REQUEST_DEADLINE_MESSAGE,
  vacationRequestsOpen,
} from "@/lib/domain/vacations"
import { requestVacation } from "@/lib/services/vacations"

// ---------------------------------------------------------------------------
// 1. Función de dominio pura (fecha inyectada, borde inclusive)
// ---------------------------------------------------------------------------

describe("plazo de pedido de vacaciones (31/10/2026 inclusive, ART)", () => {
  it("constante de deadline clara", () => {
    assert.equal(VACATION_REQUEST_DEADLINE, "2026-10-31")
  })

  it("antes del plazo: los pedidos están abiertos", () => {
    for (const today of ["2026-01-01", "2026-08-31", "2026-09-01", "2026-10-01", "2026-10-30"]) {
      assert.equal(vacationRequestsOpen(today), true, `${today} debería estar dentro del plazo`)
    }
  })

  it("borde exacto: 31/10/2026 permitido (inclusive)", () => {
    assert.equal(vacationRequestsOpen("2026-10-31"), true)
  })

  it("después del plazo: 01/11/2026 y siguientes, cerrado", () => {
    for (const today of ["2026-11-01", "2026-11-15", "2026-12-31", "2027-01-01", "2027-08-31"]) {
      assert.equal(vacationRequestsOpen(today), false, `${today} debería estar fuera del plazo`)
    }
  })

  it("default: evalúa la fecha de HOY en ART (todayISO), la misma fuente del dominio", () => {
    assert.equal(vacationRequestsOpen(), todayISO() <= VACATION_REQUEST_DEADLINE)
  })
})

// ---------------------------------------------------------------------------
// 2. Defensa server-side: requestVacation rechaza después del deadline
// ---------------------------------------------------------------------------

describe("requestVacation — defensa server-side contra el plazo vencido", () => {
  it("rechaza con el mensaje claro después del deadline, antes de acceder a la DB", async () => {
    for (const today of ["2026-11-01", "2026-11-15", "2026-12-31", "2027-06-01"]) {
      await assert.rejects(
        requestVacation("person-1", { memberId: "member-1", blocks: [{ startDate: "2027-01-04" }] }, { today }),
        (error: unknown) => error instanceof Error && error.message === VACATION_REQUEST_DEADLINE_MESSAGE,
        `${today}: debería rechazar con el mensaje del plazo vencido`,
      )
    }
  })
})
