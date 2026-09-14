/**
 * Sheet signal detectors — spec auto-notifications (Fase 1).
 *
 * Cubre: computeSheetGaps (umbral FIJO 900s, gracia de almuerzo), watermark
 * estable entre syncs (dedupe), routing por célula (owner supervisor + PM,
 * fallback member.userId) y detectSyncError (solo transición ok→error).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { computeIntraTaskGaps, computeSheetGaps, detectSheetGaps, detectSyncError } from "@/lib/services/task-sheets"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listAllSheetRows } from "@/lib/db/repos/task-sheets"
import type { TaskSheetRow } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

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

function row(memberId: string, date: string, start: string, end: string, sortOrder: number): TaskSheetRow {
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
  }
}

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

describe("computeIntraTaskGaps — ventana de UNA fila ≥ 15 min", () => {
  const date = "2026-08-10"

  it("tarea de 40 min → señal intra-tarea (Init→Finish de la misma fila)", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:40:00", 1),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 40 * 60)
    assert.equal(signals[0].from, "2026-08-10 10:00:00")
    assert.equal(signals[0].to, "2026-08-10 10:40:00")
    assert.equal(signals[0].kind, "intra")
  })

  it("tarea de 14 min (normal para el ritmo del equipo) → sin señal", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:14:00", 1),
    ])
    assert.equal(signals.length, 0)
  })

  it("tarea larga que pisa el almuerzo → cuenta solo el tramo efectivo", () => {
    // 12:30 → 13:30 = 60 min brutos; la gracia de almuerzo (12:55–14:05) se
    // lleva 35 → quedan 25 min efectivos.
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 12:30:00", "2026-08-10 13:30:00", 1),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 25 * 60)
  })

  it("cobertura cross-fuente dentro de la ventana → cambio de iniciativa, no bache", () => {
    const signals = computeIntraTaskGaps(
      [row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:40:00", 1)],
      new Map(),
      new Map([["m1|2026-08-10", [{ startSec: 10 * 3600, endSec: 10 * 3600 + 40 * 60 }]]]),
    )
    assert.equal(signals.length, 0)
  })

  it("filas sin timestamps completos → ignoradas", () => {
    const signals = computeIntraTaskGaps([
      { ...row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:40:00", 1), timestampEnd: null },
    ])
    assert.equal(signals.length, 0)
  })

  it("mismo lote (Timestamp_Init igual, ends 10:20/10:21/10:23) → UNA pausa mergeada (1688)", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:01:00", "2026-08-10 10:20:00", 1),
      row("m1", date, "2026-08-10 10:01:00", "2026-08-10 10:21:00", 2),
      row("m1", date, "2026-08-10 10:01:00", "2026-08-10 10:23:00", 3),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].from, "2026-08-10 10:01:00")
    assert.equal(signals[0].to, "2026-08-10 10:23:00")
    assert.equal(signals[0].seconds, 22 * 60)
  })

  it("dos pausas separadas (sin solape) → dos señales", () => {
    const signals = computeIntraTaskGaps([
      row("m1", date, "2026-08-10 10:00:00", "2026-08-10 10:20:00", 1),
      row("m1", date, "2026-08-10 10:40:00", "2026-08-10 11:10:00", 2),
    ])
    assert.equal(signals.length, 2)
  })
})

describe("computeSheetGaps — umbral FIJO y gracia de almuerzo", () => {
  const date = "2026-08-10"

  it("gap de 40 min (>900s) → señal", () => {
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
      row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
    ])
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 40 * 60)
    assert.equal(signals[0].from, "2026-08-10 09:05:00")
    assert.equal(signals[0].to, "2026-08-10 09:45:00")
    assert.equal(signals[0].kind, "inter")
  })

  it("gap de 10 min (<900s) → sin señal", () => {
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
      row("m1", date, "2026-08-10 09:15:00", "2026-08-10 09:20:00", 2),
    ])
    assert.equal(signals.length, 0)
  })

  it("gap dentro de la gracia de almuerzo (12:55–14:05) → sin señal", () => {
    const signals = computeSheetGaps([
      row("m1", date, "2026-08-10 12:50:00", "2026-08-10 12:55:00", 1),
      row("m1", date, "2026-08-10 14:05:00", "2026-08-10 14:10:00", 2),
    ])
    assert.equal(signals.length, 0)
  })

  it("filas sin timestamps no generan señales (robusto)", () => {
    const signals = computeSheetGaps([
      { ...row("m1", date, "", "", 1), timestampStart: null, timestampEnd: null },
      { ...row("m1", date, "", "", 2), timestampStart: null, timestampEnd: null },
    ])
    assert.equal(signals.length, 0)
  })

  it("reunión dentro del gap reduce el tiempo muerto (ya no es señal)", () => {
    // Gap bruto 09:05→09:45 (40 min). Reunión 09:10–09:40 (30 min) →
    // efectivo 10 min (<900s) → sin señal.
    const busy = new Map([[`m1|${date}`, [{ startSec: 9 * 3600 + 10 * 60, endSec: 9 * 3600 + 40 * 60 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 0)
  })

  it("reunión que cubre TODO el gap → gap 0", () => {
    const busy = new Map([[`m1|${date}`, [{ startSec: 9 * 3600, endSec: 10 * 3600 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 0)
  })

  it("reunión fuera del gap no lo modifica (sigue siendo señal)", () => {
    // Reunión 11:00–11:30, lejos del gap 09:05–09:45 → efectivo sigue 40 min.
    const busy = new Map([[`m1|${date}`, [{ startSec: 11 * 3600, endSec: 11 * 3600 + 30 * 60 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 40 * 60)
  })

  it("solapamiento parcial: reunión de 10 min en gap de 40 → efectivo 30 min", () => {
    const busy = new Map([[`m1|${date}`, [{ startSec: 9 * 3600 + 15 * 60, endSec: 9 * 3600 + 25 * 60 }]]])
    const signals = computeSheetGaps(
      [
        row("m1", date, "2026-08-10 09:00:00", "2026-08-10 09:05:00", 1),
        row("m1", date, "2026-08-10 09:45:00", "2026-08-10 09:50:00", 2),
      ],
      busy,
    )
    assert.equal(signals.length, 1)
    assert.equal(signals[0].seconds, 30 * 60)
  })
})

describe("detectSheetGaps — routing por célula + watermark estable", () => {
  const today = todayISO()
  it("notifica al supervisor dueño de la célula + PM, con payload de gap", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit" })
    await insertSheetRows(task.id, [
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:50:00", timestampEnd: "2026-08-10 09:55:00", elapsedSeconds: 300, sortOrder: 2 },
    ])

    await detectSheetGaps(task, await listAllSheetRows(task.id))

    const rows = (await db.execute({ sql: "SELECT * FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null; metadata: string }>
    assert.equal(rows.length, 2)
    assert.equal(rows[0].recipient_user_id, "user-m6")
    assert.equal(rows[1].recipient_role, "pm")
    const metadata = JSON.parse(rows[0].metadata) as { taskTitle: string; memberName: string; seconds: number; celula: string | null }
    assert.equal(metadata.taskTitle, "T1")
    assert.equal(metadata.memberName, "Juan Perez")
    assert.equal(metadata.seconds, 45 * 60)
    assert.equal(metadata.celula, "M6")
  })

  it("watermark estable: un segundo sync (mismas rows) no re-notifica", async () => {
    await seedUser("user-m6", "m6", "M6")
    const member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-m6", { title: "T1", sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit" })
    const rows = [
      { memberId: member.id, date: today, result: "done" as const, timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date: today, result: "done" as const, timestampStart: "2026-08-10 09:50:00", timestampEnd: "2026-08-10 09:55:00", elapsedSeconds: 300, sortOrder: 2 },
    ]
    await insertSheetRows(task.id, rows)

    const allRows = await listAllSheetRows(task.id)
    await detectSheetGaps(task, allRows)
    await detectSheetGaps(task, allRows)
    assert.equal(await countNotifications(), 2)
  })

  it("sin supervisor en la célula → fallback al owner del member", async () => {
    // Miembro sin celula asignada en users (celula null) → no hay supervisors
    // → fallback member.userId.
    await seedUser("user-owner", "owner", null)
    const member = await insertMember("user-owner", { name: "Maria", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-owner", { title: "T1", sheetUrl: "https://docs.google.com/spreadsheets/d/x/edit" })
    await insertSheetRows(task.id, [
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:00:00", timestampEnd: "2026-08-10 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date: today, result: "done", timestampStart: "2026-08-10 09:50:00", timestampEnd: "2026-08-10 09:55:00", elapsedSeconds: 300, sortOrder: 2 },
    ])

    await detectSheetGaps(task, await listAllSheetRows(task.id))

    const rows = (await db.execute({ sql: "SELECT recipient_user_id, recipient_role FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null }>
    assert.equal(rows[0].recipient_user_id, "user-owner")
    assert.equal(rows[1].recipient_role, "pm")
  })
})

describe("detectSyncError — solo transición ok→error", () => {
  it("previo vacío → notifica al creador + PM", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })
    await detectSyncError(task, null, "boom")

    const rows = (await db.execute({ sql: "SELECT recipient_user_id, recipient_role, type FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null; type: string }>
    assert.equal(rows.length, 2)
    assert.equal(rows[0].recipient_user_id, "user-m6")
    assert.equal(rows[1].recipient_role, "pm")
    assert.ok(rows.every((r) => r.type === "sync-error"))
  })

  it("ya en estado error (previo seteado) → no re-notifica", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })
    await detectSyncError(task, null, "boom")
    await detectSyncError(task, "boom", "boom again")
    assert.equal(await countNotifications(), 2)
  })
})
