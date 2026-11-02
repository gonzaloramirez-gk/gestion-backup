/**
 * Gate de acceso del wordle (pedido del usuario 2026-10-20).
 *
 * La liga arranca en produccion en modo "solo supervisores": la flag
 * WORDLE_SUPERVISORS_ONLY desactiva a los empleados en toda la UI de
 * /mis-tareas. Cubre: default cerrado cuando la variable no existe, valores
 * que abren el juego, precedencia del supervisor y normalizacion de la clave
 * de liga (email).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { canPlayWordle, isStaffRole, isSupervisorsOnly, normalizeLeagueEmail } from "@/lib/wordle/access"

const employee = { email: "victoria.ledesma@grupokelsoft.com", kind: "person" as const }
const supervisor = { email: "gonza@grupokelsoft.com", kind: "supervisor" as const }
const pm = { email: "pm@grupokelsoft.com", kind: "supervisor" as const }

describe("isSupervisorsOnly", () => {
  it("sin variable configurada queda cerrado a supervisores", () => {
    assert.equal(isSupervisorsOnly(undefined), true)
    assert.equal(isSupervisorsOnly(null), true)
    assert.equal(isSupervisorsOnly(""), true)
    assert.equal(isSupervisorsOnly("   "), true)
  })

  it("valores explicitos que mantienen el juego cerrado", () => {
    assert.equal(isSupervisorsOnly("true"), true)
    assert.equal(isSupervisorsOnly("1"), true)
    assert.equal(isSupervisorsOnly("on"), true)
    assert.equal(isSupervisorsOnly("si"), true)
  })

  it("valores que abren el juego a todos los empleados", () => {
    assert.equal(isSupervisorsOnly("false"), false)
    assert.equal(isSupervisorsOnly("0"), false)
    assert.equal(isSupervisorsOnly("off"), false)
    assert.equal(isSupervisorsOnly("no"), false)
  })

  it("ignora mayusculas y espacios alrededor", () => {
    assert.equal(isSupervisorsOnly("  FALSE  "), false)
    assert.equal(isSupervisorsOnly("Off"), false)
  })
})

describe("isStaffRole", () => {
  it("supervisores y PM son cuentas internas: pueden jugar", () => {
    assert.equal(isStaffRole("supervisor"), true)
    assert.equal(isStaffRole("pm"), true)
  })

  it("cualquier otro rol o rol ausente no es staff", () => {
    assert.equal(isStaffRole(null), false)
    assert.equal(isStaffRole(undefined), false)
    assert.equal(isStaffRole(""), false)
    assert.equal(isStaffRole("person"), false)
  })
})

describe("canPlayWordle", () => {
  it("sin identidad de liga no juega nadie", () => {
    assert.equal(canPlayWordle(null, false), false)
    assert.equal(canPlayWordle(undefined, true), false)
    assert.equal(canPlayWordle({ email: "", kind: "supervisor" }, false), false)
  })

  it("un empleado no juega con la flag activa", () => {
    assert.equal(canPlayWordle(employee, true), false)
  })

  it("un empleado juega cuando la flag esta apagada", () => {
    assert.equal(canPlayWordle(employee, false), true)
  })

  it("un supervisor juega siempre, con la flag encendida o apagada", () => {
    assert.equal(canPlayWordle(supervisor, true), true)
    assert.equal(canPlayWordle(supervisor, false), true)
  })

  it("una cuenta PM juega siempre, igual que un supervisor", () => {
    assert.equal(canPlayWordle(pm, true), true)
    assert.equal(canPlayWordle(pm, false), true)
  })
})

describe("normalizeLeagueEmail", () => {
  it("recorta y pasa a minusculas la clave de liga", () => {
    assert.equal(normalizeLeagueEmail("  Gonza@GrupoKelsoft.com "), "gonza@grupokelsoft.com")
  })

  it("devuelve null cuando no hay email utilizable", () => {
    assert.equal(normalizeLeagueEmail(null), null)
    assert.equal(normalizeLeagueEmail(undefined), null)
    assert.equal(normalizeLeagueEmail("   "), null)
  })
})
