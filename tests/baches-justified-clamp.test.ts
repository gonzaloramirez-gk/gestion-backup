/**
 * Fix wall-vs-net en justificaciones (2026-09-14).
 *
 * Caso prod (repro read-only en copia temp, sin re-query a prod): fila
 * gap_justifications 6f20a902 (M6/Juana/2026-09-14 11:02→11:44, minutes=41
 * wall, active) vs ventana neta 1757s = 29' tras break 11:00–11:15. La card
 * hacía splitJustified(total 61, SUM 41) => 41+20; el detalle mostraba nets
 * por ventana 29+32 = 61. Dual accounting wall-vs-net.
 *
 * Este suite fija la corrección con la MISMA forma prod:
 * - total persistido 3673s = 1757 + 1916 (61' redondeados),
 * - justificación stale wall 41' sobre la ventana 11:02→11:44,
 * - card clampeada por ventana => 29+32 == detalle.
 * Más el clamp en escritura (create-time): wall 41 => se registra 29.
 *
 * Offline: node:test contra BD libsql en archivo temp (tests/helpers/db).
 * Nunca toca data/tracker.db (prod).
 */
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createJustification } from "@/lib/db/repos/gap-justifications"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { getPmDashboard } from "@/lib/services/pm-dashboard"
import { buildGapDetails } from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const DAY = "2026-09-14"

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedDailyStat(taskId: string, memberId: string, date: string, gapSeconds: number): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end) VALUES (?, ?, ?, 'done', 2, NULL, NULL, NULL, 0, ?, 0, 0, NULL, NULL)",
    args: [taskId, memberId, date, gapSeconds],
  })
}

/** Fila stale pre-fix (wall 41') insertada cruda, bypasseando el clamp de escritura. */
async function insertStaleWallJustification(taskId: string, memberId: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO gap_justifications (id, task_id, member_id, person_id, gap_date, window_from, window_to, minutes, motive, link, author_user_id, status, created_at, voided_at) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, NULL, ?, 'active', ?, NULL)",
    args: [
      randomUUID(),
      taskId,
      memberId,
      DAY,
      "11:02",
      "11:44",
      41,
      "Stale wall (pre-fix)",
      "u-m6",
      new Date().toISOString(),
    ],
  })
}

async function seedJuana(): Promise<{ taskId: string; memberId: string }> {
  await seedUser("u-m6", "sup-m6", "M6")
  const member = await insertMember("u-m6", {
    name: "Juana",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  const task = await insertTask("u-m6", { title: "M6" })
  // Dos ventanas netas: 10:25→10:57 (32', sin pausa) + 11:02→11:44 (42' wall
  // − 13' break 11:02–11:15 = 29' netos). Tareas cortas (5') para no emitir
  // intra (≥15'). Total neto 61'.
  await insertSheetRows(
    task.id,
    [
      { memberId: member.id, date: DAY, start: "10:20:00", end: "10:25:00", sortOrder: 1 },
      { memberId: member.id, date: DAY, start: "10:57:00", end: "11:02:00", sortOrder: 2 },
      { memberId: member.id, date: DAY, start: "11:44:00", end: "11:49:00", sortOrder: 3 },
    ].map((row) => ({
      memberId: row.memberId,
      date: row.date,
      result: "done",
      timestampStart: `${row.date} ${row.start}`,
      timestampEnd: `${row.date} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder,
    })),
  )
  // Total persistido prod: 3673s = 1757 + 1916 (61' redondeados).
  await seedDailyStat(task.id, member.id, DAY, 3673)
  return { taskId: task.id, memberId: member.id }
}

describe("juana wall-vs-net — card clampeada por ventana iguala al detalle", () => {
  it("stale 41' wall sobre ventana 29' neta => card 29+32 == detalle", async () => {
    const { taskId, memberId } = await seedJuana()
    await insertStaleWallJustification(taskId, memberId)

    // Detalle (ventanas netas recomputadas): 29 justificados + 32 pendientes.
    const detail = await getBacheWindowsCore(taskId, memberId, DAY, DAY, null)
    assert.equal(detail.ok, true)
    if (!detail.ok) return
    assert.equal(detail.data.windows.length, 2)
    assert.equal(detail.data.totalMinutes, 61)
    const justifiedDetail = detail.data.windows.filter((w) => w.justification !== null)
    const unjustifiedDetail = detail.data.windows.filter((w) => w.justification === null)
    assert.equal(justifiedDetail.length, 1)
    assert.equal(unjustifiedDetail.length, 1)
    assert.equal(justifiedDetail[0].minutes, 29)
    assert.equal(unjustifiedDetail[0].minutes, 32)

    // Card (agregado persistido 3673 + clamp por ventana): mismo 29+32.
    const data = await getPmDashboard({ desde: DAY, hasta: DAY, celula: null })
    const row = data.topBaches.find((entry) => entry.taskId === taskId)
    assert.ok(row)
    assert.equal(row?.minutes, 61)
    assert.equal(row?.justifiedMinutes, 29)
    assert.equal(row?.unjustifiedMinutes, 32)
    assert.equal(data.kpis.bachesMinutos, 32)
    const insight = data.gapInsights.find((entry) => entry.taskId === taskId)
    assert.equal(insight?.totalMinutes, 32)
    assert.equal(insight?.leaders[0]?.justifiedMinutes, 29)
    assert.equal(insight?.leaders[0]?.unjustifiedMinutes, 32)
  })

  it("buildGapDetails puro da los mismos nets (29 + 32)", async () => {
    const details = buildGapDetails(
      [
        { memberId: "m-juana", date: DAY, timestampStart: `${DAY} 10:20:00`, timestampEnd: `${DAY} 10:25:00` },
        { memberId: "m-juana", date: DAY, timestampStart: `${DAY} 10:57:00`, timestampEnd: `${DAY} 11:02:00` },
        { memberId: "m-juana", date: DAY, timestampStart: `${DAY} 11:44:00`, timestampEnd: `${DAY} 11:49:00` },
      ] as never,
      600,
    )
    const gaps = details.get("m-juana")?.get(DAY) ?? []
    assert.equal(gaps.length, 2)
    const minutes = gaps.map((g) => Math.round(g.seconds / 60)).sort((a, b) => a - b)
    assert.deepEqual(minutes, [29, 32])
  })
})

describe("create-time — se registra el neto, no el wall", () => {
  it("wall 41' sobre 11:02→11:44 se registra como 29'", async () => {
    await seedUser("u-m6", "sup-m6", "M6")
    const member = await insertMember("u-m6", {
      name: "Juana",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("u-m6", { title: "M6" })
    const created = await createJustification({
      taskId: task.id,
      memberId: member.id,
      gapDate: DAY,
      windowFrom: "11:02",
      windowTo: "11:44",
      minutes: 41,
      motive: "Wall que debe clamparse",
      authorUserId: "u-m6",
    })
    assert.equal(created.minutes, 29)
  })

  it("ventana sin pausa pasa intacta (10:14→10:30 = 16')", async () => {
    await seedUser("u-m6", "sup-m6", "M6")
    const member = await insertMember("u-m6", {
      name: "Juana",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("u-m6", { title: "M6" })
    const created = await createJustification({
      taskId: task.id,
      memberId: member.id,
      gapDate: DAY,
      windowFrom: "10:14",
      windowTo: "10:30",
      minutes: 16,
      motive: "Neto exacto",
      authorUserId: "u-m6",
    })
    assert.equal(created.minutes, 16)
  })
})
