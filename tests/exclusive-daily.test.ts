/**
 * Contrato de tiempos exclusivos — integración `GET /api/analytics/daily`
 * (odd/tasks/tiempos-exclusivos.md, docs/api-analytics-daily.md).
 *
 * Cubre con datos ficticios (casos obligatorios del contrato): A→B→A por
 * tramos reales, solape entre iniciativas → sin atribuir + tope de pendiente,
 * aliases consolidados, identidad sin resolver explícita, archivadas
 * discoverables, rango multi-día con filas diarias, filtros usuario/célula,
 * planilla por el writer real (stats + 106) y el surface de la ruta
 * (401/400/no-store/determinismo).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { GET as dailyGET } from "@/app/api/analytics/daily/route"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { upsertRpcPersonLink } from "@/lib/db/repos/rpc-links"
import { insertTask } from "@/lib/db/repos/tasks"
import { createApiTokenForUsername } from "@/lib/services/api-tokens"
import { resetRateLimits } from "@/lib/services/rate-limit"
import { recomputeTaskSheetDates } from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"

let db: Client
let token = ""

const DAY = "2026-08-10"
const SCHEMA_A = "excl-a"
const SCHEMA_B = "excl-b"

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  resetRateLimits()
  await seedUser("user-a", "alice")
  token = (await createApiTokenForUsername("alice")).token
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', NULL, ?)",
    args: [id, username, new Date().toISOString()],
  })
}

/** La célula vive en `users` (la del supervisor dueño del member en el global). */
async function setUserCelula(userId: string, celula: string): Promise<void> {
  await db.execute({ sql: "UPDATE users SET celula = ? WHERE id = ?", args: [celula, userId] })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedMember(ownerUserId: string, personId: string | null): Promise<string> {
  const member = await insertMember(ownerUserId, {
    name: personId ?? "Sin persona",
    role: "Agent",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  if (personId) {
    await db.execute({
      sql: "UPDATE members SET person_id = ? WHERE id = ?",
      args: [personId, member.id],
    })
  }
  return member.id
}

async function callDaily(query: string, options: { token?: string | null } = {}): Promise<{
  status: number
  json: Record<string, unknown>
  headers: Headers
}> {
  const headers: Record<string, string> = {}
  if (options.token !== null) headers.authorization = `Bearer ${options.token ?? token}`
  const response = await dailyGET(new Request(`http://localhost/api/analytics/daily${query}`, { headers }))
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, headers: response.headers }
}

type Fila = Record<string, unknown>

function filasOf(json: Record<string, unknown>): Fila[] {
  return json.filas as Fila[]
}

function filaOf(json: Record<string, unknown>, iniciativaId: string): Fila {
  const fila = filasOf(json).find((entry) => entry.iniciativaId === iniciativaId)
  assert.ok(fila, `fila ${iniciativaId} presente`)
  return fila
}

describe("GET /api/analytics/daily — motor exclusivo (integración)", () => {
  it("A→B→A: atribución por tramos reales, sin doble conteo", async () => {
    await seedPerson("per-ana", "Ana")
    const memberId = await seedMember("user-a", "per-ana")
    await setUserCelula("user-a", "Celula 1")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertInitiative({ schemaId: SCHEMA_B, name: "B" })
    // A: 09–10 ART y 12–14 ART; B: 10–12 ART (todo consecutivo, sin solapes).
    // Los tiempos son NETOS (migración 114): el tramo 12–14 de A pierde el
    // almuerzo 12:55–14:00 (65 min) y el 10–12 de B pierde el break 11:00–11:15.
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA_B, taskId: "t2", rpcUsername: "ana", submittedAt: `${DAY}T15:00:00.000Z`, durationSeconds: 7200 })
    await upsertDelivery({ eventId: 3, schemaId: SCHEMA_A, taskId: "t3", rpcUsername: "ana", submittedAt: `${DAY}T17:00:00.000Z`, durationSeconds: 7200 })

    const { status, json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    assert.equal(status, 200)
    assert.equal(json.versionContrato, "1")
    assert.equal(json.versionCalculo, "tiempos-exclusivos-v1")
    assert.equal(json.zonaHoraria, "America/Argentina/Buenos_Aires")
    assert.deepEqual(json.rango, { desde: DAY, hasta: DAY })
    assert.equal(String(json.snapshotId).length, 16)
    assert.equal(json.estadoActualizacion, "completo")
    assert.ok(json.datosHasta, "watermark presente")

    const filaA = filaOf(json, `plataforma:${SCHEMA_A}`)
    const filaB = filaOf(json, `plataforma:${SCHEMA_B}`)
    assert.equal(filaA.registradoSegundos, 6900, "A = 1h + (2h − 65 min de almuerzo)")
    assert.equal(filaA.atribuidoSegundos, 6900)
    assert.equal(filaB.registradoSegundos, 6300, "B = 2h − 15 min de break")
    assert.equal(filaB.atribuidoSegundos, 6300)
    assert.equal(filaA.usuarioKey, "ana")
    assert.equal(filaA.personId, "per-ana")
    assert.equal(filaA.memberId, memberId)
    assert.equal(filaA.celula, "Celula 1")
    assert.equal(filaA.tiempoEstimadoSegundos, 0, "v1 no estima nunca")

    // Invariantes (contrato S9): aplicado ≤ atribuido y neto = atribuido − aplicado.
    for (const fila of [filaA, filaB]) {
      const atribuido = Number(fila.atribuidoSegundos)
      const aplicado = Number(fila.pendienteAplicadoSegundos)
      assert.ok(aplicado <= atribuido)
      assert.equal(fila.netoSegundos, atribuido - aplicado)
    }

    const usuariosDia = json.usuariosDia as Fila[]
    assert.equal(usuariosDia.length, 1)
    assert.equal(usuariosDia[0].tiempoAtribuidoSegundos, 13200, "6900 + 6300 netos")
    assert.equal(usuariosDia[0].tiempoSinAtribuirSegundos, 0)
    assert.equal(usuariosDia[0].estadoCalidad, "confirmado")
    assert.deepEqual(usuariosDia[0].motivosCalidad, [])
  })

  it("solape entre iniciativas → sin atribuir con motivo, y pendiente capado al tiempo atribuido", async () => {
    await seedPerson("per-ana", "Ana")
    await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertInitiative({ schemaId: SCHEMA_B, name: "B" })
    // A: 09–11 ART (2 h); B: 10–11 ART (1 h) DENTRO de A → esa hora es ambigua.
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T14:00:00.000Z`, durationSeconds: 7200 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA_B, taskId: "t2", rpcUsername: "ana", submittedAt: `${DAY}T14:00:00.000Z`, durationSeconds: 3600 })

    const { status, json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    assert.equal(status, 200)
    assert.equal(filaOf(json, `plataforma:${SCHEMA_A}`).atribuidoSegundos, 3600, "solo 09–10 exclusivo")
    assert.equal(filaOf(json, `plataforma:${SCHEMA_B}`).atribuidoSegundos, 0, "tapada por A")

    const usuariosDia = json.usuariosDia as Fila[]
    assert.equal(usuariosDia[0].tiempoSinAtribuirSegundos, 3600)
    assert.equal(usuariosDia[0].estadoCalidad, "inconsistente")
    assert.deepEqual(usuariosDia[0].motivosCalidad, ["solape_entre_iniciativas"])

    // Fila B: atribuido 0 → el pendiente calculado no se aplica; queda diagnóstico.
    const filaB = filaOf(json, `plataforma:${SCHEMA_B}`)
    assert.equal(filaB.pendienteAplicadoSegundos, 0)
    assert.equal(filaB.excesoNoAplicadoSegundos, filaB.pendienteCalculadoSegundos)
    assert.equal(filaB.netoSegundos, 0)
    assert.ok(Number.isInteger(Number(filaB.pendienteCalculadoSegundos)), "pendiente entero (invariante)")
  })

  it("aliases de la misma persona: consolidación sin duplicar tramos", async () => {
    await seedPerson("per-ana", "Ana")
    const memberId = await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertRpcPersonLink("ana.k", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA_A, taskId: "t2", rpcUsername: "ana.k", submittedAt: `${DAY}T14:00:00.000Z`, durationSeconds: 3600 })

    const { json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    const filas = filasOf(json)
    assert.equal(filas.length, 1, "una sola fila canónica")
    assert.equal(filas[0].usuarioKey, "ana")
    assert.equal(filas[0].memberId, memberId)
    assert.equal(filas[0].registradoSegundos, 7200)
    assert.equal(filas[0].atribuidoSegundos, 7200)
    assert.equal(filas[0].estadoCalidad, "confirmado")
  })

  it("match por nombre canónico: el full name real vincula aunque el username sea un código", async () => {
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES ('martina.lapenta', 'martina.lapenta', 'Martina Lapenta', ?)",
      args: [new Date().toISOString()],
    })
    const memberId = await seedMember("user-a", "martina.lapenta")
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({
      eventId: 1,
      schemaId: SCHEMA_A,
      taskId: "t1",
      rpcUsername: "ext_malapent",
      rpcFullName: "Martina Lapenta",
      submittedAt: `${DAY}T13:00:00.000Z`,
      durationSeconds: 3600,
    })

    const { json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    const fila = filasOf(json)[0]
    assert.equal(fila.personId, "martina.lapenta", "identidad resuelta por canonical del full name")
    assert.equal(fila.memberId, memberId)
    assert.deepEqual(fila.motivosCalidad, [])
  })

  it("sin match RPC: identidad sin resolver explícita (no se inventa)", async () => {
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ghost", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })

    const { json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    const fila = filasOf(json)[0]
    assert.equal(fila.usuarioKey, "ghost")
    assert.equal(fila.personId, null)
    assert.equal(fila.memberId, null)
    assert.equal(fila.estadoCalidad, "inconsistente")
    assert.deepEqual(fila.motivosCalidad, ["identidad_sin_resolver"])
  })

  it("iniciativa archivada: sus filas siguen apareciendo en el histórico", async () => {
    await seedPerson("per-ana", "Ana")
    await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })
    await db.execute({ sql: "UPDATE initiatives SET archived_at = ? WHERE schema_id = ?", args: [`${DAY}T23:00:00.000Z`, SCHEMA_A] })

    const { json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    assert.equal(filasOf(json).length, 1, "la archivada no se oculta")
    assert.equal(filasOf(json)[0].iniciativaOrigenId, SCHEMA_A)
  })

  it("rango multi-día: filas diarias, nunca agregadas perdiendo la fecha", async () => {
    await seedPerson("per-ana", "Ana")
    await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `2026-08-11T13:00:00.000Z`, durationSeconds: 3600 })

    const { json } = await callDaily(`?desde=${DAY}&hasta=2026-08-11`)
    const filas = filasOf(json)
    assert.equal(filas.length, 2)
    assert.deepEqual(filas.map((fila) => fila.fecha), [DAY, "2026-08-11"])
    assert.equal((json.usuariosDia as Fila[]).length, 2)
  })

  it("cruce de medianoche: el tramo inválido no entra ni se proyecta (regla 104)", async () => {
    await seedPerson("per-ana", "Ana")
    await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    // submitted 01:00 ART del 08-11 con 2 h de span: arranca 23:00 ART del 08-10 → cruza la medianoche → span inválido.
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-11T04:00:00.000Z", durationSeconds: 7200 })
    // Válida del 08-10 09–10 ART.
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA_A, taskId: "t2", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })

    const { json } = await callDaily(`?desde=${DAY}&hasta=2026-08-11`)
    const filas = filasOf(json)
    assert.equal(filas.length, 1, "solo la válida; la del cruce no aparece en ningún día")
    assert.equal(filas[0].fecha, DAY)
    assert.equal(filas[0].registradoSegundos, 3600)
  })

  it("filtros usuario y célula: recortan filas sin distorsionar la atribución", async () => {
    await seedUser("user-b", "bob")
    await setUserCelula("user-a", "Celula 1")
    await setUserCelula("user-b", "Celula 2")
    await seedPerson("per-ana", "Ana")
    await seedPerson("per-bruno", "Bruno")
    const memberAna = await seedMember("user-a", "per-ana")
    await seedMember("user-b", "per-bruno")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertRpcPersonLink("bruno", "per-bruno", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA_A, taskId: "t2", rpcUsername: "bruno", submittedAt: `${DAY}T14:00:00.000Z`, durationSeconds: 3600 })

    const porUsuario = await callDaily(`?desde=${DAY}&hasta=${DAY}&usuario=${memberAna}`)
    assert.deepEqual(filasOf(porUsuario.json).map((fila) => fila.usuarioKey), ["ana"])

    const porCelula = await callDaily(`?desde=${DAY}&hasta=${DAY}&celula=Celula 2`)
    assert.deepEqual(filasOf(porCelula.json).map((fila) => fila.usuarioKey), ["bruno"])
  })

  it("planilla (writer real): filas desde el 106 con stats y bache", async () => {
    const memberId = await seedMember("user-a", null)
    const task = await insertTask("user-a", { title: "Planilla Excl" })
    await db.execute({
      sql: `INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
            VALUES (?, ?, ?, 'done', ?, ?, 3600, 1)`,
      args: [task.id, memberId, DAY, `${DAY} 09:00:00`, `${DAY} 10:00:00`],
    })
    await db.execute({
      sql: `INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
            VALUES (?, ?, ?, 'done', ?, ?, 3600, 2)`,
      args: [task.id, memberId, DAY, `${DAY} 10:00:00`, `${DAY} 11:00:00`],
    })
    await recomputeTaskSheetDates(task, [DAY])

    const { status, json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    assert.equal(status, 200, JSON.stringify(json))
    const fila = filaOf(json, `planilla:${task.id}`)
    assert.equal(fila.fuente, "planilla")
    assert.equal(fila.memberId, memberId)
    assert.equal(fila.registradoSegundos, 7200)
    assert.equal(fila.atribuidoSegundos, 7200)
    assert.ok(Number(fila.bacheSegundos) > 0, "bache canónico desde task_daily_stats")
    assert.ok(Number.isInteger(Number(fila.bacheSegundos)), "bache entero (invariante del contrato)")
    assert.ok(Number.isInteger(Number(fila.netoSegundos)), "neto entero (invariante del contrato)")
    const atribuido = Number(fila.atribuidoSegundos)
    assert.ok(Number(fila.pendienteAplicadoSegundos) <= atribuido)
    assert.equal(fila.netoSegundos, atribuido - Number(fila.pendienteAplicadoSegundos))
  })

  it("justificado de ventana: se aplica a SU fila y baja el pendiente (sin compensar entre iniciativas)", async () => {
    await seedPerson("per-ana", "Ana")
    await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })
    await db.execute({
      sql: "INSERT INTO gap_justifications (id, task_id, member_id, person_id, gap_date, window_from, window_to, minutes, motive, link, author_user_id, status, created_at, voided_at) VALUES ('j-1', ?, '', 'per-ana', ?, '10:00', '10:10', 10, 'test', NULL, 'user-a', 'active', ?, NULL)",
      args: [`supabase:${SCHEMA_A}`, DAY, new Date().toISOString()],
    })

    const { json } = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    const fila = filaOf(json, `plataforma:${SCHEMA_A}`)
    assert.equal(fila.justificadoSegundos, 600, "10 minutos activos")
    assert.equal(
      fila.pendienteCalculadoSegundos,
      Math.max(0, Number(fila.bacheSegundos) - 600),
      "el justificado de ventana baja SU pendiente",
    )
  })
})

describe("GET /api/analytics/daily — surface de la ruta", () => {
  it("sin token → 401 JSON", async () => {
    const { status, json } = await callDaily("", { token: null })
    assert.equal(status, 401)
    assert.equal(json.error, "No autorizado.")
  })

  it("iniciativa sin prefijo o vacía → 400 con motivo", async () => {
    const sinPrefijo = await callDaily(`?desde=${DAY}&hasta=${DAY}&iniciativa=excl-a`)
    assert.equal(sinPrefijo.status, 400)
    assert.match(String(sinPrefijo.json.error), /iniciativa/)
    const vacia = await callDaily(`?desde=${DAY}&hasta=${DAY}&iniciativa=plataforma:`)
    assert.equal(vacia.status, 400)
  })

  it("rango mayor a 92 días → 400", async () => {
    const { status, json } = await callDaily("?desde=2026-01-01&hasta=2026-06-01")
    assert.equal(status, 400)
    assert.match(String(json.error), /92/)
  })

  it("200 con no-store y snapshot determinístico (mismos datos ⇒ mismo id)", async () => {
    await seedPerson("per-ana", "Ana")
    await seedMember("user-a", "per-ana")
    await upsertRpcPersonLink("ana", "per-ana", null)
    await upsertInitiative({ schemaId: SCHEMA_A, name: "A" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA_A, taskId: "t1", rpcUsername: "ana", submittedAt: `${DAY}T13:00:00.000Z`, durationSeconds: 3600 })

    const first = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    assert.equal(first.status, 200)
    assert.equal(first.headers.get("cache-control"), "no-store")
    const second = await callDaily(`?desde=${DAY}&hasta=${DAY}`)
    assert.equal(first.json.snapshotId, second.json.snapshotId)
    assert.deepEqual(first.json.filas, second.json.filas)
  })
})
