/**
 * Gate del wordle, versión estricta (verificación independiente 2026-10-20).
 *
 * A diferencia de `wordle-access.test.ts`, acá se prueba el DEFAULT real: la
 * variable de entorno se BORRA de `process.env` antes de llamar a
 * `isSupervisorsOnly()` sin argumentos. También fija que una sesión de persona
 * (empleado) no puede entrar a `/wordle` y que el área de persona no cambió.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { NextRequest } from "next/server"

import { proxy } from "@/proxy"
import { canPlayWordle, isSupervisorsOnly } from "@/lib/wordle/access"

function call(path: string, cookie?: string): Response {
  return proxy(
    new NextRequest(new URL(`http://localhost:3000${path}`), {
      method: "GET",
      headers: cookie ? { cookie } : undefined,
    }),
  )
}

function redirectTarget(response: Response): string | null {
  const location = response.headers.get("location")
  return location ? new URL(location).pathname : null
}

describe("WORDLE_SUPERVISORS_ONLY: default cerrado con la variable realmente ausente", () => {
  it("sin la variable en process.env el gate queda cerrado", () => {
    const previous = process.env.WORDLE_SUPERVISORS_ONLY
    delete process.env.WORDLE_SUPERVISORS_ONLY
    try {
      assert.equal(isSupervisorsOnly(), true)
      assert.equal(
        canPlayWordle({ email: "empleado@grupokelsoft.com", kind: "person" }, isSupervisorsOnly()),
        false,
      )
    } finally {
      if (previous !== undefined) process.env.WORDLE_SUPERVISORS_ONLY = previous
    }
  })

  it("valores no reconocidos no abren la liga", () => {
    for (const raw of ["maybe", "2", "-1", "falsee", "yes", "supervisores"]) {
      assert.equal(isSupervisorsOnly(raw), true, raw)
    }
  })
})

describe("proxy: una sesión de persona (empleado) no entra a /wordle", () => {
  it("/wordle con solo person_session va al login de supervisores", () => {
    assert.equal(redirectTarget(call("/wordle", "person_session=abc")), "/login")
  })

  it("/wordle sin cookie va al login de supervisores", () => {
    assert.equal(redirectTarget(call("/wordle")), "/login")
  })

  it("/api/wordle/* sin cookie no queda público", () => {
    assert.equal(redirectTarget(call("/api/wordle/ranking")), "/login")
  })
})

describe("proxy: el área de persona no cambió", () => {
  it("/mis-tareas y /api/mis-tareas siguen exigiendo person_session", () => {
    assert.equal(redirectTarget(call("/mis-tareas", "session=abc")), "/mis-tareas/login")
    assert.equal(redirectTarget(call("/api/mis-tareas/x")), "/mis-tareas/login")
  })
})
