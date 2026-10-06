/**
 * Rate limiting — reusable sliding-window limiter + POST /api/feedback wiring.
 *
 * Unit tests cover the limiter contract (allow/block, remaining, retryAfter,
 * window expiry, key isolation, reset, bounded pruning) with an injected clock.
 * Endpoint tests cover the per-IP limit (before auth → 429 instead of 401) and
 * the per-tenant limit (after auth), plus `Retry-After`.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { POST } from "@/app/api/feedback/route"
import { insertMember } from "@/lib/db/repos/members"
import { listTrackingByMember } from "@/lib/db/repos/tracking"
import { createApiTokenForUsername } from "@/lib/services/api-tokens"
import {
  RATE_LIMIT_DEFAULT_MAX,
  RATE_LIMIT_MAX_KEYS,
  checkRateLimit,
  rateLimitTrackedKeys,
  resetRateLimits,
} from "@/lib/services/rate-limit"
import { resetDb, testDb } from "./helpers/db"

const EMAIL = "juan.perez@grupokelsoft.com"

describe("checkRateLimit", () => {
  beforeEach(() => {
    resetRateLimits()
  })

  it("permite hasta max y bloquea el siguiente, con retryAfter estable", () => {
    const opts = { max: 3, windowMs: 60_000, nowMs: 1_000 }
    assert.deepEqual(checkRateLimit("k", opts), { allowed: true, remaining: 2, retryAfterMs: 0 })
    assert.deepEqual(checkRateLimit("k", { ...opts, nowMs: 1_010 }), {
      allowed: true,
      remaining: 1,
      retryAfterMs: 0,
    })
    assert.deepEqual(checkRateLimit("k", { ...opts, nowMs: 1_020 }), {
      allowed: true,
      remaining: 0,
      retryAfterMs: 0,
    })

    const blocked = checkRateLimit("k", { ...opts, nowMs: 1_030 })
    assert.equal(blocked.allowed, false)
    assert.equal(blocked.remaining, 0)
    // El hit más viejo (1_000) sale de la ventana en 1_000 + 60_000.
    assert.equal(blocked.retryAfterMs, 59_970)
  })

  it("los hits bloqueados no se registran: la ventana drena sola", () => {
    const opts = { max: 1, windowMs: 1_000 }
    assert.equal(checkRateLimit("k", { ...opts, nowMs: 0 }).allowed, true)
    assert.equal(checkRateLimit("k", { ...opts, nowMs: 500 }).allowed, false)
    // A los 1_000 ms el hit original ya expiró (borde: no cuenta).
    assert.equal(checkRateLimit("k", { ...opts, nowMs: 1_000 }).allowed, true)
  })

  it("aísla por key y no mezcla ventanas", () => {
    const opts = { max: 1, windowMs: 60_000, nowMs: 0 }
    assert.equal(checkRateLimit("a", opts).allowed, true)
    assert.equal(checkRateLimit("b", opts).allowed, true)
    assert.equal(checkRateLimit("a", { ...opts, nowMs: 1 }).allowed, false)
    assert.equal(checkRateLimit("b", { ...opts, nowMs: 1 }).allowed, false)
  })

  it("resetRateLimits limpia todo el estado", () => {
    const opts = { max: 1, windowMs: 60_000, nowMs: 0 }
    assert.equal(checkRateLimit("k", opts).allowed, true)
    assert.equal(checkRateLimit("k", opts).allowed, false)
    resetRateLimits()
    assert.equal(checkRateLimit("k", opts).allowed, true)
    assert.equal(rateLimitTrackedKeys(), 1)
  })

  it("poda keys viejas cuando el mapa supera el cap", () => {
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS + 10; i++) {
      checkRateLimit(`stale-${i}`, { max: 1, windowMs: 1_000, nowMs: 0 })
    }
    // El cap ya se respetó durante el llenado (evictando las más viejas).
    assert.equal(rateLimitTrackedKeys(), RATE_LIMIT_MAX_KEYS)

    // Un check lejano en el futuro poda TODAS las keys sin hits vivos.
    checkRateLimit("fresh", { max: 1, windowMs: 1_000, nowMs: 10_000 })
    assert.equal(rateLimitTrackedKeys(), 1)
  })

  it("no crece sin límite: evicta las keys más viejas si todas están vivas", () => {
    for (let i = 0; i < RATE_LIMIT_MAX_KEYS + 5; i++) {
      checkRateLimit(`live-${i}`, { max: 1, windowMs: 60_000, nowMs: 0 })
    }
    assert.ok(rateLimitTrackedKeys() <= RATE_LIMIT_MAX_KEYS)
  })
})

describe("POST /api/feedback — rate limit", () => {
  let db: Client
  let token = ""
  let memberId = ""

  beforeEach(async () => {
    await resetDb()
    resetRateLimits()
    db = await testDb()
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez", EMAIL)
    memberId = await seedMember("user-a", "juan.perez", "Juan Perez")
    token = (await createApiTokenForUsername("alice")).token
  })

  async function seedUser(id: string, username: string): Promise<void> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
      args: [id, username, "hash", new Date().toISOString()],
    })
  }

  async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: [id, id, displayName, new Date().toISOString(), email],
    })
  }

  async function seedMember(userId: string, personId: string, name: string): Promise<string> {
    const member = await insertMember(userId, {
      name,
      role: "Agent",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    await db.execute({ sql: "UPDATE members SET person_id = ? WHERE id = ?", args: [personId, member.id] })
    return member.id
  }

  async function callFeedback(
    body: unknown,
    options: { token?: string | null; ip?: string } = {},
  ): Promise<{ status: number; json: Record<string, unknown>; retryAfter: string | null }> {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (options.token !== null) headers.authorization = `Bearer ${options.token ?? token}`
    if (options.ip) headers["x-forwarded-for"] = options.ip
    const request = new Request("http://localhost/api/feedback", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    })
    const response = await POST(request)
    return {
      status: response.status,
      json: (await response.json()) as Record<string, unknown>,
      retryAfter: response.headers.get("retry-after"),
    }
  }

  it("por IP: el pedido N+1 responde 429 ANTES del 401", async () => {
    const ip = "203.0.113.7"
    for (let i = 0; i < RATE_LIMIT_DEFAULT_MAX; i++) checkRateLimit(`ip:${ip}`)

    const { status, json, retryAfter } = await callFeedback(
      { email: EMAIL, content: "ok" },
      { token: null, ip },
    )
    assert.equal(status, 429)
    assert.equal(json.ok, false)
    assert.ok(Number(retryAfter) >= 1)
  })

  it("por tenant: excedido el límite del supervisor → 429 sin crear el record", async () => {
    for (let i = 0; i < RATE_LIMIT_DEFAULT_MAX; i++) checkRateLimit("tenant:user-a")

    const { status, json, retryAfter } = await callFeedback({ email: EMAIL, content: "ok" })
    assert.equal(status, 429)
    assert.match(String(json.error), /Demasiados pedidos/)
    assert.ok(Number(retryAfter) >= 1)
    assert.equal((await listTrackingByMember("user-a", memberId)).length, 0)
  })

  it("bajo el límite el endpoint sigue creando el record (200)", async () => {
    const { status, json } = await callFeedback({ email: EMAIL, content: "ok" })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
  })
})
