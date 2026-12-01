/**
 * Gates del proxy (`proxy.ts`, el "middleware" de Next 16): las APIs
 * server-to-server con token propio (Bearer / x-api-token, SIN cookies)
 * pasan sin redirect; el resto del área supervisor sigue yendo a /login
 * cuando no hay sesión.
 *
 * Pin de regresión del incidente 2026-10-14: `/api/analytics/*` (y
 * `/api/feedback`, mismo contrato) quedaban atrapados por el redirect por
 * cookie y el token jamás llegaba al handler (307 "Redirecting..." → /login).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { NextRequest } from "next/server"

import { proxy } from "@/proxy"

function call(path: string, method = "GET"): Response {
  return proxy(new NextRequest(new URL(`http://localhost:3000${path}`), { method }))
}

/** `NextResponse.next()` marca el pass-through con `x-middleware-next: 1`. */
function isPassThrough(response: Response): boolean {
  return response.headers.get("x-middleware-next") === "1"
}

function redirectTarget(response: Response): string | null {
  const location = response.headers.get("location")
  return location ? new URL(location).pathname : null
}

describe("proxy — APIs con token pasan sin cookie (regresión 2026-10-14)", () => {
  it("/api/analytics/scope y /api/analytics/times pasan sin sesión", () => {
    assert.equal(isPassThrough(call("/api/analytics/scope")), true)
    assert.equal(isPassThrough(call("/api/analytics/times")), true)
  })

  it("/api/feedback (POST server-to-server) pasa sin sesión", () => {
    assert.equal(isPassThrough(call("/api/feedback", "POST")), true)
  })

  it("session-status e ingesta POST siguen pasando (pins existentes)", () => {
    assert.equal(isPassThrough(call("/api/session-status")), true)
    assert.equal(isPassThrough(call("/api/ingest/sheets", "POST")), true)
  })

  it("los endpoints de cron (plataforma y jobs) pasan sin cookie", () => {
    // Regresión 2026-11-05: /api/sync/platform no estaba exento y pg_net
    // recibía el HTML de /login con 200; el sync nunca corría.
    assert.equal(isPassThrough(call("/api/sync/platform", "POST")), true)
    assert.equal(isPassThrough(call("/api/cron/jobs", "POST")), true)
    assert.equal(isPassThrough(call("/api/cron/sync", "POST")), true)
  })

  it("las APIs de sesión y la home siguen redirigiendo a /login sin cookie", () => {
    assert.equal(redirectTarget(call("/api/sync-status")), "/login")
    assert.equal(redirectTarget(call("/api/ingest/sheets")), "/login")
    assert.equal(redirectTarget(call("/")), "/login")
  })

  it("/runner pasa sin cookie en desarrollo local (guard temporal)", () => {
    assert.equal(isPassThrough(call("/runner?player=gonzalo")), true)
  })
})

/**
 * Gate del wordle (2026-10-20). La API y /wordle nacen en un mundo de DOS
 * sesiones: persona (empleado) y supervisor. El proxy no puede asumir persona,
 * porque entonces el supervisor nunca llega al juego.
 */
function callWithCookie(path: string, cookie: string): Response {
  return proxy(
    new NextRequest(new URL(`http://localhost:3000${path}`), {
      method: "GET",
      headers: { cookie },
    }),
  )
}

describe("proxy — el wordle atiende sesión de persona y de supervisor", () => {
  it("/api/wordle/* pasa con sesión de supervisor", () => {
    assert.equal(isPassThrough(callWithCookie("/api/wordle/daily-word", "session=abc")), true)
    assert.equal(isPassThrough(callWithCookie("/api/wordle/guess", "session=abc")), true)
  })

  it("/api/wordle/* sigue pasando con sesión de persona (comportamiento original)", () => {
    assert.equal(
      isPassThrough(callWithCookie("/api/wordle/daily-word", "person_session=abc")),
      true,
    )
  })

  it("/api/wordle/* sin ninguna cookie no queda público", () => {
    assert.equal(redirectTarget(call("/api/wordle/daily-word")), "/login")
  })

  it("/wordle usa el gate de supervisores, NO el login de personas", () => {
    assert.equal(isPassThrough(callWithCookie("/wordle", "session=abc")), true)
    // Sin cookie cae al login de supervisores; el de personas sería un loop
    // para un supervisor que no tiene cuenta de Google vinculada.
    assert.equal(redirectTarget(call("/wordle")), "/login")
  })

  it("/mis-tareas/wordle conserva el gate de personas", () => {
    assert.equal(redirectTarget(call("/mis-tareas/wordle")), "/mis-tareas/login")
    assert.equal(
      isPassThrough(callWithCookie("/mis-tareas/wordle", "person_session=abc")),
      true,
    )
  })
})

/**
 * Landing por rol (2026-11-26): con la sesión de persona, "/" y "/login" van
 * a /mis-tareas; con la sesión de staff, "/" sigue al panel y "/login" vuelve
 * a "/". Sin ninguna sesión, "/" cae a /login (pin existente).
 */
describe("proxy — landing por rol", () => {
  it("/ con person_session va a /mis-tareas", () => {
    assert.equal(redirectTarget(callWithCookie("/", "person_session=abc")), "/mis-tareas")
  })

  it("/login con person_session va a /mis-tareas", () => {
    assert.equal(redirectTarget(callWithCookie("/login", "person_session=abc")), "/mis-tareas")
  })

  it("/ con session de staff pasa al panel", () => {
    assert.equal(isPassThrough(callWithCookie("/", "session=abc")), true)
  })

  it("/login con session de staff vuelve a /", () => {
    assert.equal(redirectTarget(callWithCookie("/login", "session=abc")), "/")
  })

  it("sin cookies / sigue yendo a /login", () => {
    assert.equal(redirectTarget(call("/")), "/login")
  })
})
