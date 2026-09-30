/**
 * Justified baches — net pending totals (2026-09-14).
 *
 * An ACTIVE justification discounts a gap from the pending count/time in
 * every view on main (supervisor + PM overviews, PM dashboard totals/sort/KPI)
 * while the gap stays listed as a record marked Justified (with its motive).
 * VOIDED justifications never discount. Weekly-review net coverage lives with
 * the feature on test/ia-mis-tareas, where lib/services/weekly-review exists.
 *
 * Offline: node:test against temp-file libsql DBs (tests/helpers/db).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  getPmBachesOverview,
  getSupervisorBachesOverview,
  selectPmBachesGroups,
} from "@/lib/services/baches-overview"
import {
  createJustification,
  voidJustificationById,
} from "@/lib/db/repos/gap-justifications"
import { insertMember, listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { getPmDashboard } from "@/lib/services/pm-dashboard"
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

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

type SeedRow = { memberId: string; date: string; start: string; end: string; sortOrder: number }

async function seedRows(taskId: string, rows: SeedRow[]): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row) => ({
      memberId: row.memberId,
      date: row.date,
      result: "done",
      timestampStart: `${row.date} ${row.start}`,
      timestampEnd: `${row.date} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder,
    })),
  )
}

async function seedDailyStat(taskId: string, memberId: string, date: string, gapSeconds: number): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end) VALUES (?, ?, ?, 'done', 2, NULL, NULL, NULL, 0, ?, 0, 0, NULL, NULL)",
    args: [taskId, memberId, date, gapSeconds],
  })
}

// Reference week: Monday 2026-08-24 → Sunday 2026-08-30.
const MONDAY = "2026-08-24"
const SUNDAY = "2026-08-30"
const TUESDAY = "2026-08-25"

describe("justified sheets bache — active discounts the net, record stays listed", () => {
  it("pending time/count drop to zero but raw totals and the marked gap remain", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ])

    const before = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    assert.equal(before.groups[0].persons[0].netSeconds, 25 * 60)

    await createJustification({
      taskId: task.id,
      memberId: ana,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:30",
      minutes: 25,
      motive: "Unscheduled 1:1",
      authorUserId: "u-alfa",
    })

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    assert.equal(after.groups.length, 1)
    const [person] = after.groups[0].persons
    // Net pending is fully discounted…
    assert.equal(person.netSeconds, 0)
    assert.equal(person.netCount, 0)
    assert.equal(person.justifiedSeconds, 25 * 60)
    assert.equal(person.justifiedCount, 1)
    assert.equal(after.groups[0].netSeconds, 0)
    assert.equal(after.groups[0].netCount, 0)
    // …but the raw record stays, marked with its motive.
    assert.equal(person.totalSeconds, 25 * 60)
    assert.equal(person.bacheCount, 1)
    assert.equal(person.tasks[0].totalSeconds, 25 * 60)
    assert.equal(person.tasks[0].netSeconds, 0)
    assert.deepEqual(person.tasks[0].baches, [
      {
        date: TUESDAY,
        from: `${TUESDAY} 09:05:00`,
        to: `${TUESDAY} 09:30:00`,
        seconds: 25 * 60,
        justified: true,
        justificationMotive: "Unscheduled 1:1",
        justifiedSeconds: 25 * 60,
      },
    ])
  })

  it("voided justification does NOT discount (gap reads as a normal bache)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
    ])
    const created = await createJustification({
      taskId: task.id,
      memberId: ana,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:30",
      minutes: 25,
      motive: "Stale reason",
      authorUserId: "u-alfa",
    })
    await voidJustificationById(created.id, "u-alfa")

    const result = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    const [person] = result.groups[0].persons
    assert.equal(person.netSeconds, 25 * 60)
    assert.equal(person.netCount, 1)
    assert.equal(person.justifiedSeconds, 0)
    assert.equal(person.justifiedCount, 0)
    assert.equal(person.tasks[0].baches[0].justified, false)
    assert.equal(person.tasks[0].baches[0].justificationMotive, null)
  })
})

describe("supervisor/PM coherence — same net for the same range", () => {
  it("supervisor scope and PM celula group agree on raw + net", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedUser("u-beta", "beta", "Beta")
    const ana = await seedMember("u-alfa", "Ana Perez")
    const carla = await seedMember("u-beta", "Carla Ruiz")
    const task = await insertTask("u-alfa", { title: "Planilla A" })
    await seedRows(task.id, [
      // Ana: 25 min gap, fully justified → net 0.
      { memberId: ana, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 1 },
      { memberId: ana, date: TUESDAY, start: "09:30:00", end: "09:32:00", sortOrder: 2 },
      // Carla: 60 min gap, untouched → net 60.
      { memberId: carla, date: TUESDAY, start: "09:00:00", end: "09:05:00", sortOrder: 3 },
      { memberId: carla, date: TUESDAY, start: "10:05:00", end: "10:07:00", sortOrder: 4 },
    ])
    await createJustification({
      taskId: task.id,
      memberId: ana,
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:30",
      minutes: 25,
      motive: "Unscheduled 1:1",
      authorUserId: "u-alfa",
    })

    const supervisor = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    const pmAll = await getPmBachesOverview(MONDAY, SUNDAY)
    const pmAlfa = pmAll.find((group) => group.celula === "Alfa")
    assert.ok(pmAlfa)

    assert.equal(supervisor.groups.length, 1)
    assert.equal(supervisor.groups[0].netSeconds, pmAlfa.netSeconds)
    assert.equal(supervisor.groups[0].netCount, pmAlfa.netCount)
    assert.equal(supervisor.groups[0].totalSeconds, pmAlfa.totalSeconds)
    assert.equal(supervisor.groups[0].netSeconds, 0)

    // Flat "all celulas" ranking is net-ordered (Carla 60 first, Ana net 0 last).
    const flat = selectPmBachesGroups(pmAll, null)
    assert.equal(flat.length, 1)
    assert.deepEqual(
      flat[0].persons.map((entry) => entry.displayName),
      ["Carla Ruiz", "Ana Perez"],
    )
    assert.equal(flat[0].netSeconds, 60 * 60)
    assert.equal(flat[0].totalSeconds, 85 * 60)
  })
})

describe("justified Supabase bache — person-anchored match discounts the net", () => {
  it("platform gap with an active person justification nets to zero, still listed", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("u-alfa", "Juan Muñoz")
    await upsertInitiative({ schemaId: "s1", name: "Init 1" })
    await upsertDelivery({
      eventId: 1,
      schemaId: "s1",
      taskId: "t1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T12:05:00.000Z", // 09:05 ART
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 2,
      schemaId: "s1",
      taskId: "t2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: "2026-08-25T12:30:00.000Z", // 09:30 ART → window starts 09:20 ART
      durationSeconds: 600,
    })

    const before = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    // Gap 15 + self 10 (tarea-y-espera: t2 de 10 min net es bache).
    assert.equal(before.groups[0].persons[0].netSeconds, 25 * 60)

    await createJustification({
      taskId: "supabase:s1",
      memberId: "",
      personId: "juan.munoz",
      gapDate: TUESDAY,
      windowFrom: "09:05",
      windowTo: "09:20",
      minutes: 15,
      motive: "Platform rework",
      authorUserId: "u-alfa",
    })

    const after = await getSupervisorBachesOverview("u-alfa", MONDAY, SUNDAY)
    const [person] = after.groups[0].persons
    assert.equal(person.totalSeconds, 25 * 60)
    // Solo el gap justificado descuenta; el self 10 min sigue pendiente.
    assert.equal(person.netSeconds, 10 * 60)
    assert.equal(person.netCount, 1)
    assert.deepEqual(person.tasks[0].baches, [
      {
        date: TUESDAY,
        from: "09:05",
        to: "09:20",
        seconds: 15 * 60,
        justified: true,
        justificationMotive: "Platform rework",
        kind: "gap",
        justifiedSeconds: 15 * 60,
      },
      {
        date: TUESDAY,
        from: "09:20",
        to: "09:30",
        seconds: 10 * 60,
        justified: false,
        justificationMotive: null,
        kind: "self",
      },
    ])
  })
})

describe("PM dashboard — totals, ranking and KPI read the net", () => {
  async function seedDashboardGap(): Promise<void> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["user-sup", "sup", "hash", "M6", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: ["juan.perez", "juan.perez", "Juan Perez", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: ["member-juan", "user-sup", "juan.perez", "Juan Perez"],
    })
    await db.execute({
      sql: "INSERT INTO tasks (id, created_by, title, description, priority, status, due_date, completed_at, sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at) VALUES (?, ?, ?, NULL, 'medium', 'queued', NULL, NULL, NULL, NULL, NULL, 120, ?)",
      args: ["task-a", "user-sup", "Tarea A", new Date().toISOString()],
    })
    // Filas reales del hueco 09:50→10:30 (40 min): la capa canónica recalcula
    // desde `task_sheet_rows`; el stat queda solo para los done counts.
    await seedRows("task-a", [
      { memberId: "member-juan", date: "2026-09-08", start: "09:48:00", end: "09:50:00", sortOrder: 1 },
      { memberId: "member-juan", date: "2026-09-08", start: "10:30:00", end: "10:32:00", sortOrder: 2 },
    ])
    await seedDailyStat("task-a", "member-juan", "2026-09-08", 2400)
  }

  it("justified minutes leave the raw intact but totals/sort/KPI use the net", async () => {
    await seedDashboardGap()
    await createJustification({
      taskId: "task-a",
      memberId: "member-juan",
      gapDate: "2026-09-08",
      windowFrom: "09:50",
      windowTo: "10:30",
      minutes: 16,
      motive: "Unscheduled 1:1",
      authorUserId: "user-sup",
    })

    const data = await getPmDashboard({ desde: "2026-09-08", hasta: "2026-09-08", celula: null })
    const row = data.topBaches.find((entry) => entry.taskId === "task-a")
    assert.ok(row)
    // Raw intact for the split display…
    assert.equal(row?.minutes, 40)
    assert.equal(row?.justifiedMinutes, 16)
    assert.equal(row?.unjustifiedMinutes, 24)
    // …but the KPI and the insight total read the net.
    assert.equal(data.kpis.bachesMinutos, 24)
    const insight = data.gapInsights.find((entry) => entry.taskId === "task-a")
    assert.equal(insight?.totalMinutes, 24)
    assert.equal(insight?.leaders[0]?.minutes, 40)
    assert.equal(insight?.leaders[0]?.unjustifiedMinutes, 24)
  })

  it("net ranking puts a fully-justified big gap below a small pending one", async () => {
    await seedDashboardGap()
    // Second member/day: 30 raw minutes, fully justified → net 0, below the
    // 24 net minutes of task-a/member-juan.
    await db.execute({
      sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
      args: ["member-ana", "user-sup", null, "Ana Perez"],
    })
    await seedDailyStat("task-a", "member-ana", "2026-09-08", 1800)
    // Filas reales del hueco 11:20→11:50 (30 min) de Ana.
    await seedRows("task-a", [
      { memberId: "member-ana", date: "2026-09-08", start: "11:18:00", end: "11:20:00", sortOrder: 1 },
      { memberId: "member-ana", date: "2026-09-08", start: "11:50:00", end: "11:52:00", sortOrder: 2 },
    ])
    await createJustification({
      taskId: "task-a",
      memberId: "member-juan",
      gapDate: "2026-09-08",
      windowFrom: "09:50",
      windowTo: "10:30",
      minutes: 16,
      motive: "Unscheduled 1:1",
      authorUserId: "user-sup",
    })
    await createJustification({
      taskId: "task-a",
      memberId: "member-ana",
      gapDate: "2026-09-08",
      // Ventana sin break (11:20→11:50 = 30' netos): fully justified → net 0.
      // (11:00→11:30 cruzaría el break y el create-time clampearia a 15'.)
      windowFrom: "11:20",
      windowTo: "11:50",
      minutes: 30,
      motive: "Covered shift",
      authorUserId: "user-sup",
    })

    const data = await getPmDashboard({ desde: "2026-09-08", hasta: "2026-09-08", celula: null })
    assert.deepEqual(
      data.topBaches.map((entry) => entry.unjustifiedMinutes),
      [24, 0],
    )
    assert.equal(data.kpis.bachesMinutos, 24)
  })

  it("voided justification restores the raw as the net", async () => {
    await seedDashboardGap()
    const created = await createJustification({
      taskId: "task-a",
      memberId: "member-juan",
      gapDate: "2026-09-08",
      windowFrom: "09:50",
      windowTo: "10:30",
      minutes: 16,
      motive: "Stale reason",
      authorUserId: "user-sup",
    })
    await voidJustificationById(created.id, "user-sup")

    const data = await getPmDashboard({ desde: "2026-09-08", hasta: "2026-09-08", celula: null })
    assert.equal(data.kpis.bachesMinutos, 40)
    assert.equal(data.topBaches.find((entry) => entry.taskId === "task-a")?.unjustifiedMinutes, 40)
  })
})
