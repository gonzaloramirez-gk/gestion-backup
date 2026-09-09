/**
 * buildPusherAuth — pin del formato socket_id real de Pusher (`1234.5678`).
 *
 * Regresión: `/^[\w-]+$/` rechazaba el punto y POST realtime-auth devolvía
 * siempre 400. El formato válido es estrictamente `^\d+\.\d+$`.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { buildPusherAuth } from "@/lib/realtime/pusher-auth"

const base = {
  channel: "presence-guardias-general",
  key: "test-key",
  secret: "test-secret",
  userId: "user-1",
}

describe("buildPusherAuth socket_id", () => {
  it("acepta socket_id real `1234.5678` con forma HMAC `key:hex64`", () => {
    const result = buildPusherAuth({ ...base, socketId: "1234.5678" })
    assert.equal(result.ok, true)
    assert.match(result.ok ? result.auth : "", /^test-key:[0-9a-f]{64}$/)
  })

  it("rechaza socket_id sin punto", () => {
    const result = buildPusherAuth({ ...base, socketId: "12345678" })
    assert.equal(result.ok, false)
  })
})
