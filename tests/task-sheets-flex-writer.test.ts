/**
 * Writer de stats HACIA ADELANTE (régimen 2026-09-16, decisión del usuario:
 * sin backfill): `recomputeTaskSheetDates` (el punto único de finalización
 * que usan el sync CSV y el push de Apps Script) persiste `totalGapSeconds`
 * neto del permitido flexible (fuente única `applyFlexBreaks`), con alcance
 * (miembro, tarea, fecha, ventana). `gapCount`/`maxGapSeconds` siguen crudos
 * de detección. Las filas de fechas no re-sincronizadas conservan la
 * matemática vieja: este suite prueba que el recompute solo escribe las
 * fechas afectadas.
 *
 * Patrón node:test + temp-file libsql (tests/baches-overview.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { recomputeTaskSheetDates } from "@/lib/services/task-sheets"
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

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

async function doneStat(taskId: string, memberId: string, date: string): Promise<{ totalGap: number; gapCount: number; maxGap: number }> {
  const result = await db.execute({
    sql: "SELECT total_gap_seconds AS totalGap, gap_count AS gapCount, max_gap_seconds AS maxGap FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'",
    args: [taskId, memberId, date],
  })
  assert.equal(result.rows.length, 1)
  const row = result.rows[0] as unknown as { totalGap: number; gapCount: number; maxGap: number }
  return { totalGap: Number(row.totalGap), gapCount: Number(row.gapCount), maxGap: Number(row.maxGap) }
}

describe("recomputeTaskSheetDates — total persistido neto del permitido flexible", () => {
  it("gap 11:30→12:00 (30 min) persiste 15 (parcial, conteo/máximo crudos)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const memberId = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    const date = "2026-08-25"
    await insertSheetRows(task.id, [
      { memberId, date, result: "done", timestampStart: `${date} 11:25:00`, timestampEnd: `${date} 11:30:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId, date, result: "done", timestampStart: `${date} 12:00:00`, timestampEnd: `${date} 12:05:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])

    await recomputeTaskSheetDates(task, [date])

    const stat = await doneStat(task.id, memberId, date)
    // Neto: 30 − 15 auto. El conteo y el máximo describen la detección cruda.
    assert.equal(stat.totalGap, 15 * 60)
    assert.equal(stat.gapCount, 1)
    assert.equal(stat.maxGap, 30 * 60)
  })

  it("segundo bache en la ventana: solo el primero descuenta en el persistido", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const memberId = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    const date = "2026-08-25"
    await insertSheetRows(task.id, [
      { memberId, date, result: "done", timestampStart: `${date} 11:00:00`, timestampEnd: `${date} 11:05:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId, date, result: "done", timestampStart: `${date} 11:18:00`, timestampEnd: `${date} 11:23:00`, elapsedSeconds: 60, sortOrder: 2 },
      { memberId, date, result: "done", timestampStart: `${date} 11:43:00`, timestampEnd: `${date} 11:48:00`, elapsedSeconds: 60, sortOrder: 3 },
    ])

    await recomputeTaskSheetDates(task, [date])

    const stat = await doneStat(task.id, memberId, date)
    // Gaps 13 + 20 = 33 − 13 auto (el primero, entero a break).
    assert.equal(stat.totalGap, 20 * 60)
    assert.equal(stat.gapCount, 2)
    assert.equal(stat.maxGap, 20 * 60)
  })
})

describe("recomputeTaskSheetDates — no toca filas existentes de otras fechas", () => {
  it("una stat manual de otra fecha queda intacta tras recomputar", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const memberId = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    const date = "2026-08-25"
    const otherDate = "2026-08-20"
    await insertSheetRows(task.id, [
      { memberId, date, result: "done", timestampStart: `${date} 11:25:00`, timestampEnd: `${date} 11:30:00`, elapsedSeconds: 60, sortOrder: 1 },
      { memberId, date, result: "done", timestampStart: `${date} 12:00:00`, timestampEnd: `${date} 12:05:00`, elapsedSeconds: 60, sortOrder: 2 },
    ])
    // Fila vieja (matemática anterior, con breaks fijos): el recompute de otra
    // fecha no la reescribe (hacia adelante, sin backfill).
    await db.execute({
      sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end) VALUES (?, ?, ?, 'done', 2, NULL, NULL, NULL, 0, ?, ?, ?, NULL, NULL)",
      args: [task.id, memberId, otherDate, 3700, 1800, 2],
    })

    await recomputeTaskSheetDates(task, [date])

    // La fecha recomputada usa la regla nueva…
    assert.equal((await doneStat(task.id, memberId, date)).totalGap, 15 * 60)
    // …y la vieja queda byte-idéntica.
    const untouched = await db.execute({
      sql: "SELECT total_gap_seconds AS totalGap, gap_count AS gapCount, max_gap_seconds AS maxGap FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'",
      args: [task.id, memberId, otherDate],
    })
    assert.equal(untouched.rows.length, 1)
    const row = untouched.rows[0] as unknown as { totalGap: number; gapCount: number; maxGap: number }
    assert.equal(Number(row.totalGap), 3700)
    assert.equal(Number(row.gapCount), 2)
    assert.equal(Number(row.maxGap), 1800)
  })
})
