/**
 * API tokens (migration 094) — hashing, persistence, revocation, auth and the
 * feedback idempotency helpers. The clear token is never stored: every assert
 * compares against its sha256 hex.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  findActiveApiTokenByHash,
  getApiFeedbackRequest,
  insertApiFeedbackRequest,
  insertApiToken,
  listApiTokensByUser,
  revokeApiToken,
} from "@/lib/db/repos/api-tokens"
import {
  authenticateApiToken,
  createApiTokenForUsername,
  generateApiToken,
  hashApiToken,
} from "@/lib/services/api-tokens"
import { migrate } from "@/lib/db/migrate"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

function requestWith(headers: Record<string, string>): Request {
  return new Request("http://localhost/api/feedback", { method: "POST", headers })
}

describe("generateApiToken / hashApiToken", () => {
  it("genera tokens distintos, URL-safe y de alta entropía", () => {
    const a = generateApiToken()
    const b = generateApiToken()
    assert.notEqual(a, b)
    assert.match(a, /^[A-Za-z0-9_-]+$/)
    assert.ok(a.length >= 40)
  })

  it("hashApiToken es sha256 hex determinista y distinto por token", () => {
    const token = generateApiToken()
    const hash = hashApiToken(token)
    assert.match(hash, /^[0-9a-f]{64}$/)
    assert.equal(hashApiToken(token), hash)
    assert.notEqual(hashApiToken(generateApiToken()), hash)
  })
})

describe("repo de tokens: insert / find / revoke / list", () => {
  it("insert persiste solo el hash y find lo devuelve activo", async () => {
    await seedUser("user-a", "alice")
    const raw = generateApiToken()
    const created = await insertApiToken({ userId: "user-a", tokenHash: hashApiToken(raw), label: "CRM" })

    assert.equal(created.userId, "user-a")
    assert.equal(created.label, "CRM")
    assert.equal(created.revokedAt, null)

    const found = await findActiveApiTokenByHash(hashApiToken(raw))
    assert.equal(found?.id, created.id)
    assert.equal(found?.userId, "user-a")

    // El token en claro no está en la base.
    const rows = await db.execute({ sql: "SELECT token_hash FROM api_tokens WHERE user_id = ?", args: ["user-a"] })
    assert.equal((rows.rows[0] as unknown as { token_hash: string }).token_hash, hashApiToken(raw))
    assert.notEqual((rows.rows[0] as unknown as { token_hash: string }).token_hash, raw)
  })

  it("revoca por hash (idempotente) y el token deja de resolver", async () => {
    await seedUser("user-a", "alice")
    const raw = generateApiToken()
    const created = await insertApiToken({ userId: "user-a", tokenHash: hashApiToken(raw) })

    assert.equal(await revokeApiToken(hashApiToken(raw)), true)
    assert.equal(await findActiveApiTokenByHash(hashApiToken(raw)), undefined)
    assert.equal(await revokeApiToken(hashApiToken(raw)), false)

    // La fila sigue existiendo (auditoría), solo cambia revoked_at.
    const row = await db.execute({ sql: "SELECT revoked_at FROM api_tokens WHERE id = ?", args: [created.id] })
    assert.notEqual((row.rows[0] as unknown as { revoked_at: string | null }).revoked_at, null)
  })

  it("revoca por id y un hash desconocido no resuelve", async () => {
    await seedUser("user-a", "alice")
    const created = await insertApiToken({ userId: "user-a", tokenHash: hashApiToken(generateApiToken()) })

    assert.equal(await revokeApiToken(created.id), true)
    assert.equal(await findActiveApiTokenByHash(hashApiToken(generateApiToken())), undefined)
  })

  it("listApiTokensByUser filtra por tenant", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await insertApiToken({ userId: "user-a", tokenHash: hashApiToken(generateApiToken()) })
    await insertApiToken({ userId: "user-a", tokenHash: hashApiToken(generateApiToken()) })
    await insertApiToken({ userId: "user-b", tokenHash: hashApiToken(generateApiToken()) })

    assert.equal((await listApiTokensByUser("user-a")).length, 2)
    assert.equal((await listApiTokensByUser("user-b")).length, 1)
  })
})

describe("createApiTokenForUsername", () => {
  it("username desconocido → error claro", async () => {
    await assert.rejects(() => createApiTokenForUsername("nadie"), /Usuario desconocido: nadie/)
  })

  it("crea el token una vez y persiste solo el hash", async () => {
    await seedUser("user-a", "alice")
    const { token, userId, label } = await createApiTokenForUsername("alice", "integraciones")

    assert.equal(userId, "user-a")
    assert.equal(label, "integraciones")
    const found = await findActiveApiTokenByHash(hashApiToken(token))
    assert.equal(found?.userId, "user-a")
    assert.equal(found?.label, "integraciones")
    assert.equal(await findActiveApiTokenByHash(token), undefined) // el claro no es la clave
  })
})

describe("authenticateApiToken (fail-closed)", () => {
  it("acepta Bearer y x-api-token; rechaza ausente/desconocido/revocado", async () => {
    await seedUser("user-a", "alice")
    const { token } = await createApiTokenForUsername("alice")

    assert.deepEqual(await authenticateApiToken(requestWith({ authorization: `Bearer ${token}` })), { userId: "user-a" })
    assert.deepEqual(await authenticateApiToken(requestWith({ "x-api-token": token })), { userId: "user-a" })
    assert.equal(await authenticateApiToken(requestWith({})), null)
    assert.equal(await authenticateApiToken(requestWith({ authorization: "Bearer nope" })), null)

    await revokeApiToken(hashApiToken(token))
    assert.equal(await authenticateApiToken(requestWith({ authorization: `Bearer ${token}` })), null)
  })
})

describe("idempotencia de feedback (repo)", () => {
  it("get/insert por (user_id, key); el primer record gana", async () => {
    await seedUser("user-a", "alice")
    assert.equal(await getApiFeedbackRequest("user-a", "k1"), undefined)

    await insertApiFeedbackRequest({ userId: "user-a", idempotencyKey: "k1", recordId: "rec-1" })
    assert.deepEqual(await getApiFeedbackRequest("user-a", "k1"), { recordId: "rec-1" })

    // Replay con otro record_id: ON CONFLICT DO NOTHING conserva el primero.
    await insertApiFeedbackRequest({ userId: "user-a", idempotencyKey: "k1", recordId: "rec-2" })
    assert.deepEqual(await getApiFeedbackRequest("user-a", "k1"), { recordId: "rec-1" })
    // La misma key en otro tenant es independiente.
    assert.equal(await getApiFeedbackRequest("user-b", "k1"), undefined)
  })
})

describe("migración 094 — api_tokens + idempotencia", () => {
  it("las tablas existen y migrate() dos veces es no-op", async () => {
    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('api_tokens','api_feedback_requests') ORDER BY name",
    )
    assert.deepEqual(
      tables.rows.map((row) => (row as unknown as { name: string }).name),
      ["api_feedback_requests", "api_tokens"],
    )

    await migrate(db)
    const duplicates = await db.execute(
      "SELECT version, COUNT(*) AS n FROM schema_migrations GROUP BY version HAVING n > 1",
    )
    assert.equal(duplicates.rows.length, 0)
  })
})
