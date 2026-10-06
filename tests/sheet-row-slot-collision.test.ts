/**
 * Colisiones de slot en `insertSheetRows` — la pérdida silenciosa medida el
 * 2026-10-01 (5 de 10.288 filas de M6, 0,05%, trabajo hecho que la UI nunca
 * vio).
 *
 * `sort_order` es el número de fila del espejo y el UNIQUE efectivo es
 * (task_id, member_id, date, sort_order) — SIN `result`: sobreviven dos
 * índices UNIQUE (el del 030 y el del 041) y el del 030 es el más estricto.
 * Cuando el slot ya estaba ocupado por OTRO contenido, el `INSERT OR IGNORE`
 * descartaba la fila sin error: `inserted` daba 0, la API respondía
 * `{ok:true, insertadas:0}` y el Apps Script marcaba la página como enviada
 * PARA SIEMPRE. Caso real medido: `sabrina.casero` 01/10 slot 445 envió
 * `10:12:33→10:14:20` con ocupante `10:02:35→10:03:34` — misma persona, mismo
 * día, misma posición, otra ventana.
 *
 * Casos que fija:
 * 1. Slot ocupado con contenido distinto → la fila SE INSERTA con un slot
 *    reasignado, el contenido preexistente queda intacto, y el resultado
 *    reporta `colisiones >= 1` + `slotsReasignados`. Choca también con OTRO
 *    resultado en el mismo slot (el UNIQUE no lleva `result`).
 * 2. Dos filas del MISMO lote que colisionan entre sí → ambas insertadas con
 *    slots distintos (si no se reservaran entre sí, la segunda caería en el
 *    mismo INSERT y la perdería el `OR IGNORE` igual de silencioso).
 * 3. Re-lectura idéntica → se omite en silencio, NO cuenta como colisión.
 * 4. Ocupante legacy sin hora utilizable → NO es colisión: es la misma fila
 *    con la hora recuperada, y la actualiza el backfill (contarla dos veces
 *    sería peor que la pérdida que se está arreglando).
 *
 * Sólo DBs temporales (tests/helpers/db) — cero writes a prod.
 */
import assert from "node:assert/strict"
import { before, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

/**
 * UNA sola DB para todo el archivo (tests/helpers/db crea un archivo libsql
 * NUEVO por llamada). Cada test aísla por `task_id` — la unidad real sobre la
 * que operan las filas — y `insertTask` no exige un user. Mismo criterio que
 * `task-recompute-queue.test.ts` sobre el crash 0xC0000005 del binding nativo
 * de libsql en Windows cuando un proceso abre y cierra muchos clientes.
 */
before(async () => {
  await resetDb()
  db = await testDb()
  // El backfill se ejerce sobre filas con timestamp NULL/crudo, que el repo
  // arma solo: no hace falta sembrar usuarios para insertar filas.
  assert.ok(db)
})

type RowInput = Parameters<typeof insertSheetRows>[1][number]

/** Fila con hora normalizada. `start`/`end` en "HH:MM" (el repo guarda "YYYY-MM-DD HH:MM:SS"). */
function row(memberId: string, date: string, result: string, start: string, end: string, sortOrder: number): RowInput {
  const from = Number(start.slice(0, 2)) * 3600 + Number(start.slice(3, 5)) * 60
  const to = Number(end.slice(0, 2)) * 3600 + Number(end.slice(3, 5)) * 60
  return {
    memberId,
    date,
    result,
    timestampStart: `${date} ${start}:00`,
    timestampEnd: `${date} ${end}:00`,
    elapsedSeconds: to - from,
    sortOrder,
  }
}

/** Slot real de cada fila, para verificar el reasignado sin leer el código. */
async function slots(taskId: string): Promise<string[]> {
  const rows = await listAllSheetRows(taskId)
  return rows.map((r) => `${r.result}@${r.sortOrder} ${r.timestampStart ?? ""}`)
}

describe("insertSheetRows — slot ocupado con contenido distinto", () => {
  const date = todayISO()

  it("la fila NO se pierde: se inserta con slot reasignado y el ocupante queda intacto", async () => {
    const task = await insertTask("user-a", { title: "Colision 1" })

    const first = await insertSheetRows(task.id, [
      row("m1", date, "done", "10:02", "10:03", 445),
    ])
    assert.equal(first.inserted, 1)
    assert.equal(first.colisiones, 0)

    // Mismo (member, date, result, sort_order) que el ocupante, otra ventana:
    // la forma exacta de la pérdida silenciosa del 2026-10-01.
    const second = await insertSheetRows(task.id, [
      row("m1", date, "done", "10:12", "10:14", 445),
    ])
    assert.equal(second.inserted, 1, "la fila colisionante se inserta, no se descarta")
    assert.ok(second.colisiones >= 1, "reporta la colisión")
    assert.equal(second.slotsReasignados, 1, "y que encontró slot libre")

    const after = await slots(task.id)
    assert.equal(after.length, 2, "las dos filas conviven (append-only)")
    // El ocupante preexistente NO se toca: mismo slot, mismos timestamps.
    assert.ok(after.includes(`done@445 ${date} 10:02:00`))
    // La nueva entra en un slot libre del grupo, distinto del ocupado.
    assert.ok(after.some((s) => s.endsWith(`${date} 10:12:00`) && !s.startsWith("done@445 ")))
  })

  it("el resultado preexistente sigue intacto tras resolver la colisión", async () => {
    const task = await insertTask("user-a", { title: "Colision intacto 2" })
    await insertSheetRows(task.id, [row("m1", date, "done", "10:02", "10:03", 445)])
    await insertSheetRows(task.id, [row("m1", date, "done", "10:12", "10:14", 445)])

    const rows = (await listAllSheetRows(task.id)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.equal(rows[0].timestampStart, `${date} 10:02:00`)
    assert.equal(rows[0].timestampEnd, `${date} 10:03:00`)
    assert.equal(rows[0].elapsedSeconds, 60)
    assert.equal(rows[1].timestampStart, `${date} 10:12:00`)
    assert.equal(rows[1].elapsedSeconds, 120)
  })

  it("slot ocupado con OTRO resultado también colisiona (el UNIQUE no lleva result)", async () => {
    const task = await insertTask("user-a", { title: "Colision otro resultado 3" })
    await insertSheetRows(task.id, [row("m1", date, "hard_match", "10:00", "10:05", 12)])

    // Mismo (member, date, sort_order), resultado distinto: el índice del 030
    // (task, member, date, sort_order) lo rechaza igual. Antes esto se perdía
    // en silencio; ahora la fila entra con slot reasignado.
    const second = await insertSheetRows(task.id, [
      row("m1", date, "soft_match", "11:00", "11:05", 12),
    ])
    assert.equal(second.inserted, 1)
    assert.equal(second.colisiones, 1)
    assert.equal(second.slotsReasignados, 1)
    assert.deepEqual((await listAllSheetRows(task.id)).map((r) => r.sortOrder).sort((a, b) => a - b), [12, 13])
  })

  it("varias colisiones del mismo lote reasignan slots distintos y consecutivos", async () => {
    const task = await insertTask("user-a", { title: "Colision multiple 4" })
    await insertSheetRows(task.id, [row("m1", date, "done", "10:00", "10:01", 7)])

    const batch = await insertSheetRows(task.id, [
      row("m1", date, "done", "11:00", "11:01", 7),
      row("m1", date, "done", "12:00", "12:01", 7),
      row("m1", date, "done", "13:00", "13:01", 7),
    ])
    assert.equal(batch.inserted, 3)
    assert.equal(batch.colisiones, 3)
    assert.equal(batch.slotsReasignados, 3)

    const sortOrders = (await listAllSheetRows(task.id))
      .map((r) => r.sortOrder)
      .sort((a, b) => a - b)
    assert.deepEqual(sortOrders, [7, 8, 9, 10])
  })
})

describe("insertSheetRows — colisión ENTRE filas del mismo lote", () => {
  const date = todayISO()

  it("dos filas del lote con el mismo sort_order → ambas insertadas, slots distintos", async () => {
    const task = await insertTask("user-a", { title: "Intra-lote 5" })
    const result = await insertSheetRows(task.id, [
      row("m1", date, "done", "09:00", "09:05", 5),
      row("m1", date, "done", "10:00", "10:05", 5),
    ])

    assert.equal(result.inserted, 2, "la segunda no se pierde en el mismo INSERT")
    assert.equal(result.colisiones, 1)
    assert.equal(result.slotsReasignados, 1)

    const sortOrders = (await listAllSheetRows(task.id))
      .map((r) => r.sortOrder)
      .sort((a, b) => a - b)
    assert.deepEqual(sortOrders, [5, 6])
  })

  it("colisión intra-lote en el slot ya ocupado por la BD + intra-lote", async () => {
    const task = await insertTask("user-a", { title: "Intra-lote mixto 6" })
    await insertSheetRows(task.id, [row("m1", date, "done", "10:00", "10:01", 3)])

    const result = await insertSheetRows(task.id, [
      row("m1", date, "done", "11:00", "11:01", 3), // colisiona con la BD
      row("m1", date, "done", "12:00", "12:01", 3), // colisiona con la anterior
    ])
    assert.equal(result.inserted, 2)
    assert.equal(result.colisiones, 2)

    const sortOrders = (await listAllSheetRows(task.id))
      .map((r) => r.sortOrder)
      .sort((a, b) => a - b)
    assert.deepEqual(sortOrders, [3, 4, 5])
  })
})

describe("insertSheetRows — lo que NO es colisión", () => {
  const date = todayISO()

  it("re-lectura idéntica en otra posición → se omite en silencio, no colisiona", async () => {
    const task = await insertTask("user-a", { title: "Relectura 7" })
    await insertSheetRows(task.id, [row("m1", date, "done", "09:00", "09:05", 1)])

    // Misma fila física re-leída en otra posición del espejo (mismo contenido):
    // el dedupe por CONTENIDO la omite antes de la resolución de slots, así que
    // no debe reportarse como colisión.
    const again = await insertSheetRows(task.id, [row("m1", date, "done", "09:00", "09:05", 2)])
    assert.equal(again.inserted, 0)
    assert.equal(again.colisiones, 0)
    assert.equal(again.slotsReasignados, 0)
    assert.equal((await listAllSheetRows(task.id)).length, 1)
  })

  it("byte-idéntico en la MISMA posición → tampoco es colisión", async () => {
    const task = await insertTask("user-a", { title: "Relectura mismo slot 8" })
    await insertSheetRows(task.id, [row("m1", date, "done", "09:00", "09:05", 1)])
    const again = await insertSheetRows(task.id, [row("m1", date, "done", "09:00", "09:05", 1)])
    assert.equal(again.inserted, 0)
    assert.equal(again.colisiones, 0)
  })

  it("ocupante legacy SIN hora utilizable → es backfill de la misma fila, no colisión", async () => {
    const task = await insertTask("user-a", { title: "Backfill no colision 9" })
    // Primer sync: la fila llegó sin hora útil (NULL).
    await insertSheetRows(task.id, [
      { memberId: "m1", date, result: "done", timestampStart: null, timestampEnd: null, elapsedSeconds: null, sortOrder: 4 },
    ])

    // Segundo sync: la MISMA fila física con la hora ya parseada. Reasignarle
    // un slot nuevo dejaría las dos filas y contaría el trabajo dos veces: la
    // fila se omite del INSERT y la actualiza el backfill.
    const second = await insertSheetRows(task.id, [row("m1", date, "done", "09:00", "09:05", 4)])
    assert.equal(second.inserted, 0)
    assert.equal(second.colisiones, 0)
    assert.equal(second.slotsReasignados, 0)
    assert.equal(second.updated, 1, "la actualizó el backfill de timestamps")

    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 1, "UNA sola fila: la hora recuperada, no una duplicada")
    assert.equal(rows[0].sortOrder, 4)
    assert.equal(rows[0].timestampStart, `${date} 09:00:00`)
  })

  it("un occupant legacy con formato crudo (AM/PM) tampoco genera colisión", async () => {
    const task = await insertTask("user-a", { title: "Backfill AM/PM 10" })
    await insertSheetRows(task.id, [
      {
        memberId: "m1",
        date,
        result: "done",
        timestampStart: "12:08:34 p.m.",
        timestampEnd: "12:20:00 p.m.",
        elapsedSeconds: null,
        sortOrder: 9,
      },
    ])

    const second = await insertSheetRows(task.id, [row("m1", date, "done", "12:08", "12:20", 9)])
    assert.equal(second.colisiones, 0)
    assert.equal(second.inserted, 0)
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].timestampStart, `${date} 12:08:00`)
  })
})

describe("insertSheetRows — resultado con contadores de colisión", () => {
  const date = todayISO()

  it("el caso limpio reporta los contadores en cero (forma del retorno)", async () => {
    const task = await insertTask("user-a", { title: "Contadores 11" })
    const result = await insertSheetRows(task.id, [row("m1", date, "done", "09:00", "09:05", 1)])
    assert.deepEqual(result, { inserted: 1, updated: 0, colisiones: 0, slotsReasignados: 0 })
  })

  it("lote vacío devuelve los cuatro contadores en cero", async () => {
    const task = await insertTask("user-a", { title: "Vacio 12" })
    assert.deepEqual(await insertSheetRows(task.id, []), {
      inserted: 0,
      updated: 0,
      colisiones: 0,
      slotsReasignados: 0,
    })
  })
})
