/**
 * Task groups (daily-task-groups) — migration 039 + repo + service + core.
 *
 * Pattern: tests/daily-tasks-reorder-action.test.ts (node:test + temp-file
 * libsql DB per test via tests/helpers/db.ts). The boot path runs migrate()
 * on every testDb(), so migration 039 is exercised by every test here.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  createGroup,
  deleteGroup,
  getGroupById,
  resolveGroupActivePersonIds,
  setGroupMembers,
  updateGroupName,
} from "@/lib/db/repos/task-groups"
import { assignMany } from "@/lib/db/repos/task-assignments"
import { assignTasks } from "@/lib/services/daily-tasks"
import {
  createGroupCore,
  deleteGroupCore,
  updateGroupCore,
} from "@/lib/actions/task-groups-core"
import {
  createGroupForUser,
  deleteGroupForUser,
  listGroups,
  resolveGroupPersonIds,
  updateGroupForUser,
} from "@/lib/services/task-groups"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role: "supervisor" | "pm" = "supervisor"): Promise<void> {
  // NB: usernames must not collide with the seeded defaults (gonza/admin).
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    args: [id, username, "hash", role, new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedMember(id: string, userId: string, personId: string, status: "active" | "recess"): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', ?, ?, NULL, 30, NULL, ?, ?)`,
    args: [id, userId, personId, status, now, now, personId],
  })
}

describe("migration 039 — task_groups schema", () => {
  it("creates task_groups and task_group_members tables with their indices after boot", async () => {
    const tables = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('task_groups', 'task_group_members') ORDER BY name",
    )
    assert.deepEqual(
      tables.rows.map((r) => (r as unknown as { name: string }).name),
      ["task_group_members", "task_groups"],
    )

    const indices = await db.execute(
      "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_task_groups_owner', 'idx_task_group_members_group') ORDER BY name",
    )
    assert.deepEqual(
      indices.rows.map((r) => (r as unknown as { name: string }).name),
      ["idx_task_group_members_group", "idx_task_groups_owner"],
    )
  })

  it("enforces UNIQUE(owner_user_id, name) but allows the same name across owners", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const now = new Date().toISOString()
    await db.execute({
      sql: "INSERT INTO task_groups (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
      args: ["g1", "Mesa 1", "user-a", now],
    })
    await db.execute({
      sql: "INSERT INTO task_groups (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
      args: ["g2", "Mesa 1", "user-b", now],
    })
    await assert.rejects(
      () =>
        db.execute({
          sql: "INSERT INTO task_groups (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
          args: ["g3", "Mesa 1", "user-a", now],
        }),
      /UNIQUE constraint failed/,
    )
    const rows = await db.execute("SELECT COUNT(*) AS n FROM task_groups")
    assert.equal((rows.rows[0] as unknown as { n: number }).n, 2)
  })
})

describe("task-groups repo", () => {
  it("creates a group and lists it with its members", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")

    const groupId = await createGroup("user-a", "Mesa 1")
    await setGroupMembers(groupId, ["juan.perez", "maria.gomez"])

    const groups = await listGroups()
    assert.equal(groups.length, 1)
    assert.equal(groups[0].name, "Mesa 1")
    assert.deepEqual(
      groups[0].members.map((m) => m.personId).sort(),
      ["juan.perez", "maria.gomez"],
    )
    assert.equal(groups[0].members[0].displayName.length > 0, true)
  })

  it("lists ALL groups with owner info — shared across supervisors (reads and CRUD are shared)", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")

    const aId = await createGroup("user-a", "Solo de Alice")
    await setGroupMembers(aId, ["juan.perez"])
    await createGroup("user-b", "Solo de Bob")

    const groups = await listGroups()
    assert.deepEqual(groups.map((g) => g.name).sort(), ["Solo de Alice", "Solo de Bob"])
    const alice = groups.find((g) => g.name === "Solo de Alice")
    assert.equal(alice?.ownerUserId, "user-a")
    assert.equal(alice?.ownerUsername, "alice")
    const bob = groups.find((g) => g.name === "Solo de Bob")
    assert.equal(bob?.ownerUserId, "user-b")
    assert.equal(bob?.ownerUsername, "bob")

    // Reads are shared: any supervisor resolves any group by id.
    assert.equal((await getGroupById(aId))?.name, "Solo de Alice")
  })

  it("updateGroupName renames any group and reports missing groups as false", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    const groupId = await createGroup("user-a", "Viejo nombre")

    assert.equal(await updateGroupName(groupId, "Nuevo nombre"), true)
    assert.equal((await getGroupById(groupId))?.name, "Nuevo nombre")
    assert.equal(await updateGroupName("grupo-fantasma", "Robado"), false)
    assert.equal((await getGroupById(groupId))?.name, "Nuevo nombre")
  })

  it("setGroupMembers replaces the set — removed members vanish, duplicates never insert twice", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("carlos.diaz", "Carlos Diaz")

    const groupId = await createGroup("user-a", "Mesa 1")
    await setGroupMembers(groupId, ["juan.perez", "maria.gomez"])
    // Replace: drop maria, add carlos + juan (duplicate of an existing member).
    await setGroupMembers(groupId, ["juan.perez", "carlos.diaz", "juan.perez"])

    const group = await getGroupById(groupId)
    assert.deepEqual(
      group?.members.map((m) => m.personId).sort(),
      ["carlos.diaz", "juan.perez"],
    )
  })

  it("deleteGroup cascades to members and reports missing groups as false", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    const groupId = await createGroup("user-a", "Mesa 1")
    await setGroupMembers(groupId, ["juan.perez"])

    assert.equal(await deleteGroup("grupo-fantasma"), false)
    const stillThere = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_group_members WHERE group_id = ?", args: [groupId] })
    assert.equal((stillThere.rows[0] as unknown as { n: number }).n, 1)

    assert.equal(await deleteGroup(groupId), true)
    assert.equal(await getGroupById(groupId), undefined)
    const members = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_group_members WHERE group_id = ?", args: [groupId] })
    assert.equal((members.rows[0] as unknown as { n: number }).n, 0)
  })

  it("resolveGroupActivePersonIds returns DISTINCT active persons only", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("carlos.diaz", "Carlos Diaz")
    // juan active in TWO celulas (two member rows under different users) → DISTINCT keeps one.
    await seedMember("m1", "user-a", "juan.perez", "active")
    await seedMember("m2", "user-b", "juan.perez", "active")
    await seedMember("m3", "user-a", "maria.gomez", "active")
    await seedMember("m4", "user-a", "carlos.diaz", "recess")

    const groupId = await createGroup("user-a", "Mesa 1")
    await setGroupMembers(groupId, ["juan.perez", "maria.gomez", "carlos.diaz"])

    const active = await resolveGroupActivePersonIds(groupId)
    assert.deepEqual(active.sort(), ["juan.perez", "maria.gomez"])
  })
})

describe("task-groups service", () => {
  it("creates a group happy path — name + members visible via listGroups", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")

    const group = await createGroupForUser("user-a", { name: "  Mesa 1  ", personIds: ["juan.perez", "juan.perez", "maria.gomez"] })

    assert.equal(group.name, "Mesa 1")
    const groups = await listGroups()
    assert.equal(groups.length, 1)
    assert.deepEqual(
      groups[0].members.map((m) => m.personId).sort(),
      ["juan.perez", "maria.gomez"],
    )
    assert.equal(groups[0].ownerUsername, "alice")
  })

  it("rejects an empty name, a member-less group and a nonexistent person", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")

    await assert.rejects(() => createGroupForUser("user-a", { name: "   ", personIds: ["juan.perez"] }), /nombre del grupo es obligatorio/)
    await assert.rejects(() => createGroupForUser("user-a", { name: "Mesa 1", personIds: [] }), /Elegí al menos una persona/)
    await assert.rejects(() => createGroupForUser("user-a", { name: "Mesa 1", personIds: ["fantasma"] }), /La persona fantasma no existe/)
  })

  it("rejects a duplicate name for the same owner but allows it across owners", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")

    await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })
    await assert.rejects(() => createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez"] }), /Ya existe un grupo con ese nombre/)

    const b = await createGroupForUser("user-b", { name: "Mesa 1", personIds: ["juan.perez"] })
    assert.equal(b.name, "Mesa 1")
  })

  it("updateGroupForUser renames and replaces members; deleteGroupForUser leaves assignments intact", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("carlos.diaz", "Carlos Diaz")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })

    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez", "maria.gomez"] })
    // Assignments created BEFORE the group changes/deletion.
    const { assigned } = await assignMany([
      { taskId: "task-1", personId: "juan.perez", assignDate: "2026-08-25", assignedBy: "user-a", linkSnapshot: "https://x" },
      { taskId: "task-1", personId: "maria.gomez", assignDate: "2026-08-25", assignedBy: "user-a", linkSnapshot: "https://x" },
    ])
    assert.equal(assigned, 2)

    await updateGroupForUser(group.id, { name: "Mesa 2", personIds: ["carlos.diaz"] })
    const updated = await listGroups()
    assert.equal(updated[0].name, "Mesa 2")
    assert.deepEqual(updated[0].members.map((m) => m.personId), ["carlos.diaz"])

    assert.equal(await deleteGroupForUser(group.id), true)
    const remaining = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_assignments WHERE assign_date = '2026-08-25'" })
    assert.equal((remaining.rows[0] as unknown as { n: number }).n, 2)
  })

  it("resolveGroupPersonIds filters inactive members and errors when none remain active", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("carlos.diaz", "Carlos Diaz")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await seedMember("m2", "user-a", "maria.gomez", "active")
    await seedMember("m3", "user-a", "carlos.diaz", "recess")

    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez", "maria.gomez", "carlos.diaz"] })
    assert.deepEqual((await resolveGroupPersonIds(group.id)).sort(), ["juan.perez", "maria.gomez"])

    const allInactive = await createGroupForUser("user-a", { name: "Mesa 2", personIds: ["carlos.diaz"] })
    await assert.rejects(() => resolveGroupPersonIds(allInactive.id), /El grupo no tiene miembros activos/)
  })

  it("resolveGroupPersonIds resolves a foreign group (shared) and rejects a missing one", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("m1", "user-a", "juan.perez", "active")

    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })
    assert.deepEqual(await resolveGroupPersonIds(group.id), ["juan.perez"])
    await assert.rejects(() => resolveGroupPersonIds("grupo-fantasma"), /El grupo no existe/)
  })
})

describe("task-groups core — supervisor-only guard", () => {
  it("rejects a PM on create/update/delete with zero persistence", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-pm", "pmcarlos", "pm")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("m1", "user-a", "juan.perez", "active")

    const created = await createGroupCore("user-pm", { name: "Mesa PM", personIds: ["juan.perez"] })
    assert.equal(created.ok, false)
    assert.equal("error" in created && created.error, "Solo los supervisores pueden administrar grupos.")

    const updated = await updateGroupCore("user-pm", "grupo-fantasma", { name: "Robado" })
    assert.equal(updated.ok, false)

    const deleted = await deleteGroupCore("user-pm", "grupo-fantasma")
    assert.equal(deleted.ok, false)

    const rows = await db.execute("SELECT COUNT(*) AS n FROM task_groups")
    assert.equal((rows.rows[0] as unknown as { n: number }).n, 0)
  })

  it("lets a supervisor create, rename and delete a group through the core", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("m1", "user-a", "juan.perez", "active")

    const created = await createGroupCore("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })
    assert.equal(created.ok, true)
    if (!created.ok) return
    assert.equal(created.data.members.length, 1)

    const renamed = await updateGroupCore("user-a", created.data.id, { name: "Mesa 2" })
    assert.equal(renamed.ok, true)

    const deleted = await deleteGroupCore("user-a", created.data.id)
    assert.equal(deleted.ok, true)

    const rows = await db.execute("SELECT COUNT(*) AS n FROM task_groups")
    assert.equal((rows.rows[0] as unknown as { n: number }).n, 0)
  })

  it("lets supervisor B rename and delete supervisor A's group through the core", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("m1", "user-a", "juan.perez", "active")

    const created = await createGroupCore("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })
    assert.equal(created.ok, true)
    if (!created.ok) return

    const renamed = await updateGroupCore("user-b", created.data.id, { name: "Mesa compartida" })
    assert.equal(renamed.ok, true)
    assert.equal((await getGroupById(created.data.id))?.name, "Mesa compartida")

    const deleted = await deleteGroupCore("user-b", created.data.id)
    assert.equal(deleted.ok, true)
    assert.equal(await getGroupById(created.data.id), undefined)
  })
})

describe("assignTasks with groupId (design D10)", () => {
  it("assigns the group's ACTIVE personIds, ignoring inactive members", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("carlos.diaz", "Carlos Diaz")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await seedMember("m2", "user-a", "maria.gomez", "active")
    await seedMember("m3", "user-a", "carlos.diaz", "recess")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })
    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez", "maria.gomez", "carlos.diaz"] })

    const result = await assignTasks("user-a", { taskIds: ["task-1"], personIds: [], assignDate: "2026-08-25", groupId: group.id })

    assert.deepEqual(result, { assigned: 2, skipped: 0 })
    const rows = await db.execute({
      sql: "SELECT person_id AS personId FROM task_assignments WHERE task_id = 'task-1' AND assign_date = '2026-08-25' ORDER BY person_id",
    })
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { personId: string }).personId),
      ["juan.perez", "maria.gomez"],
    )
  })

  it("re-assigning the same group the same day does not duplicate", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })
    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })

    const first = await assignTasks("user-a", { taskIds: ["task-1"], personIds: [], assignDate: "2026-08-25", groupId: group.id })
    const second = await assignTasks("user-a", { taskIds: ["task-1"], personIds: [], assignDate: "2026-08-25", groupId: group.id })

    assert.deepEqual(first, { assigned: 1, skipped: 0 })
    assert.deepEqual(second, { assigned: 0, skipped: 1 })
    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_assignments WHERE task_id = 'task-1' AND assign_date = '2026-08-25'" })
    assert.equal((rows.rows[0] as unknown as { n: number }).n, 1)
  })

  it("assigns only the explicitly selected subset when personIds are provided with groupId", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedPerson("pedro.lopez", "Pedro Lopez")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await seedMember("m2", "user-a", "maria.gomez", "active")
    await seedMember("m3", "user-a", "pedro.lopez", "active")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })
    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez", "maria.gomez", "pedro.lopez"] })

    const result = await assignTasks("user-a", { taskIds: ["task-1"], personIds: ["maria.gomez"], assignDate: "2026-08-25", groupId: group.id })

    assert.deepEqual(result, { assigned: 1, skipped: 0 })
    const rows = await db.execute({
      sql: "SELECT person_id AS personId FROM task_assignments WHERE task_id = 'task-1' AND assign_date = '2026-08-25' ORDER BY person_id",
    })
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { personId: string }).personId),
      ["maria.gomez"],
    )
  })

  it("ignores selected ids that are not active group members", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("carlos.diaz", "Carlos Diaz")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await seedMember("m2", "user-a", "carlos.diaz", "recess")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })
    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez", "carlos.diaz"] })

    const result = await assignTasks("user-a", {
      taskIds: ["task-1"],
      personIds: ["juan.perez", "carlos.diaz", "nadie.fantasma"],
      assignDate: "2026-08-25",
      groupId: group.id,
    })

    assert.deepEqual(result, { assigned: 1, skipped: 0 })
    const rows = await db.execute({
      sql: "SELECT person_id AS personId FROM task_assignments WHERE task_id = 'task-1' AND assign_date = '2026-08-25' ORDER BY person_id",
    })
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { personId: string }).personId),
      ["juan.perez"],
    )
  })

  it("assigns by another owner's group — groups are shared for assignment", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })
    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })

    const result = await assignTasks("user-b", { taskIds: ["task-1"], personIds: [], assignDate: "2026-08-25", groupId: group.id })
    assert.deepEqual(result, { assigned: 1, skipped: 0 })
    const rows = await db.execute({
      sql: "SELECT assigned_by AS assignedBy FROM task_assignments WHERE task_id = 'task-1' AND assign_date = '2026-08-25'",
    })
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { assignedBy: string }).assignedBy),
      ["user-b"],
    )
  })
})

describe("shared editing — any supervisor can rename / set-members / delete any group", () => {
  it("supervisor B CAN rename, replace members and delete supervisor A's group; assignment from foreign groups still works", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("maria.gomez", "Maria Gomez")
    await seedMember("m1", "user-a", "juan.perez", "active")
    await seedMember("m2", "user-a", "maria.gomez", "active")
    await db.execute({
      sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
      args: ["task-1", "Llamar clientes", "https://x", "user-a", new Date().toISOString(), new Date().toISOString()],
    })
    const group = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez", "maria.gomez"] })

    // Cross-supervisor rename + member replacement succeed.
    await updateGroupForUser(group.id, { name: "Mesa compartida" })
    assert.equal((await getGroupById(group.id))?.name, "Mesa compartida")
    await updateGroupForUser(group.id, { personIds: ["juan.perez"] })
    assert.deepEqual((await getGroupById(group.id))?.members.map((m) => m.personId), ["juan.perez"])

    // Assignment from the foreign group works for the non-owner
    // (empty selection = whole group, subset = intersection).
    assert.deepEqual(await resolveGroupPersonIds(group.id), ["juan.perez"])
    const result = await assignTasks("user-b", {
      taskIds: ["task-1"],
      personIds: [],
      assignDate: "2026-08-25",
      groupId: group.id,
    })
    assert.deepEqual(result, { assigned: 1, skipped: 0 })

    // Cross-supervisor delete succeeds and leaves assignments intact.
    assert.equal(await deleteGroupForUser(group.id), true)
    assert.equal(await getGroupById(group.id), undefined)
    const remaining = await db.execute({ sql: "SELECT COUNT(*) AS n FROM task_assignments WHERE assign_date = '2026-08-25'" })
    assert.equal((remaining.rows[0] as unknown as { n: number }).n, 1)
  })

  it("rename conflicts are scoped to the group's owner namespace (UNIQUE(owner_user_id, name))", async () => {
    await seedUser("user-a", "alice")
    await seedUser("user-b", "bob")
    await seedPerson("juan.perez", "Juan Perez")

    const mesa1 = await createGroupForUser("user-a", { name: "Mesa 1", personIds: ["juan.perez"] })
    const mesa2 = await createGroupForUser("user-a", { name: "Mesa 2", personIds: ["juan.perez"] })

    // Renaming A's "Mesa 2" to A's existing "Mesa 1" fails — even when the
    // editor is supervisor B (conflict is in A's namespace, not B's).
    await assert.rejects(() => updateGroupForUser(mesa2.id, { name: "Mesa 1" }), /Ya existe un grupo con ese nombre/)
    assert.equal((await getGroupById(mesa2.id))?.name, "Mesa 2")

    // Same name across owners stays allowed: B owns "Tablero", so renaming
    // A's group to "Tablero" succeeds (different owner_user_id, no conflict).
    await createGroupForUser("user-b", { name: "Tablero", personIds: ["juan.perez"] })
    await updateGroupForUser(mesa1.id, { name: "Tablero" })
    assert.equal((await getGroupById(mesa1.id))?.name, "Tablero")
  })

  it("updating or deleting a missing group fails with 'no existe'", async () => {
    await seedUser("user-a", "alice")
    await assert.rejects(() => updateGroupForUser("grupo-fantasma", { name: "X" }), /El grupo no existe/)
    assert.equal(await deleteGroupForUser("grupo-fantasma"), false)
  })
})