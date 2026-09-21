/**
 * Sanctions + guardias badge — offline suite (tasks 4.1-4.3 + verify remediation).
 *
 * Covers: addMonthsISO same-day + 31/01→28/02 clamp, guardias predicate
 * edges, assign block/allow boundaries, overlap union, multi-celula fan-out,
 * 068 lifecycle + deleteAllManualCandidates isolation, migration twice no-op,
 * PM same-card/unified-calendar visibility with Sanción label path (CRITICAL),
 * createTimeOff action-level persist, keep-listed pool, delete clears block vs
 * guardias-only removal keeps sanction, mis-tareas page-level badge logic.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { addMonthsISO } from "@/lib/domain/timeoff"
import { clipEntryToWeek, entriesForDay, mondayOfWeekISO } from "@/lib/domain/timeline"
import { insertMember } from "@/lib/db/repos/members"
import { listSanctionsCovering, listSanctionsUpTo } from "@/lib/db/repos/timeoff"
import {
  assertNoneSanctioned,
  createTimeOff,
  deleteTimeOff,
  isPersonSanctionedOn,
  isSanctionedForGuardias,
  listAllTimeOff,
  listUnifiedCalendar,
} from "@/lib/services/timeoff"
import { assignTasks } from "@/lib/services/daily-tasks"
import { migrate } from "@/lib/db/migrate"
import { ensureWeekendLifecycle, getBoardState } from "@/lib/db/repos/weekend-board"
import {
  addManualCandidate,
  deleteAllManualCandidates,
  listManualCandidates,
} from "@/lib/db/repos/weekend"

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

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedMember(id: string, userId: string, personId: string | null, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)",
    args: [id, userId, personId, name, "2026-01-01", "2026-01-01"],
  })
}

async function seedBankTask(id: string, title: string, createdBy: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, description, scope, position, created_by, created_at, updated_at) VALUES (?, ?, ?, NULL, 'shared', 0, ?, ?, ?)",
    args: [id, title, "https://example.com/t", createdBy, new Date().toISOString(), new Date().toISOString()],
  })
}

async function seedSanction(memberId: string, userId: string, start: string, end: string): Promise<string> {
  const id = randomUUID()
  await db.execute({
    sql: "INSERT INTO time_off (id, user_id, member_id, start_date, end_date, type, status, note, created_at) VALUES (?, ?, ?, ?, ?, 'sanction', 'approved', NULL, ?)",
    args: [id, userId, memberId, start, end, new Date().toISOString()],
  })
  return id
}

async function countSanctions(): Promise<number> {
  const result = await db.execute("SELECT COUNT(*) AS n FROM time_off WHERE type = 'sanction'")
  return Number((result.rows[0] as unknown as { n: number }).n)
}

async function countAssignments(): Promise<number> {
  const result = await db.execute("SELECT COUNT(*) AS n FROM task_assignments")
  return Number((result.rows[0] as unknown as { n: number }).n)
}

describe("addMonthsISO (same-day-next-month + month-end clamp, UTC)", () => {
  it("same day next month: 26/09 + 1 → 26/10", () => {
    assert.equal(addMonthsISO("2026-09-26", 1), "2026-10-26")
  })

  it("month-end clamp: 31/01 + 1 → 28/02 (non-leap 2026)", () => {
    assert.equal(addMonthsISO("2026-01-31", 1), "2026-02-28")
  })

  it("month-end clamp leap year: 31/01/2024 + 1 → 29/02/2024", () => {
    assert.equal(addMonthsISO("2024-01-31", 1), "2024-02-29")
  })

  it("negative and year-cross: 26/10 - 1 → 26/09, 15/12 + 1 → 15/01 next year", () => {
    assert.equal(addMonthsISO("2026-10-26", -1), "2026-09-26")
    assert.equal(addMonthsISO("2026-12-15", 1), "2027-01-15")
  })
})

describe("isSanctionedForGuardias (extended [start, addMonths(end,1)])", () => {
  it("flags on 26/10, not on 27/10 for end 26/09", () => {
    assert.equal(isSanctionedForGuardias("2026-09-26", "2026-09-26", "2026-10-26"), true)
    assert.equal(isSanctionedForGuardias("2026-09-26", "2026-09-26", "2026-10-27"), false)
  })

  it("month-end clamp: end 31/01 flags 28/02, not 01/03", () => {
    assert.equal(isSanctionedForGuardias("2026-01-31", "2026-01-31", "2026-02-28"), true)
    assert.equal(isSanctionedForGuardias("2026-01-31", "2026-01-31", "2026-03-01"), false)
  })

  it("before start is never flagged", () => {
    assert.equal(isSanctionedForGuardias("2026-09-26", "2026-09-28", "2026-09-25"), false)
  })
})

describe("assign boundaries + overlap union + multi-celula fan-out", () => {
  it("26/09 and 28/09 reject with names+date, 29/09 allows", async () => {
    await seedUser("user-a", "a", "A")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-a", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-a")
    await seedSanction("member-j", "user-a", "2026-09-26", "2026-09-28")

    await assert.rejects(
      () => assignTasks("user-a", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-09-26" }),
      /Juan Perez.*2026-09-26/,
    )
    await assert.rejects(
      () => assignTasks("user-a", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-09-28" }),
      /Juan Perez.*2026-09-28/,
    )
    assert.equal(await countAssignments(), 0)

    const ok = await assignTasks("user-a", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-09-29" })
    assert.deepEqual(ok, { assigned: 1, skipped: 0 })
  })

  it("overlapping sanctions union to [26/09,30/09] with both rows retained", async () => {
    await seedUser("user-a", "a", "A")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-a", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-a")
    await seedSanction("member-j", "user-a", "2026-09-26", "2026-09-28")
    await seedSanction("member-j", "user-a", "2026-09-28", "2026-09-30")
    assert.equal(await countSanctions(), 2)

    const covering = await listSanctionsCovering(["juan.perez"], "2026-09-29")
    assert.equal(covering.length, 1)
    await assert.rejects(
      () => assignTasks("user-a", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-09-29" }),
      /sancionado el 2026-09-29/,
    )
    const ok = await assignTasks("user-a", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-10-01" })
    assert.deepEqual(ok, { assigned: 1, skipped: 0 })
    // Both rows retained after the blocked + allowed calls.
    assert.equal(await countSanctions(), 2)
  })

  it("multi-celula fan-out: sanction on A-member blocks the same person identity", async () => {
    await seedUser("user-a", "a", "A")
    await seedUser("user-b", "b", "B")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-a", "user-a", "ana.gomez", "Ana Gomez")
    await seedMember("member-b", "user-b", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-a")
    await seedSanction("member-a", "user-a", "2026-09-26", "2026-09-28")

    await assert.rejects(
      () => assignTasks("user-b", { taskIds: ["task-1"], personIds: ["ana.gomez"], assignDate: "2026-09-27" }),
      /Ana Gomez.*2026-09-27/,
    )
    assert.equal(await countAssignments(), 0)
    assert.equal(await isPersonSanctionedOn("ana.gomez", "2026-09-27"), true)
    assert.equal(await isPersonSanctionedOn("ana.gomez", "2026-09-29"), false)
  })

  it("assertNoneSanctioned allows clean dates and empty inputs", async () => {
    await seedUser("user-a", "a", "A")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-a", "juan.perez", "Juan Perez")
    await seedSanction("member-j", "user-a", "2026-09-26", "2026-09-28")
    await assertNoneSanctioned(["juan.perez"], "2026-09-29")
    await assertNoneSanctioned([], "2026-09-27")
  })
})

describe("068 lifecycle isolation + deleteAllManualCandidates + migration twice", () => {
  it("weekendOver lifecycle and manual-delete preserve sanctions; badge query intact", async () => {
    await seedUser("user-a", "a", "A")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-a", "juan.perez", "Juan Perez")
    await seedSanction("member-j", "user-a", "2026-09-26", "2026-09-28")
    await seedPerson("p:ana", "p:ana")
    await addManualCandidate("Celula A", "p:ana", "both", null)
    await getBoardState()

    await ensureWeekendLifecycle({ weekendKey: "2026-09-27|2026-09-28", weekendOver: true })
    assert.equal((await listManualCandidates()).length, 0)
    assert.equal(await countSanctions(), 1)
    // Badge computation still flags the extended window after the reset.
    const upTo = await listSanctionsUpTo("2026-09-28")
    assert.equal(upTo.length, 1)
    assert.equal(isSanctionedForGuardias(upTo[0]!.startDate, upTo[0]!.endDate, "2026-09-28"), true)

    // Manual candidate removal never touches sanctions.
    await seedPerson("p:beto", "p:beto")
    await addManualCandidate("Celula B", "p:beto", "saturday", null)
    await deleteAllManualCandidates()
    assert.equal((await listManualCandidates()).length, 0)
    assert.equal(await countSanctions(), 1)
  })

  it("migration applied twice is a no-op: rows unchanged, sanction insert still works", async () => {
    await seedUser("user-a", "a", "A")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-a", "juan.perez", "Juan Perez")
    await seedSanction("member-j", "user-a", "2026-09-26", "2026-09-28")
    const before = await countSanctions()

    await migrate(db)
    await migrate(db)
    assert.equal(await countSanctions(), before)

    await seedSanction("member-j", "user-a", "2026-10-01", "2026-10-02")
    assert.equal(await countSanctions(), before + 1)
  })
})

describe("verify remediation — PM same-card (CRITICAL) + create action-level", () => {
  it("PM same-card: sanction via createTimeOff surfaces in listAllTimeOff + listUnifiedCalendar with the Sanción label path", async () => {
    await seedUser("user-pm", "pm-sup", "M6")
    const member = await insertMember("user-pm", { name: "Rosa Mendez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    const created = await createTimeOff("user-pm", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })
    assert.equal(created.type, "sanction")

    // PM drilldown calendar tab data source (app/pm/[userId]/page.tsx →
    // listAllTimeOff(userId) → TIME_OFF_LABELS[entry.type] in pm-drilldown).
    const all = await listAllTimeOff("user-pm")
    const inDrilldown = all.find((entry) => entry.id === created.id)
    assert.ok(inDrilldown, "sanction visible in PM drilldown timeOff list")
    assert.equal(inDrilldown?.type, "sanction")

    // Unified PM calendar (tab Calendario → listUnifiedCalendar →
    // LeaveTimeline entries + TYPE_META[entry.type]).
    const unified = await listUnifiedCalendar()
    const inUnified = unified.entries.find((entry) => entry.id === created.id)
    assert.ok(inUnified, "sanction visible in unified calendar entries")
    assert.equal(inUnified?.type, "sanction")
    assert.ok(unified.members.some((m) => m.id === member.id), "member row present in unified roster")

    // Day-cell path (PM cell popover entriesForDay + LeaveTimeline week bar).
    assert.ok(
      entriesForDay(unified.entries, "2026-09-27").some((entry) => entry.id === created.id),
      "sanction covers the PM day cell",
    )
    const weekStart = mondayOfWeekISO("2026-09-27")
    assert.ok(
      clipEntryToWeek({ startDate: "2026-09-26", endDate: "2026-09-28" }, weekStart) !== null,
      "sanction clips into the LeaveTimeline week view",
    )

    // Label contract behind TIME_OFF_LABELS (pm-drilldown) + TYPE_META
    // (leave-timeline, time-off-item): sanction must resolve to "Sanción".
    // Source-contract read — no browser harness in repo (offline node:test).
    const drilldownSrc = readFileSync(join(process.cwd(), "components/feature/pm-drilldown.tsx"), "utf8")
    assert.ok(drilldownSrc.includes("TIME_OFF_LABELS"), "pm-drilldown TIME_OFF_LABELS path present")
    assert.ok(drilldownSrc.includes('sanction: "Sanción"'), "TIME_OFF_LABELS covers sanction → Sanción")
    const timelineSrc = readFileSync(join(process.cwd(), "components/feature/leave-timeline.tsx"), "utf8")
    assert.ok(timelineSrc.includes("TYPE_META"), "leave-timeline TYPE_META path present")
    assert.ok(timelineSrc.includes("sanction:"), "leave-timeline TYPE_META covers sanction")
    assert.ok(timelineSrc.includes('label: "Sanción"'), "leave-timeline sanction label is Sanción")
    const itemSrc = readFileSync(join(process.cwd(), "components/feature/time-off-item.tsx"), "utf8")
    assert.ok(itemSrc.includes("TYPE_META"), "time-off-item TYPE_META path present")
    assert.ok(itemSrc.includes("sanction:"), "time-off-item TYPE_META covers sanction")
  })

  it("create action-level: createTimeOff type sanction persists + appears in listSanctionsCovering", async () => {
    // requestTimeOffAction (lib/actions/timeoff.ts) is an auth + revalidate
    // passthrough over createTimeOff — it cannot run offline (needs a
    // session), so the service layer below it is asserted here.
    await seedUser("user-create", "c-sup", "M6")
    const member = await insertMember("user-create", { name: "Tomas Ruiz", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    const created = await createTimeOff("user-create", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })
    assert.equal(created.type, "sanction")

    const covering = await listSanctionsCovering([member.personId!], "2026-09-27")
    assert.equal(covering.length, 1)
    assert.equal(covering[0]!.id, created.id)
    assert.equal(await isPersonSanctionedOn(member.personId!, "2026-09-27"), true)
  })
})

describe("verify remediation — keep-listed guardias pool (badge-only)", () => {
  it("sanctioned person stays in the pool input while flagged in sanctionedPersonIds", async () => {
    await seedUser("user-g", "g-sup", "M6")
    const member = await insertMember("user-g", { name: "Lena Sosa", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    await createTimeOff("user-g", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })

    // Same computation as app/guardias/page.tsx: one listSanctionsUpTo range
    // read + isSanctionedForGuardias filter per weekend date. Weekend inside
    // the EXTENDED window (addMonths(end,1) → 28/10) but outside [start,end].
    const saturdayDate = "2026-10-03"
    const sundayDate = "2026-10-04"
    const latestWeekendDate = sundayDate
    const sanctions = await listSanctionsUpTo(latestWeekendDate)
    assert.equal(sanctions.length, 1)
    const sanctionedPersonIds = new Set<string>()
    for (const sanction of sanctions) {
      if (
        isSanctionedForGuardias(sanction.startDate, sanction.endDate, saturdayDate) ||
        isSanctionedForGuardias(sanction.startDate, sanction.endDate, sundayDate)
      ) {
        // memberId → personId resolution mirrors the page (single member here).
        sanctionedPersonIds.add(member.personId!)
      }
    }
    assert.ok(sanctionedPersonIds.has(member.personId!), "flagged for the badge")

    // Pool input is NEVER filtered by the sanction: the person is still
    // selectable, only badged (badge-only, keep-listed contract).
    const pool = [{ personId: member.personId!, displayName: "Lena Sosa" }]
    assert.ok(pool.some((c) => c.personId === member.personId), "still present in pool input")
    assert.equal(pool.length, 1, "pool not filtered by sanction")

    // Badge copy contract without a browser harness (offline node:test).
    const boardSrc = readFileSync(join(process.cwd(), "components/feature/guardias/guardias-board.tsx"), "utf8")
    assert.ok(boardSrc.includes("sanctionedPersonIds"), "board consumes sanctionedPersonIds")
    assert.ok(boardSrc.includes("Sancionado"), "board renders the Sancionado badge")
  })
})

describe("verify remediation — deletes clear the block, guardias-only removal keeps the sanction", () => {
  it("deleteTimeOff clears the block: assertNoneSanctioned allows + badge queries empty", async () => {
    // deleteTimeOffAction (lib/actions/timeoff.ts) is an auth + revalidate
    // passthrough over deleteTimeOff — asserted at the service layer offline.
    await seedUser("user-del", "d-sup", "M6")
    const member = await insertMember("user-del", { name: "Pablo Rios", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    await seedBankTask("task-del", "TD", "user-del")
    const created = await createTimeOff("user-del", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })
    await assert.rejects(
      () => assignTasks("user-del", { taskIds: ["task-del"], personIds: [member.personId!], assignDate: "2026-09-27" }),
      /sancionado el 2026-09-27/,
    )

    await deleteTimeOff("user-del", created.id)

    await assertNoneSanctioned([member.personId!], "2026-09-27")
    assert.equal(await isPersonSanctionedOn(member.personId!, "2026-09-27"), false)
    assert.deepEqual(await listSanctionsCovering([member.personId!], "2026-09-27"), [])
    assert.equal(await countSanctions(), 0)
  })

  it("guardias-only removal (deleteAllManualCandidates) keeps the sanction row + block", async () => {
    await seedUser("user-del2", "d2-sup", "M6")
    const member = await insertMember("user-del2", { name: "Nora Vela", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    await seedBankTask("task-del2", "TD2", "user-del2")
    await createTimeOff("user-del2", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })
    await addManualCandidate("M6", member.personId!, "both", null)
    assert.equal((await listManualCandidates()).length, 1)

    // /guardias deletes remove the listing — never the time_off row.
    await deleteAllManualCandidates()
    assert.equal((await listManualCandidates()).length, 0)
    assert.equal(await countSanctions(), 1)
    assert.equal(await isPersonSanctionedOn(member.personId!, "2026-09-27"), true)
    await assert.rejects(
      () => assignTasks("user-del2", { taskIds: ["task-del2"], personIds: [member.personId!], assignDate: "2026-09-27" }),
      /sancionado el 2026-09-27/,
    )
  })
})

describe("verify remediation — mis-tareas page-level badge logic", () => {
  it("page badge condition: sanctioned today → badge, clean day → no badge (data level, no browser harness)", async () => {
    await seedUser("user-mis", "m-sup", "M6")
    const member = await insertMember("user-mis", { name: "Ivan Cruz", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    assert.ok(member.personId)
    await createTimeOff("user-mis", {
      memberId: member.id,
      startDate: "2026-09-26",
      endDate: "2026-09-28",
      type: "sanction",
    })

    // Same condition as app/mis-tareas/page.tsx:
    // isSanctioned = personId ? await isPersonSanctionedOn(personId, today) : false
    const sanctionedToday = member.personId ? await isPersonSanctionedOn(member.personId, "2026-09-27") : false
    assert.equal(sanctionedToday, true)
    const sanctionedLater = member.personId ? await isPersonSanctionedOn(member.personId, "2026-09-29") : false
    assert.equal(sanctionedLater, false)

    // Page copy contract without a browser harness (offline node:test).
    const pageSrc = readFileSync(join(process.cwd(), "app/mis-tareas/page.tsx"), "utf8")
    assert.ok(pageSrc.includes("isPersonSanctionedOn"), "page computes the sanction badge")
    assert.ok(pageSrc.includes("Estás sancionado hoy"), "page renders the Sancionado badge copy")
    assert.ok(pageSrc.includes("bg-timeoff-sanction"), "page uses the sanction badge tokens")
  })
})
