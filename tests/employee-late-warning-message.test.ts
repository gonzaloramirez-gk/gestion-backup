import { describe, it } from "node:test"
import assert from "node:assert/strict"
import { arrivalPolicy, employeeWarningMessage } from "@/lib/domain/employee-late-warning"

describe("employee late-warning message copy", () => {
  it("uses the exact supervisor wording requested by the user", () => {
    assert.equal(
      employeeWarningMessage("Juan"),
      `Hola Juan.
Esta semana registramos tres días en los que tu primer ingreso a Gestión se realizó después de las 09:30. Recordamos que el horario de ingreso laboral es a las 09:15.
Te pedimos que respetes el horario establecido. La reiteración de esta situación podrá ser motivo de apercibimiento o sanción, previa evaluación del equipo responsable.
Si existió alguna situación excepcional que haya impedido tu ingreso en horario, por favor comunicala a tu supervisor.`,
    )
  })

  it("personalizes the name without changing the supervisor instruction", () => {
    const message = employeeWarningMessage("María Gómez")
    assert.ok(message.startsWith("Hola María Gómez.\n"))
    assert.ok(message.endsWith("Si existió alguna situación excepcional que haya impedido tu ingreso en horario, por favor comunicala a tu supervisor."))
    assert.equal(message.split("\n").length, 4)
  })

  it("keeps the confirmed 09:30 inclusive policy independent of the copy", () => {
    assert.equal(arrivalPolicy("2026-10-13T12:30:00.000Z").inWindow, true)
    assert.equal(arrivalPolicy("2026-10-13T12:29:59.999Z").inWindow, false)
  })
})
