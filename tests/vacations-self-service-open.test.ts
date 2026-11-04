/**
 * Autoservicio de vacaciones SIN plazo de calendario.
 *
 * Historial: hasta el 31/10/2026 existía `VACATION_REQUEST_DEADLINE` y desde
 * el 1/11 el pedido de los miembros quedaba cerrado. Se retiró porque las
 * personas todavía tienen fechas por corregir y necesitan seguir planificando
 * pasada esa fecha.
 *
 * Lo que fija este test: `requestVacation` ya NO corta por fecha. La primera
 * verificación real es el vínculo persona↔miembro, así que con una persona sin
 * vínculo el error tiene que ser el del vínculo y nunca un mensaje de plazo.
 */
import assert from "node:assert/strict"
import { before, describe, it } from "node:test"

import { resetDb, testDb } from "./helpers/db"
import { requestVacation } from "@/lib/services/vacations"

describe("pedido de vacaciones sin plazo de calendario", () => {
  // Un único ciclo de DB: abrir/cerrar libsql de más dispara el crash nativo
  // documentado en tests/helpers/db.ts.
  before(async () => {
    await resetDb()
    await testDb()
  })

  it("no rechaza por fecha: llega hasta la verificación del vínculo", async () => {
    await assert.rejects(
      requestVacation("person-1", { memberId: "member-1", blocks: [{ startDate: "2027-01-04" }] }),
      (error: unknown) => error instanceof Error && error.message === "No estás vinculado a este miembro.",
    )
  })
})
