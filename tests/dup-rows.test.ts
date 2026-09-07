/**
 * Duplicados del ORIGEN — spec 2026-09-07.
 *
 * La planilla M6 exporta CADA fila física DOS veces (mismo
 * GLOBAL_USER_PRODUCT_ID, misma ventana; difieren solo en posición). El sync
 * debe importar UNA copia ("solo se trabaja con un solo id") y los cálculos
 * de baches deben dedupear por ventana aunque las copias ya estén en BD.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { computeIntraTaskGaps, dedupeGapSignals, syncTaskSheet } from "@/lib/services/task-sheets"
import type { SheetGapSignal } from "@/lib/services/task-sheets"
import type { TaskSheetRow } from "@/lib/domain"
import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

function row(
  memberId: string,
  date: string,
  start: string,
  end: string,
  sortOrder: number,
  productId: string | null = null,
): TaskSheetRow {
  return {
    id: sortOrder,
    taskId: "task-x",
    memberId,
    date,
    result: "done",
    timestampStart: start,
    timestampEnd: end,
    elapsedSeconds: 60,
    sortOrder,
    productId,
  }
}

describe("dedupe por ventana — una copia duplicada jamás cuenta dos veces", () => {
  const date = todayISO()

  it("computeIntraTaskGaps: dos filas idénticas (misma ventana) → UNA señal", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, `${date} 10:00:00`, `${date} 10:45:00`, 1),
      row("m1", date, `${date} 10:00:00`, `${date} 10:45:00`, 2),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 45 * 60)
  })

  it("dedupeGapSignals: señales con misma (member, date, from, to) → una (aunque el kind difiera)", () => {
    const signal: SheetGapSignal = {
      memberId: "m1",
      date,
      from: `${date} 10:00:00`,
      to: `${date} 10:45:00`,
      seconds: 45 * 60,
      kind: "intra",
    }
    const out = dedupeGapSignals([signal, { ...signal }, { ...signal, kind: "inter" }])
    assert.equal(out.length, 1)
    const different = dedupeGapSignals([signal, { ...signal, from: `${date} 11:00:00`, to: `${date} 11:45:00` }])
    assert.equal(different.length, 2)
  })
})

describe("insertSheetRows — guarda product_id y dedupea por contenido igual que siempre", () => {
  it("persiste el product_id en la fila", async () => {
    const task = await insertTask("user-m6", { title: "T1" })
    await insertSheetRows(task.id, [
      { memberId: "m1", date: todayISO(), result: "done", timestampStart: null, timestampEnd: null, elapsedSeconds: null, sortOrder: 1, productId: "U5099854836" },
    ])
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].productId, "U5099854836")
  })

  it("misma fila física en otra posición (mismo contenido) → no re-inserta", async () => {
    const task = await insertTask("user-m6", { title: "T1" })
    await insertSheetRows(task.id, [
      { memberId: "m1", date: todayISO(), result: "done", timestampStart: `${todayISO()} 10:00:00`, timestampEnd: `${todayISO()} 10:45:00`, elapsedSeconds: 2700, sortOrder: 1 },
    ])
    await insertSheetRows(task.id, [
      { memberId: "m1", date: todayISO(), result: "done", timestampStart: `${todayISO()} 10:00:00`, timestampEnd: `${todayISO()} 10:45:00`, elapsedSeconds: 2700, sortOrder: 2 },
    ])
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 1)
  })
})

describe("syncTaskSheet — dedupe por GLOBAL_USER_PRODUCT_ID a nivel de registro", () => {
  const date = todayISO()

  function stubSheetCsv(csv: string): void {
    globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
  }

  const SHEET_URL = "https://docs.google.com/spreadsheets/d/dup-test-1/edit?gid=0"

  it("dos registros con el MISMO producto → se importa UNO solo", async () => {
    await seedUser("user-m6", "m6", "M6")
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "M6", sheetUrl: SHEET_URL })
    const csv = [
      "USER,TASK_STATUS,FECHA,FINAL_RESULT,GLOBAL_USER_PRODUCT_ID,TIMESTAMP_START,TIMESTAMP_END",
      `Juan Perez,done,${date},Hard_match,U5099854836,${date} 09:11:32,${date} 10:23:49`,
      `Juan Perez,done,${date},Hard_match,U5099854836,${date} 09:11:32,${date} 10:23:49`,
    ].join("\n")
    stubSheetCsv(csv)

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.countedRows, 1)
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].productId, "U5099854836")
  })

  it("Price Validation: UNA fila con N resultados del MISMO producto → N filas (no se rompe)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "PV", sheetUrl: SHEET_URL })
    // Legacy multi-site: 3 columnas RESULTADO_* — UNA fila, mismo producto.
    const csv = [
      "USER,TASK_STATUS,FECHA,RESULTADO_AMAZON,RESULTADO_TEMU,RESULTADO_FALABELLA,GLOBAL_USER_PRODUCT_ID,TIMESTAMP_START,TIMESTAMP_END",
      `Juan Perez,done,${date},Found,Not_found,Found,U5099854836,${date} 10:00:00,${date} 10:02:00`,
    ].join("\n")
    stubSheetCsv(csv)

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.countedRows, 3)
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 3)
  })
})