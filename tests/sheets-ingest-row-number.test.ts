/**
 * `fila` explícita por fila en el push (aditivo) — el fix de la
 * fragmentación de páginas del incidente 2026-10-01.
 *
 * `sort_order` es el número de fila del espejo (UNIQUE de la 041). Como el
 * server lo derivaba del OFFSET de página (`desdeFila + index`), el Apps
 * Script tenía que mandar páginas CONTIGUAS: con las filas trabajadas
 * dispersas entre 10k, 3.239 filas salían en ~1.098 páginas (muchas de 1
 * fila) y cada página era 1 job con su propio lock. Con `fila` por fila, el
 * origen puede agrupar filas no contiguas y el slot es el correcto aunque las
 * dos páginas compartan `desdeFila`.
 *
 * Casos que fija:
 * 1. Dos filas de páginas DISTINTAS con el mismo `desdeFila` y `fila` distinta
 *    → NO colisionan; el `sort_order` final es el `fila` de cada una.
 * 2. Sin `fila`, el comportamiento legacy (`desdeFila + index`) queda intacto.
 * 3. `fila` no entero o < 1 → 400.
 * 4. Con `fila`, `filas.length` puede NO calzar con `desdeFila–hastaFila`
 *    (páginas no contiguas); sin `fila`, el mismatch sigue siendo 400.
 *
 * Sólo DBs temporales (tests/helpers/db) — cero writes a prod.
 */
import assert from "node:assert/strict"
import { before, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { ingestSheetPush } from "@/lib/services/sheets-ingest"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client
const SECRET = "test-fila-secret"

/**
 * Una sola DB para todo el archivo (tests/helpers/db crea un archivo libsql
 * NUEVO por llamada). Cada test aísla por `task_id`, que es la unidad real del
 * push; mismo criterio que `task-recompute-queue.test.ts` sobre el crash
 * 0xC0000005 del binding nativo de libsql en Windows cuando un proceso abre y
 * cierra muchos clientes.
 */
before(async () => {
  process.env.SHEETS_INGEST_SECRET = SECRET
  await resetDb()
  db = await testDb()
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES ('user-a', 'sup-a', 'hash', 'supervisor', NULL, ?)",
    args: [new Date().toISOString()],
  })
  await insertMember("user-a", {
    name: "Juan Perez",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
})

async function callPush(body: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = new Request("http://localhost/api/ingest/sheets", {
    method: "POST",
    headers: { "content-type": "application/json", "x-ingest-secret": SECRET },
    body: JSON.stringify(body),
  })
  const response = await POST(request)
  return { status: response.status, json: (await response.json()) as Record<string, unknown> }
}

const date = todayISO()

/** Tarea nueva con título único: el aislamiento entre tests es por `task_id`. */
async function seedTask(title: string): Promise<string> {
  return (await insertTask("user-a", { title })).id
}

describe("push con `fila` explícita — el slot es la fila del espejo", () => {
  it("dos páginas con el mismo desdeFila y filas distintas NO colisionan", async () => {
    const taskId = await seedTask("T1")

    // Dos requests distintos que arrancan en la misma fila del espejo: sin
    // `fila` las dos filas caerían en el MISMO slot y la segunda se perdería.
    const pageA = await callPush({
      planilla: taskId,
      desdeFila: 445,
      hastaFila: 445,
      filas: [{ mail: "Juan Perez", inicio: `${date} 10:12:33`, fin: `${date} 10:14:20`, fila: 445 }],
    })
    const pageB = await callPush({
      planilla: taskId,
      desdeFila: 445,
      hastaFila: 445,
      filas: [{ mail: "Juan Perez", inicio: `${date} 11:30:00`, fin: `${date} 11:32:00`, fila: 812 }],
    })

    assert.equal(pageA.status, 200)
    assert.equal(pageA.json.insertadas, 1)
    assert.equal(pageB.status, 200)
    assert.equal(pageB.json.insertadas, 1, "la segunda página NO se pierde por slot")

    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.equal(rows.length, 2)
    // El `sort_order` final es el `fila` de cada una.
    assert.deepEqual(rows.map((r) => r.sortOrder), [445, 812])
    assert.equal(rows[0].timestampStart, `${date} 10:12:33`)
    assert.equal(rows[1].timestampStart, `${date} 11:30:00`)
  })

  it("página NO contigua (filas.length ≠ rango) se acepta con `fila`", async () => {
    const taskId = await seedTask("T2")
    // desdeFila 10 / hastaFila 20 pero sólo 2 filas, con `fila` explícita: es
    // exactamente el caso que el origen quiere mandar para colapsar páginas.
    const { status, json } = await callPush({
      planilla: taskId,
      desdeFila: 10,
      hastaFila: 20,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, fila: 10 },
        { mail: "Juan Perez", inicio: `${date} 10:00:00`, fin: `${date} 10:05:00`, fila: 20 },
      ],
    })
    assert.equal(status, 200)
    assert.equal(json.insertadas, 2)
    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(rows.map((r) => r.sortOrder), [10, 20])
  })

  it("sin `fila` el comportamiento legacy (desdeFila + index) queda IGUAL", async () => {
    const taskId = await seedTask("T3")
    const { status, json } = await callPush({
      planilla: taskId,
      desdeFila: 2,
      hastaFila: 3,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00` },
      ],
    })
    assert.equal(status, 200)
    assert.equal(json.insertadas, 2)
    const rows = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(rows.map((r) => r.sortOrder), [2, 3], "offset de página, como siempre")
  })

  it("mixto: filas con `fila` y sin `fila` en el mismo lote", async () => {
    const taskId = await seedTask("T4")
    const { status } = await callPush({
      planilla: taskId,
      desdeFila: 100,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, fila: 500 },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00` },
      ],
    })
    assert.equal(status, 200)
    const sortOrders = (await listAllSheetRows(taskId)).map((r) => r.sortOrder).sort((a, b) => a - b)
    // La primera usa su `fila` (500); la segunda cae al offset legacy
    // (desdeFila + index = 101).
    assert.deepEqual(sortOrders, [101, 500])
  })
})

describe("push con `fila` — validación", () => {
  it("`fila` inválida (no entero, < 1, o no número) → 400", async () => {
    const taskId = await seedTask("T5")
    const bad: unknown[] = [0, -1, 1.5, "12", true, null]
    for (const fila of bad) {
      const { status } = await callPush({
        planilla: taskId,
        filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, fila }],
      })
      assert.equal(status, 400, `fila=${JSON.stringify(fila)} debe ser 400`)
    }
  })

  it("sin `fila`, el mismatch de longitud con el rango sigue siendo 400 (contrato legacy)", async () => {
    const taskId = await seedTask("T6")
    const { status, json } = await callPush({
      planilla: taskId,
      desdeFila: 2,
      hastaFila: 3,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })
    assert.equal(status, 400)
    assert.equal(json.ok, false)
  })

  it("una sola fila inválida en un lote con `fila` → 400 entero (nada se inserta)", async () => {
    const taskId = await seedTask("T7")
    const { status } = await callPush({
      planilla: taskId,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, fila: 5 },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00`, fila: 0 },
      ],
    })
    assert.equal(status, 400)
    assert.equal((await listAllSheetRows(taskId)).length, 0, "validación antes de escribir")
  })
})

describe("`fila` + colisión de slot real — la reasignación cubre el espejo disperso", () => {
  it("misma fila del espejo con timestamps distintos: la segunda entra reasignada", async () => {
    const taskId = await seedTask("T8")
    // La forma exacta de la pérdida silenciosa del 2026-10-01: mismo slot
    // físico (member,date,result,sort_order) con OTRO contenido.
    await callPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 10:02:35`, fin: `${date} 10:03:34`, fila: 445 }],
    })
    const second = await callPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 10:12:33`, fin: `${date} 10:14:20`, fila: 445 }],
    })

    assert.equal(second.json.insertadas, 1, "no se pierde")
    assert.equal((await listAllSheetRows(taskId)).length, 2)
  })

  it("la colisión se propaga al resultado del push (colisiones/slotsReasignados)", async () => {
    const taskId = await seedTask("T9")
    // El link lo crea el propio push (auto-match por persona), así que se
    // dispara un push trivial primero para obtener el memberId real.
    await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 08:00:00`, fin: `${date} 08:05:00`, fila: 1 }],
    })
    const { listTaskSheetMembers } = await import("@/lib/db/repos/task-sheets")
    const members = await listTaskSheetMembers(taskId)
    const memberId = members[0]?.memberId
    assert.ok(memberId, "el push auto-matcheó el miembro")

    // Ocupante del slot 445 con OTRO contenido (mismo member/date/result).
    await insertSheetRows(taskId, [
      {
        memberId,
        date,
        result: "done",
        timestampStart: `${date} 10:02:35`,
        timestampEnd: `${date} 10:03:34`,
        elapsedSeconds: 59,
        sortOrder: 445,
      },
    ])

    const result = await ingestSheetPush({
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 10:12:33`, fin: `${date} 10:14:20`, fila: 445 }],
    })

    assert.equal(result.insertadas, 1, "la fila colisionante entra")
    assert.ok(result.colisiones >= 1, "la colisión se reporta en el resultado del push")
    assert.equal(result.slotsReasignados, 1)
  })

  it("re-lectura idéntica: 0 insertadas y 0 colisiones (caso normal de re-lectura)", async () => {
    const taskId = await seedTask("T10")
    const body = {
      planilla: taskId,
      filas: [{ mail: "Juan Perez", inicio: `${date} 10:12:33`, fin: `${date} 10:14:20`, fila: 445 }],
    }
    await ingestSheetPush(body)
    const second = await ingestSheetPush(body)
    assert.equal(second.insertadas, 0)
    assert.equal(second.colisiones, 0, "no es colisión: es la misma fila re-leída")
    assert.equal(second.slotsReasignados, 0)
  })
})
