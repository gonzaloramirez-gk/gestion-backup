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
import { computeIntraTaskGaps, dedupeGapSignals, isPerSiteCounting, syncTaskSheet } from "@/lib/services/task-sheets"
import type { SheetGapSignal } from "@/lib/services/task-sheets"
import type { TaskSheetRow } from "@/lib/domain"
import { listStatsAllTime } from "@/lib/db/repos/task-sheets"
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
    assert.equal(signals[0].seconds, 45 * 60 - 180, "remanente net − M")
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

describe("syncTaskSheet — coverageEnd cubre TODA la jornada", () => {
  const date = todayISO()

  function stubSheetCsv(csv: string): void {
    globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
  }

  const SHEET_URL = "https://docs.google.com/spreadsheets/d/coverage-test-1/edit?gid=0"

  it("trabajo continuo (gaps < 10 min, sin baches) → el span de la timeline llega al último fin", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
    // 09:00–09:20 con gaps de 2 min (bajo el piso de 10): NINGÚN bache contado.
    const rows = [
      "USER,TASK_STATUS,FECHA,FINAL_RESULT,TIMESTAMP_START,TIMESTAMP_END",
      `Juan Perez,done,${date},No_match,${date} 09:00:00,${date} 09:02:00`,
      `Juan Perez,done,${date},No_match,${date} 09:04:00,${date} 09:06:00`,
      `Juan Perez,done,${date},No_match,${date} 09:08:00,${date} 09:12:00`,
      `Juan Perez,done,${date},No_match,${date} 09:14:00,${date} 09:20:00`,
    ].join("\n")
    stubSheetCsv(rows)

    await syncTaskSheet(task.id)

    const stats = await listStatsAllTime(task.id, [member.id])
    const done = stats.find((s) => s.result === "done" && s.date === date)
    assert.ok(done, "debe existir el stat done")
    assert.equal(done.coverageStart, `${date} 09:00:00`)
    // El bug: coverageEnd quedaba en el fin de la PRIMERA fila (09:02) porque
    // no había gaps contados. Ahora debe ser el fin de la última fila.
    assert.equal(done.coverageEnd, `${date} 09:20:00`)
    assert.equal(done.gapCount ?? 0, 0)
  })
})

describe("syncTaskSheet — conteo por site SOLO en M6 (isPerSiteCounting)", () => {
  const date = todayISO()

  function stubSheetCsv(csv: string): void {
    globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
  }

  function siteCsv(first: [string, string], second: [string, string]): string {
    return [
      "USER,TASK_STATUS,FECHA,FINAL_RESULT,GLOBAL_USER_PRODUCT_ID,SIT_SITE_ID,TIMESTAMP_START,TIMESTAMP_END",
      `Juan Perez,done,${date},${first[0]},U5068792079,${first[1]},${date} 09:36:23,${date} 09:37:22`,
      `Juan Perez,done,${date},${second[0]},U5068792079,${second[1]},${date} 09:36:23,${date} 09:37:22`,
    ].join("\n")
  }

  it("isPerSiteCounting: solo el título M6 (case/trim-insensitive)", () => {
    assert.equal(isPerSiteCounting({ title: "M6" }), true)
    assert.equal(isPerSiteCounting({ title: " m6 " }), true)
    for (const title of ["1688", "PV", "Catalog", "M60", "M 6", ""]) {
      assert.equal(isPerSiteCounting({ title }), false, title || "(vacío)")
    }
  })

  it("M6: mismo producto MLB soft + MLM soft (mismos timestamps) → cuenta 2", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-persite-1/edit?gid=0" })
    stubSheetCsv(siteCsv(["soft_match", "MLB"], ["soft_match", "MLM"]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.countedRows, 2)
    const rows = await listAllSheetRows(task.id)
    assert.equal(rows.length, 2)
    const stats = await listStatsAllTime(task.id, [member.id])
    assert.equal(stats.find((s) => s.result === "soft_match" && s.date === date)?.count, 2)
    const done = stats.find((s) => s.result === "done" && s.date === date)
    assert.ok(done, "debe existir el stat done")
    assert.equal(done.count, 2)
    // Mismos timestamps → 0 baches nuevos (la ventana duplicada no duplica señales).
    assert.equal(done.gapCount ?? 0, 0)
  })

  it("M6: resultados mixtos por site (not_found MLB + soft MLM) → cuenta 2", async () => {
    await seedUser("user-m6", "m6", "M6")
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-persite-2/edit?gid=0" })
    stubSheetCsv(siteCsv(["not_found", "MLB"], ["soft_match", "MLM"]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.countedRows, 2)
    assert.equal(summary.byResult.not_found, 1)
    assert.equal(summary.byResult.soft_match, 1)
  })

  it("M6: omitted en un site no cuenta ni bloquea al otro (en ningún orden)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const hardFirst = await insertTask("user-m6", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-persite-3/edit?gid=0" })
    stubSheetCsv(siteCsv(["hard_match", "MLB"], ["Omitted_Hard_Match", "MLM"]))
    assert.equal((await syncTaskSheet(hardFirst.id)).countedRows, 1)

    const omittedFirst = await insertTask("user-m6", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-persite-4/edit?gid=0" })
    stubSheetCsv(siteCsv(["Omitted_Hard_Match", "MLB"], ["hard_match", "MLM"]))
    const summary = await syncTaskSheet(omittedFirst.id)
    assert.equal(summary.countedRows, 1)
    assert.equal((await listAllSheetRows(omittedFirst.id)).length, 1)
  })

  it("control: otra tarea con el MISMO csv cuenta 1 (byte-idéntico a antes)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "1688", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-persite-ctrl/edit?gid=0" })
    stubSheetCsv(siteCsv(["soft_match", "MLB"], ["soft_match", "MLM"]))

    const summary = await syncTaskSheet(task.id)

    assert.equal(summary.countedRows, 1)
    assert.equal((await listAllSheetRows(task.id)).length, 1)
  })
})