/**
 * GET /api/analytics/times + /api/analytics/scope — API de analíticas de solo
 * lectura (feature `api-analiticas`, docs/api-analytics.md).
 *
 * Cubre el surface: auth por token de API de la casa (401 sin token / inválido
 * / revocado, `x-api-token` alternativo), validación del rango y de foco
 * (400s), usuario inexistente (404), shapes EXACTOS de ambas vistas (mapeo
 * HH:MM + segundos, mismos números que el service), scope de actividad, solo
 * GET y rate limit (429 con Retry-After) del wrapper.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { GET as scopeGET } from "@/app/api/analytics/scope/route"
import * as scopeRoute from "@/app/api/analytics/scope/route"
import { GET as timesGET } from "@/app/api/analytics/times/route"
import * as timesRoute from "@/app/api/analytics/times/route"
import { revokeApiToken } from "@/lib/db/repos/api-tokens"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { upsertRpcPersonLink } from "@/lib/db/repos/rpc-links"
import { insertTask } from "@/lib/db/repos/tasks"
import { authorizeAnalyticsApi } from "@/lib/services/analytics-api"
import { createApiTokenForUsername, hashApiToken } from "@/lib/services/api-tokens"
import { getAnalyticsActivityScope } from "@/lib/services/initiative-times"
import { resetRateLimits } from "@/lib/services/rate-limit"
import { resetDb, testDb } from "./helpers/db"

let db: Client
let token = ""

const SCHEMA = "initiative-api-test"

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  resetRateLimits()
  await seedUser("user-a", "alice")
  token = (await createApiTokenForUsername("alice")).token
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

/**
 * Mismo fixture del service (mismos números esperados): ana, dos tareas de 1 h
 * el 2026-08-10 con un hueco de 60 min — bruto 7200, bache 10800 (self + hueco,
 * tarea-y-espera), neto 0, inicio 08:00 ART, fin 11:00 ART.
 */
async function seedTimesFixture(): Promise<void> {
  await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
  await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 3600 })
  await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-10T14:00:00.000Z", durationSeconds: 3600 })
}

async function seedProbeMember(): Promise<string> {
  const member = await insertMember("user-a", {
    name: "Ana Probe",
    role: "Agent",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

type CallResult = { status: number; json: Record<string, unknown>; headers: Headers }

async function callTimes(
  query: string,
  options: { token?: string | null; header?: "authorization" | "x-api-token" } = {},
): Promise<CallResult> {
  const headers: Record<string, string> = {}
  if (options.token !== null) {
    const value = options.token ?? token
    headers[options.header ?? "authorization"] = options.header === "x-api-token" ? value : `Bearer ${value}`
  }
  const response = await timesGET(new Request(`http://localhost/api/analytics/times${query}`, { headers }))
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, headers: response.headers }
}

async function callScope(query: string, options: { token?: string | null } = {}): Promise<CallResult> {
  const headers: Record<string, string> = {}
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? token}`
  const response = await scopeGET(new Request(`http://localhost/api/analytics/scope${query}`, { headers }))
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, headers: response.headers }
}

describe("GET /api/analytics/times — auth", () => {
  it("sin token → 401 fail-closed", async () => {
    const { status, json } = await callTimes("?desde=2026-08-10&hasta=2026-08-10&schema=x", { token: null })
    assert.equal(status, 401)
    assert.equal(json.ok, false)
    assert.equal(json.error, "No autorizado.")
  })

  it("token inválido → 401", async () => {
    const { status } = await callTimes("?desde=2026-08-10&hasta=2026-08-10&schema=x", { token: "no-existe" })
    assert.equal(status, 401)
  })

  it("token revocado → 401", async () => {
    await revokeApiToken(hashApiToken(token))
    const { status } = await callTimes("?desde=2026-08-10&hasta=2026-08-10&schema=x")
    assert.equal(status, 401)
  })

  it("acepta el header x-api-token (mismo sistema que /api/feedback)", async () => {
    await seedTimesFixture()
    const { status } = await callTimes("?desde=2026-08-10&hasta=2026-08-10&schema=" + SCHEMA, {
      header: "x-api-token",
    })
    assert.equal(status, 200)
  })
})

describe("GET /api/analytics/times — validación", () => {
  it("fecha inválida → 400 con motivo", async () => {
    const { status, json } = await callTimes("?desde=10/08/2026&schema=x")
    assert.equal(status, 400)
    assert.match(String(json.error), /desde/)
  })

  it("rango invertido → 400", async () => {
    const { status, json } = await callTimes("?desde=2026-08-10&hasta=2026-08-01&schema=x")
    assert.equal(status, 400)
    assert.match(String(json.error), /invertido/)
  })

  it("rango mayor a 92 días → 400", async () => {
    const { status, json } = await callTimes("?desde=2026-01-01&hasta=2026-06-01&schema=x")
    assert.equal(status, 400)
    assert.match(String(json.error), /92/)
  })

  it("foco inválido → 400", async () => {
    const { status, json } = await callTimes("?foco=todo&schema=x")
    assert.equal(status, 400)
    assert.match(String(json.error), /foco/)
  })

  it("schema y task juntos → 400", async () => {
    const { status, json } = await callTimes("?schema=x&task=y")
    assert.equal(status, 400)
    assert.match(String(json.error), /no ambos/)
  })

  it("sin schema ni task (foco iniciativa) → 400", async () => {
    const { status, json } = await callTimes("")
    assert.equal(status, 400)
    assert.match(String(json.error), /Falta/)
  })

  it("usuario inexistente → 404", async () => {
    const { status, json } = await callTimes("?foco=usuario&usuario=no-existe")
    assert.equal(status, 404)
    assert.equal(json.error, "Usuario no encontrado.")
  })
})

describe("GET /api/analytics/times — datos", () => {
  it("foco iniciativa (plataforma): shape exacto con HH:MM y segundos", async () => {
    await seedTimesFixture()
    const { status, json, headers } = await callTimes(`?desde=2026-08-10&hasta=2026-08-10&schema=${SCHEMA}`)
    assert.equal(status, 200)
    assert.equal(headers.get("cache-control"), "no-store")
    assert.equal(json.ok, true)
    assert.equal(json.foco, "iniciativa")
    assert.equal(json.fuente, "plataforma")
    assert.equal(json.iniciativa, SCHEMA)
    assert.deepEqual(json.rango, { desde: "2026-08-10", hasta: "2026-08-10" })
    assert.equal(json.celula, null)

    assert.deepEqual(json.totales, {
      brutoSegundos: 7200,
      pausasSegundos: 0,
      bacheSegundos: 10800,
      excesoSegundos: 0,
      justificadoSegundos: 0,
      pendienteSegundos: 10800,
      netoSegundos: 0,
    })

    const filas = json.filas as Array<Record<string, unknown>>
    assert.equal(filas.length, 1)
    assert.deepEqual(filas[0], {
      usuario: "ana",
      usuarioKey: "ana",
      celula: null,
      memberId: null,
      personId: null,
      inicio: "08:00",
      fin: "11:00",
      dias: 1,
      brutoSegundos: 7200,
      pausasSegundos: 0,
      bacheSegundos: 10800,
      excesoSegundos: 0,
      excesoPorPeriodo: { manana: 0, tarde: 0 },
      justificadoSegundos: 0,
      pendienteSegundos: 10800,
      netoSegundos: 0,
    })

    const serie = json.serie as Array<Record<string, unknown>>
    assert.equal(serie.length, 1)
    assert.deepEqual(serie[0], {
      fecha: "2026-08-10",
      brutoSegundos: 7200,
      pausasSegundos: 0,
      bacheSegundos: 10800,
      justificadoSegundos: 0,
      pendienteSegundos: 10800,
      netoSegundos: 0,
    })
  })

  it("foco usuario (inferido por `usuario`): member sin actividad responde shape vacío", async () => {
    const member = await insertMember("user-a", {
      name: "Ana Test",
      role: "Agent",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const { status, json } = await callTimes(`?usuario=${member.id}&desde=2026-08-01&hasta=2026-08-02`)
    assert.equal(status, 200)
    assert.equal(json.foco, "usuario")
    assert.deepEqual(json.usuario, { memberId: member.id, nombre: "Ana Test", celula: null })
    assert.deepEqual(json.filas, [])
    assert.equal((json.serie as Array<unknown>).length, 2, "serie del rango completo")
    assert.deepEqual(json.totales, {
      brutoSegundos: 0,
      bacheSegundos: 0,
      excesoSegundos: 0,
      justificadoSegundos: 0,
      pendienteSegundos: 0,
      netoSegundos: 0,
      brutoSumaSegundos: 0,
      solapadoSegundos: 0,
    })
  })
})

describe("solo GET", () => {
  it("times y scope no exportan otros métodos (Next responde 405)", () => {
    assert.equal((timesRoute as Record<string, unknown>).POST, undefined)
    assert.equal((timesRoute as Record<string, unknown>).PUT, undefined)
    assert.equal((scopeRoute as Record<string, unknown>).POST, undefined)
    assert.equal((scopeRoute as Record<string, unknown>).DELETE, undefined)
  })
})

describe("GET /api/analytics/scope", () => {
  it("sin actividad en el rango → catálogos vacíos con rango eco", async () => {
    const { status, json, headers } = await callScope("?desde=2026-08-10&hasta=2026-08-10")
    assert.equal(status, 200)
    assert.equal(headers.get("cache-control"), "no-store")
    assert.deepEqual(json.rango, { desde: "2026-08-10", hasta: "2026-08-10" })
    assert.deepEqual(json.iniciativas, [])
    assert.deepEqual(json.usuarios, [])
  })

  it("con actividad de plataforma (agregado 106): iniciativa con nombre", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await db.execute({
      sql: `INSERT INTO initiative_user_time_days
              (art_date, source, scope_id, user_key, union_seconds, intervals_json, computed_at)
            VALUES ('2026-08-10', 'supabase', ?, 'ana', 7200, '[]', ?)`,
      args: [SCHEMA, new Date().toISOString()],
    })
    const { status, json } = await callScope("?desde=2026-08-10&hasta=2026-08-10")
    assert.equal(status, 200)
    assert.deepEqual(json.iniciativas, [{ id: SCHEMA, nombre: "Init", fuente: "plataforma" }])
  })

  it("rango inválido → 400 (misma validación que times)", async () => {
    const { status } = await callScope("?desde=2026-08-10&hasta=2026-08-01")
    assert.equal(status, 400)
  })

  it("sin token → 401", async () => {
    const { status } = await callScope("", { token: null })
    assert.equal(status, 401)
  })
})

describe("GET /api/analytics/times — params contradictorios (verificación B1)", () => {
  it("foco usuario con schema/task/celula → 400 (nunca 200 ignorando uno en silencio)", async () => {
    const memberId = await seedProbeMember()
    const q = "&desde=2026-08-10&hasta=2026-08-10"
    const sinFoco = await callTimes(`?usuario=${memberId}&schema=${SCHEMA}${q}`)
    assert.equal(sinFoco.status, 400)
    assert.match(String(sinFoco.json.error), /usuario/)
    assert.equal((await callTimes(`?foco=usuario&usuario=${memberId}&schema=${SCHEMA}${q}`)).status, 400)
    assert.equal((await callTimes(`?foco=usuario&usuario=${memberId}&task=t1${q}`)).status, 400)
    assert.equal((await callTimes(`?foco=usuario&usuario=${memberId}&celula=Celula5${q}`)).status, 400)
  })

  it("borde de 92 días: 92 OK, 93 → 400", async () => {
    assert.equal((await callTimes(`?desde=2026-01-01&hasta=2026-04-02&schema=${SCHEMA}`)).status, 200)
    const bad = await callTimes(`?desde=2026-01-01&hasta=2026-04-03&schema=${SCHEMA}`)
    assert.equal(bad.status, 400)
    assert.match(String(bad.json.error), /92/)
  })

  it("token por query string → 401 (solo headers)", async () => {
    const { status } = await callTimes(`?desde=2026-08-10&hasta=2026-08-10&schema=x&token=${token}`, { token: null })
    assert.equal(status, 401)
  })

  it("no-store también en 400/401/404", async () => {
    assert.equal((await callTimes("?desde=10/08/2026&schema=x")).headers.get("cache-control"), "no-store")
    assert.equal((await callTimes("?schema=x", { token: null })).headers.get("cache-control"), "no-store")
    assert.equal((await callTimes("?foco=usuario&usuario=nope")).headers.get("cache-control"), "no-store")
  })

  it("foco usuario CON actividad: filas por iniciativa con la unión del 106", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 3600 })
    const memberId = await seedProbeMember()
    const at = new Date().toISOString()
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('per-ana', 'ana probe', 'Ana Probe', ?)",
      args: [at],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'per-ana' WHERE id = ?", args: [memberId] })
    await upsertRpcPersonLink("ana", "per-ana", null)
    await db.execute({
      sql: `INSERT OR REPLACE INTO initiative_user_time_days
              (art_date, source, scope_id, user_key, union_seconds, intervals_json, computed_at)
            VALUES ('2026-08-10', 'supabase', ?, 'ana', 4500, '[[43200,47700]]', ?)`,
      args: [SCHEMA, at],
    })
    const { status, json } = await callTimes(`?desde=2026-08-10&hasta=2026-08-10&foco=usuario&usuario=${memberId}`)
    assert.equal(status, 200)
    assert.deepEqual(json.usuario, { memberId, nombre: "Ana Probe", celula: null })
    const filas = json.filas as Array<Record<string, unknown>>
    assert.equal(filas.length, 1)
    assert.equal(filas[0].iniciativaId, SCHEMA)
    assert.equal(filas[0].fuente, "plataforma")
    assert.equal(filas[0].brutoSegundos, 4500)
    assert.equal(filas[0].solapadoSegundos, 0)
  })

  it("los ids de /scope pasan tal cual a /times (planilla y plataforma)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    const task = await insertTask("user-a", { title: "Probe Task" })
    const memberId = await seedProbeMember()
    const at = new Date().toISOString()
    await db.execute({
      sql: `INSERT OR REPLACE INTO initiative_user_time_days
              (art_date, source, scope_id, user_key, union_seconds, intervals_json, computed_at)
            VALUES ('2026-08-10', 'supabase', ?, 'ana', 7200, '[]', ?)`,
      args: [SCHEMA, at],
    })
    await db.execute({
      sql: `INSERT OR REPLACE INTO initiative_user_time_days
              (art_date, source, scope_id, user_key, union_seconds, intervals_json, computed_at)
            VALUES ('2026-08-10', 'sheet', ?, ?, 3600, '[]', ?)`,
      args: [task.id, memberId, at],
    })
    const scope = await callScope("?desde=2026-08-10&hasta=2026-08-10")
    assert.equal(scope.status, 200)
    assert.deepEqual(scope.json.iniciativas, [
      { id: task.id, nombre: "Probe Task", fuente: "planilla" },
      { id: SCHEMA, nombre: "Init", fuente: "plataforma" },
    ])
    assert.deepEqual(scope.json.usuarios, [{ memberId, nombre: "Ana Probe", celula: null }])
    assert.equal((await callTimes(`?desde=2026-08-10&hasta=2026-08-10&schema=${SCHEMA}`)).status, 200)
    assert.equal((await callTimes(`?desde=2026-08-10&hasta=2026-08-10&task=${task.id}`)).status, 200)
  })

  it("500 genérico sin detalle ni stack", async () => {
    await db.execute("DROP TABLE gap_justifications")
    const { status, json, headers } = await callTimes(`?desde=2026-08-10&hasta=2026-08-10&schema=${SCHEMA}`)
    assert.equal(status, 500)
    assert.deepEqual(json, { ok: false, error: "Error interno." })
    assert.equal(headers.get("cache-control"), "no-store")
  })
})

describe("matching RPC por nombre canónico (regresión del bulk, incidente 2026-10-14)", () => {
  it("username tipo código (ext_*) con full name real entra al scope de su célula", async () => {
    // Persona "Martina Lapenta" SIN vínculo manual y con email derivado que NO
    // existe: el único camino es el canonical del rpc_full_name real.
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('martina.lapenta', 'martina.lapenta', 'Martina Lapenta', ?)",
      args: [new Date().toISOString()],
    })
    const member = await insertMember("user-a", {
      name: "Martina Lapenta",
      role: "Agent",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    // `insertMember` → `reclusterCelula` vincula el member a la persona
    // canónica 'martina.lapenta' apenas la fila de people existe (id canónico).
    await db.execute({ sql: "UPDATE users SET celula = 'Celula 5' WHERE id = 'user-a'" })
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertDelivery({
      eventId: 1,
      schemaId: SCHEMA,
      taskId: "t1",
      rpcUsername: "ext_malapent",
      rpcFullName: "Martina Lapenta",
      submittedAt: "2026-08-10T12:00:00.000Z",
      durationSeconds: 3600,
    })

    const activity = await getAnalyticsActivityScope({
      range: { desde: "2026-08-10", hasta: "2026-08-10" },
      celula: "Celula 5",
    })
    assert.ok(
      activity.schemaIds.has(SCHEMA),
      "la iniciativa entra al scope de Célula 5 vía canonical del full name (el bulk completa el nombre faltante)",
    )
    assert.ok(activity.memberIds.has(member.id), "el member de la persona resuelta entra al scope")
  })
})

describe("rate limit del wrapper", () => {
  it("superar el máximo → 429 con Retry-After", async () => {
    const request = new Request("http://localhost/api/analytics/times", {
      headers: { authorization: `Bearer ${token}`, "x-forwarded-for": "10.9.9.9" },
    })
    const now = Date.now()
    const first = await authorizeAnalyticsApi(request, { max: 1, nowMs: now })
    assert.equal(first.ok, true)

    const second = await authorizeAnalyticsApi(request, { max: 1, nowMs: now })
    assert.equal(second.ok, false)
    if (!second.ok) {
      assert.equal(second.response.status, 429)
      assert.ok(Number(second.response.headers.get("retry-after")) >= 1)
      assert.equal(second.response.headers.get("cache-control"), "no-store")
      assert.match(String(((await second.response.json()) as Record<string, unknown>).error), /Demasiados/)
    }
  })
})
