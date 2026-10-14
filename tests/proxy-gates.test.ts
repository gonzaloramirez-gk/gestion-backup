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

  it("las APIs de sesión y la home siguen redirigiendo a /login sin cookie", () => {
    assert.equal(redirectTarget(call("/api/sync-status")), "/login")
    assert.equal(redirectTarget(call("/api/ingest/sheets")), "/login")
    assert.equal(redirectTarget(call("/")), "/login")
  })
})
