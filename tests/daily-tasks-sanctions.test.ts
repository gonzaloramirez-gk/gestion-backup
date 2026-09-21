/**
 * Daily-tasks sanction badge + client pre-guard — offline suite (temp libsql).
 *
 * Covers DaySummary.sanctionedByPerson (mirrors licencia 1:1): sanctioned
 * stays LISTED, counts unchanged, fan-out across member rows, out-of-window
 * ignored; plus the picker mapping (listSanctionsCovering +
 * listMembersByPersonIds → Record<personId, true>) mirroring
 * getSanctionByPersonForDateAction without needing a Next request context.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { assignTasks, buildSummary } from "@/lib/services/daily-tasks"
import { listMembersByPersonIds } from "@/lib/db/repos/members"
import { listSanctionsCovering } from "@/lib/db/repos/timeoff"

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

async function seedAssignment(id: string, taskId: string, personId: string, date: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
    args: [id, taskId, personId, date, "user-m6", "https://example.com/t", new Date().toISOString()],
  })
}

/** Same mapping as getSanctionByPersonForDateAction (offline, no cookies()). */
async function pickerSanctionMap(personIds: string[], date: string): Promise<Record<string, true>> {
  const uniqueIds = [...new Set(personIds.filter(Boolean))].slice(0, 500)
  if (uniqueIds.length === 0) return {}
  const [sanctions, members] = await Promise.all([
    listSanctionsCovering(uniqueIds, date),
    listMembersByPersonIds(uniqueIds),
  ])
  const memberToPerson = new Map<string, string>()
  for (const member of members) {
    if (member.personId) memberToPerson.set(member.id, member.personId)
  }
  const map: Record<string, true> = {}
  for (const sanction of sanctions) {
    const pid = memberToPerson.get(sanction.memberId)
    if (pid) map[pid] = true
  }
  return map
}

const DATE = "2026-09-10"

describe("DaySummary.sanctionedByPerson", () => {
  it("sanctioned person stays listed with badge flag, counts unchanged", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedSanction("member-j", "user-m6", DATE, DATE)
    // assignTasks would block on DATE, so seed the row directly.
    await seedAssignment("assign-1", "task-1", "juan.perez", DATE)

    const summary = await buildSummary(DATE)
    assert.deepEqual(summary.sanctionedByPerson, { "juan.perez": true })
    assert.equal(summary.total, 1)
    assert.equal(summary.assignments.length, 1)
    assert.equal(summary.assignments[0].personId, "juan.perez")
  })

  it("no sanction → empty map and summary intact", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")
    await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: DATE })

    const summary = await buildSummary(DATE)
    assert.deepEqual(summary.sanctionedByPerson, {})
    assert.deepEqual(summary.leaveByPerson, {})
    assert.equal(summary.total, 1)
  })

  it("sanction outside the date does not flag", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedSanction("member-j", "user-m6", "2026-09-01", "2026-09-05")
    await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: DATE })

    const summary = await buildSummary(DATE)
    assert.deepEqual(summary.sanctionedByPerson, {})
  })

  it("multi-celula fan-out: sanction on one member row flags the person", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-m9", "m9", "M9")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-a-m6", "user-m6", "ana.gomez", "Ana Gomez")
    await seedMember("member-a-m9", "user-m9", "ana.gomez", "Ana Clone")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedSanction("member-a-m9", "user-m9", DATE, DATE)
    await seedAssignment("assign-1", "task-1", "ana.gomez", DATE)

    const summary = await buildSummary(DATE)
    assert.deepEqual(summary.sanctionedByPerson, { "ana.gomez": true })
  })

  it("only the sanctioned person is flagged in a mixed day", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedSanction("member-j", "user-m6", DATE, DATE)
    await seedAssignment("assign-1", "task-1", "juan.perez", DATE)
    await seedAssignment("assign-2", "task-1", "ana.gomez", DATE)

    const summary = await buildSummary(DATE)
    assert.deepEqual(summary.sanctionedByPerson, { "juan.perez": true })
    assert.equal(summary.total, 2)
    assert.equal(summary.opened, 0)
    assert.equal(summary.unopened, 2)
  })
})

describe("picker sanction map (mirrors getSanctionByPersonForDateAction)", () => {
  it("returns personId -> true for covering sanctions, empty otherwise", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedSanction("member-j", "user-m6", DATE, DATE)

    assert.deepEqual(await pickerSanctionMap(["juan.perez", "ana.gomez"], DATE), { "juan.perez": true })
    assert.deepEqual(await pickerSanctionMap(["ana.gomez"], DATE), {})
    assert.deepEqual(await pickerSanctionMap([], DATE), {})
    assert.deepEqual(await pickerSanctionMap(["juan.perez"], "2026-09-11"), {})
  })

  it("dedupes input ids and ignores blanks", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedSanction("member-j", "user-m6", DATE, DATE)

    assert.deepEqual(await pickerSanctionMap(["juan.perez", "juan.perez", ""], DATE), { "juan.perez": true })
  })
})
