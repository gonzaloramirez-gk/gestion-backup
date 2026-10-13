/**
 * IgnaWeb push — contract proof (TEMP DBs only, tests/helpers/db).
 *
 * IgnaWeb empuja SIN hoja espejo y SIN columna de resultado/producto. Lo que
 * este test pinea (lo que apps-script/ignaweb-push.gs depende):
 *
 * - Hasta 10 tareas del MISMO usuario en el MISMO día entran TODAS: el gate de
 *   duplicados del origen del server sólo aplica si la fila trae `product_id`
 *   (lib/services/sheets-ingest.ts). Sin producto NO colapsa — es la diferencia
 *   clave con M6/1688 y lo que hace viable a IgnaWeb.
 * - Sin `extras` de resultado la fila cae en `result = "done"` (server default)
 *   y la fecha la deriva el server de `inicio`.
 * - `planilla` resuelve por TÍTULO exacto "IgnaWeb" (no hace falta el id).
 * - `fila` por fila: el slot del server (`sort_order`) es el nº de fila real de
 *   `Input`, así que páginas no contiguas son válidas.
 * - Reenvío byte-idéntico → 0 inserts (idempotente).
 *
 * Zero writes to data/tracker.db: cada caso corre en un temp file.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { listAllSheetRows, upsertTaskSheetMember } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const SECRET = "test-ignaweb-push-secret"
const DAY = "2026-10-08"
const USER = "igna.user"

beforeEach(async () => {
  await resetDb()
  await testDb()
  process.env.SHEETS_INGEST_SECRET = SECRET
})

async function callPush(
  body: unknown,
  secret: string | null = SECRET,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (secret !== null) headers["x-ingest-secret"] = secret
  const request = new Request("http://localhost/api/ingest/sheets", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const response = await POST(request)
  const json = (await response.json()) as Record<string, unknown>
  return { status: response.status, json }
}

async function seedIgnawebTask(title = "IgnaWeb"): Promise<{ taskId: string; memberId: string }> {
  const member = await insertMember("user-a", {
    name: "Igna User",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  const task = await insertTask("user-a", { title })
  await upsertTaskSheetMember(task.id, member.id, USER)
  return { taskId: task.id, memberId: member.id }
}

/**
 * `count` tareas del MISMO usuario, MISMO día, con spans distintos (10:00,
 * 10:05, …) y `fila` = fila real de `Input` (2, 3, …). SIN `extras`: es
 * exactamente el body que arma `ignawebBuildPushRows_`.
 */
function ignawebBody(planilla: string, count: number) {
  const filas = Array.from({ length: count }, (_, i) => {
    const startMin = 10 * 60 + i * 5
    const endMin = startMin + 2
    const hm = (m: number) =>
      `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}:00`
    return { mail: USER, inicio: `${DAY} ${hm(startMin)}`, fin: `${DAY} ${hm(endMin)}`, fila: i + 2 }
  })
  return { planilla, desdeFila: 2, hastaFila: count + 1, filas }
}

describe("ignaweb push — sin producto NO colapsa: las 10 tareas del usuario entran (temp DB)", () => {
  it("10 filas mismo usuario/día → 10 done, slots 2..11, resend → 0", async () => {
    const { taskId } = await seedIgnawebTask()

    const first = await callPush(ignawebBody("IgnaWeb", 10))
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.insertadas, 10, "las 10 tareas del mismo usuario/día deben entrar")
    assert.deepEqual(first.json.fechasRecalculadas, [DAY])

    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.equal(rows.length, 10)
    assert.deepEqual(rows.map((r) => r.sortOrder), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11])
    assert.ok(rows.every((r) => r.result === "done"), "sin extras de resultado → done")
    assert.ok(rows.every((r) => r.elapsedSeconds === 120), "elapsed del par inicio→fin (2 min)")
    assert.ok(rows.every((r) => r.date === DAY), "la fecha sale del inicio")

    // Reenvío byte-idéntico: mismo `fila` + mismo contenido → 0 inserts.
    const resend = await callPush(ignawebBody("IgnaWeb", 10))
    assert.equal(resend.json.insertadas, 0)
  })

  it("una 11ra. tarea del mismo usuario/día también entra (sin tope server-side)", async () => {
    const { taskId } = await seedIgnawebTask()
    const { json } = await callPush(ignawebBody("IgnaWeb", 11))
    assert.equal(json.insertadas, 11)
    assert.equal((await listAllSheetRows(taskId)).length, 11)
  })

  it("una tarea nueva del mismo usuario/día se agrega sin reinsertar las viejas", async () => {
    const { taskId } = await seedIgnawebTask()
    const first = await callPush(ignawebBody("IgnaWeb", 10))
    assert.equal(first.json.insertadas, 10)

    // 11ª tarea con un span nuevo (10:55→10:57) en la fila 12.
    const extra = {
      planilla: "IgnaWeb",
      desdeFila: 12,
      hastaFila: 12,
      filas: [{ mail: USER, inicio: `${DAY} 10:55:00`, fin: `${DAY} 10:57:00`, fila: 12 }],
    }
    const next = await callPush(extra)
    assert.equal(next.json.insertadas, 1, "sólo entra la nueva")
    assert.equal((await listAllSheetRows(taskId)).length, 11, "10 previas + 1 nueva, sin duplicar")
  })
})

describe("ignaweb push — `fila` real del Input como sort_order (temp DB)", () => {
  it("página NO contigua: sort_order = fila real de cada fila", async () => {
    const { taskId } = await seedIgnawebTask("IgnaWeb filas")
    const body = {
      planilla: taskId,
      desdeFila: 2,
      hastaFila: 12,
      filas: [
        { mail: USER, inicio: `${DAY} 10:00:00`, fin: `${DAY} 10:02:00`, fila: 2 },
        { mail: USER, inicio: `${DAY} 10:50:00`, fin: `${DAY} 10:52:00`, fila: 12 },
      ],
    }
    const { status, json } = await callPush(body)
    assert.equal(status, 200, "la página dispersa se acepta con `fila`")
    assert.equal(json.insertadas, 2)

    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(rows.map((r) => r.sortOrder), [2, 12], "sort_order = fila real del Input")
  })
})
