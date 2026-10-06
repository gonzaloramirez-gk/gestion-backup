/**
 * POST /api/feedback — endpoint externo de feedback (tracking records).
 *
 * Cubre auth por token (401), resolución email → persona → member del tenant
 * (404), validación (400/422), creación con evaluaciones + tareas, idempotencia
 * por `Idempotency-Key` y el rechazo de métodos distintos de POST.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { POST } from "@/app/api/feedback/route"
import * as feedbackRoute from "@/app/api/feedback/route"
import { insertMember } from "@/lib/db/repos/members"
import {
  listEvaluationsByRecords,
  listTrackingByMember,
  listTrackingTasksByRecords,
} from "@/lib/db/repos/tracking"
import { createApiTokenForUsername } from "@/lib/services/api-tokens"
import { resetDb, testDb } from "./helpers/db"

let db: Client
let token = ""
let memberId = ""

const EMAIL = "juan.perez@grupokelsoft.com"

beforeEach(async () => {
  await resetDb()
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

type CallOptions = {
  token?: string | null
  header?: "authorization" | "x-api-token"
  idempotencyKey?: string
  rawBody?: string
}

async function callFeedback(
  body: unknown,
  options: CallOptions = {},
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (options.token !== null) {
    const value = options.token ?? token
    headers[options.header ?? "authorization"] = options.header === "x-api-token" ? value : `Bearer ${value}`
  }
  if (options.idempotencyKey) headers["idempotency-key"] = options.idempotencyKey
  const request = new Request("http://localhost/api/feedback", {
    method: "POST",
    headers,
    body: options.rawBody ?? JSON.stringify(body),
  })
  const response = await POST(request)
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

describe("POST /api/feedback — auth", () => {
  it("sin token → 401", async () => {
    const { status, json } = await callFeedback({ email: EMAIL, content: "ok" }, { token: null })
    assert.equal(status, 401)
    assert.equal(json.ok, false)
  })

  it("token inválido → 401", async () => {
    const { status } = await callFeedback({ email: EMAIL, content: "ok" }, { token: "no-existe" })
    assert.equal(status, 401)
  })

  it("x-api-token como alternativa a Bearer", async () => {
    const { status, json } = await callFeedback(
      { email: EMAIL, content: "ok" },
      { header: "x-api-token" },
    )
    assert.equal(status, 200)
    assert.equal(json.ok, true)
  })

  it("solo POST: el módulo no exporta GET", () => {
    assert.equal((feedbackRoute as Record<string, unknown>).GET, undefined)
  })
})

describe("POST /api/feedback — resolución de miembro", () => {
  it("JSON malformado → 400", async () => {
    const { status, json } = await callFeedback(null, { rawBody: "{no-es-json" })
    assert.equal(status, 400)
    assert.equal(json.ok, false)
  })

  it("cuerpo que no es objeto → 422", async () => {
    const { status } = await callFeedback([1, 2, 3])
    assert.equal(status, 422)
  })

  it("email ausente → 422", async () => {
    const { status, json } = await callFeedback({ content: "ok" })
    assert.equal(status, 422)
    assert.match(String(json.error), /email/)
  })

  it("email sin persona → 404", async () => {
    const { status } = await callFeedback({ email: "nadie@x.com", content: "ok" })
    assert.equal(status, 404)
  })

  it("persona sin member en el tenant → 404", async () => {
    await seedUser("user-b", "bob")
    await seedPerson("maria.gomez", "Maria Gomez", "maria.gomez@x.com")
    await seedMember("user-b", "maria.gomez", "Maria Gomez")

    // El token de alice (user-a) no ve el member de bob (user-b).
    const { status } = await callFeedback({ email: "maria.gomez@x.com", content: "ok" })
    assert.equal(status, 404)
  })
})

describe("POST /api/feedback — creación", () => {
  it("crea el record con evaluaciones y tareas (mismo contenido que /tracking)", async () => {
    const { status, json } = await callFeedback({
      email: EMAIL,
      contentHtml: "<p>Buen desempeño</p><script>alert(1)</script>",
      recordDate: "2026-09-01",
      evaluations: [
        { areaId: "compliance", score: 5 },
        { areaId: "quality", score: 4 },
      ],
      tasks: [{ title: "Llamar clientes", description: "10 llamados", progress: 50 }],
    })

    assert.equal(status, 200)
    assert.equal(json.ok, true)
    const recordId = String(json.recordId)

    const records = await listTrackingByMember("user-a", memberId)
    const record = records.find((r) => r.id === recordId)
    assert.ok(record)
    assert.equal(record?.contentHtml, "<p>Buen desempeño</p>") // script sanitizado
    assert.equal(record?.recordDate, "2026-09-01")
    assert.equal(record?.rating, 5) // (5+4)/2 redondeado

    const evaluations = await listEvaluationsByRecords("user-a", [recordId])
    assert.deepEqual(
      evaluations.map((e) => [e.areaId, e.score]).sort(),
      [
        ["compliance", 5],
        ["quality", 4],
      ],
    )

    const tasks = await listTrackingTasksByRecords("user-a", [recordId])
    assert.equal(tasks.length, 1)
    assert.equal(tasks[0].title, "Llamar clientes")
    assert.equal(tasks[0].progress, 50)
  })

  it("content plano se escapa y se envuelve en <p>", async () => {
    const { status, json } = await callFeedback({
      email: EMAIL,
      content: "<b>hola</b> & adiós",
    })
    assert.equal(status, 200)

    const records = await listTrackingByMember("user-a", memberId)
    const record = records.find((r) => r.id === String(json.recordId))
    assert.equal(record?.contentHtml, "<p>&lt;b&gt;hola&lt;/b&gt; &amp; adiós</p>")
  })

  it("comentario vacío → 422", async () => {
    const { status } = await callFeedback({ email: EMAIL })
    assert.equal(status, 422)
  })

  it("área o score inválidos → 422", async () => {
    const badArea = await callFeedback({ email: EMAIL, content: "ok", evaluations: [{ areaId: "nope", score: 3 }] })
    assert.equal(badArea.status, 422)

    const badScore = await callFeedback({ email: EMAIL, content: "ok", evaluations: [{ areaId: "quality", score: 9 }] })
    assert.equal(badScore.status, 422)
  })
})

describe("POST /api/feedback — idempotencia", () => {
  it("el replay con la misma Idempotency-Key devuelve el mismo recordId sin duplicar", async () => {
    const body = { email: EMAIL, content: "primer intento" }
    const first = await callFeedback(body, { idempotencyKey: "req-1" })
    assert.equal(first.status, 200)

    const second = await callFeedback({ email: EMAIL, content: "otro intento" }, { idempotencyKey: "req-1" })
    assert.equal(second.status, 200)
    assert.equal(second.json.recordId, first.json.recordId)

    const records = await listTrackingByMember("user-a", memberId)
    assert.equal(records.length, 1)
  })

  it("keys distintas crean records distintos", async () => {
    const first = await callFeedback({ email: EMAIL, content: "a" }, { idempotencyKey: "k1" })
    const second = await callFeedback({ email: EMAIL, content: "b" }, { idempotencyKey: "k2" })
    assert.notEqual(first.json.recordId, second.json.recordId)
    assert.equal((await listTrackingByMember("user-a", memberId)).length, 2)
  })
})
