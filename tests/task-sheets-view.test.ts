/**
 * Resolución GLOBAL de nombres en las vistas de planilla — task 2.6.
 * getTaskSheetView / getTaskSheetMembers / getTaskGoalView resuelven
 * member→person sin filtro de tenant: los miembros de otras células ya no
 * aparecen como "Miembro eliminado"; el fallback queda solo para links
 * huérfanos. La vista del PM expone la célula de cada miembro.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertTaskGoal, replaceTaskSheetMembers, upsertDayStat } from "@/lib/db/repos/task-sheets"
import { getTaskGoalView, getTaskSheetMembers, getTaskSheetView } from "@/lib/services/task-sheets"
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

const SHEET_URL = "https://docs.google.com/spreadsheets/d/view-test-1/edit?gid=0"

async function seedTaskWithCrossCellLinks(): Promise<{ taskId: string; m6MemberId: string; shippingMemberId: string }> {
  await seedUser("user-m6", "m6", "M6")
  await seedUser("user-shipping", "shipping", "Shipping")
  const m6Member = await insertMember("user-m6", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  const shippingMember = await insertMember("user-shipping", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  const task = await insertTask("user-m6", { title: "T1", sheetUrl: SHEET_URL })
  await replaceTaskSheetMembers(task.id, [
    { memberId: m6Member.id, sheetUser: "juan.perez" },
    { memberId: shippingMember.id, sheetUser: "maria.gomez" },
  ])
  await upsertDayStat(task.id, m6Member.id, "2026-08-10", "done", 5)
  await upsertDayStat(task.id, shippingMember.id, "2026-08-10", "done", 3)
  return { taskId: task.id, m6MemberId: m6Member.id, shippingMemberId: shippingMember.id }
}

const pmViewer = { id: "user-admin", role: "pm" as const }

describe("getTaskSheetView", () => {
  it("resolves cross-celula member names (no 'Miembro eliminado')", async () => {
    const { taskId } = await seedTaskWithCrossCellLinks()

    const view = await getTaskSheetView(pmViewer, taskId)

    assert.equal(view.members.length, 2)
    const names = view.members.map((m) => m.memberName).sort()
    assert.deepEqual(names, ["Juan Perez", "Maria Gomez"])
    assert.ok(!names.includes("Miembro eliminado"))
    // Stats de ambas células presentes (keyed por member_id).
    assert.equal(view.stats.get(view.members[0].memberId)?.get("2026-08-10")?.done, 5)
    assert.equal(view.stats.get(view.members[1].memberId)?.get("2026-08-10")?.done, 3)
  })

  it("prefers people.display_name over members.name", async () => {
    const { taskId } = await seedTaskWithCrossCellLinks()
    await db.execute({
      sql: "UPDATE people SET display_name = ? WHERE id = 'juan.perez'",
      args: ["Juan Pérez (M6)"],
    })

    const view = await getTaskSheetView(pmViewer, taskId)

    const juan = view.members.find((m) => m.sheetUser === "juan.perez")
    assert.equal(juan?.memberName, "Juan Pérez (M6)")
  })

  it("falls back to 'Miembro eliminado' only when the member row is gone", async () => {
    const { taskId } = await seedTaskWithCrossCellLinks()
    await db.execute({
      sql: "INSERT INTO task_sheet_members (task_id, member_id, sheet_user) VALUES (?, ?, ?)",
      args: [taskId, "member-ghost", "ghost"],
    })

    const view = await getTaskSheetView(pmViewer, taskId)

    const ghost = view.members.find((m) => m.sheetUser === "ghost")
    assert.equal(ghost?.memberName, "Miembro eliminado")
    // Los miembros reales siguen resueltos.
    assert.equal(view.members.filter((m) => m.memberName === "Miembro eliminado").length, 1)
  })

  it("exposes the owner celula of every member (PM celula filter)", async () => {
    const { taskId } = await seedTaskWithCrossCellLinks()

    const view = await getTaskSheetView(pmViewer, taskId)

    const byCelula = new Map(view.members.map((m) => [m.celula, m.memberName]))
    assert.equal(byCelula.get("M6"), "Juan Perez")
    assert.equal(byCelula.get("Shipping"), "Maria Gomez")
  })

  it("shows a supervisor ONLY their own roster, with its stats", async () => {
    const { taskId, m6MemberId, shippingMemberId } = await seedTaskWithCrossCellLinks()

    const view = await getTaskSheetView({ id: "user-m6", role: "supervisor" }, taskId)

    assert.equal(view.members.length, 1)
    assert.equal(view.members[0].memberId, m6MemberId)
    assert.equal(view.members[0].memberName, "Juan Perez")
    assert.equal(view.members[0].celula, "M6")
    // Stats y gaps del otro celula no llegan al payload.
    assert.equal(view.stats.get(m6MemberId)?.get("2026-08-10")?.done, 5)
    assert.equal(view.stats.get(shippingMemberId), undefined)
  })

  it("keeps the whole page working for a supervisor with an empty roster", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-shipping", "shipping", "Shipping")
    // El creador es Shipping; el supervisor de M6 no tiene gente en la hoja.
    const shippingMember = await insertMember("user-shipping", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-shipping", { title: "T1", sheetUrl: SHEET_URL })
    await replaceTaskSheetMembers(task.id, [{ memberId: shippingMember.id, sheetUser: "maria.gomez" }])

    const view = await getTaskSheetView({ id: "user-m6", role: "supervisor" }, task.id)

    assert.equal(view.members.length, 0)
    assert.equal(view.stats.size, 0)
  })

  it("push-only: una tarea SIN sheetUrl devuelve su vista en vez de tirar", async () => {
    await seedUser("user-push", "push", "IgnaWeb")
    const member = await insertMember("user-push", {
      name: "Ana Push",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    // Sin sheetUrl a propósito: es el caso push-only (hoja privada empujada
    // por Apps Script, sin URL vinculada). Antes de este fix, la vista tiraba
    // "La tarea no tiene hoja vinculada".
    const task = await insertTask("user-push", { title: "IgnaWeb" })
    await replaceTaskSheetMembers(task.id, [{ memberId: member.id, sheetUser: "ana.push" }])
    await upsertDayStat(task.id, member.id, "2026-10-08", "done", 4)

    const view = await getTaskSheetView(pmViewer, task.id)

    assert.equal(view.task.id, task.id)
    assert.equal(view.members.length, 1)
    assert.equal(view.members[0].memberName, "Ana Push")
    assert.equal(view.stats.get(member.id)?.get("2026-10-08")?.done, 4)
  })
})

describe("getTaskSheetMembers / getTaskGoalView", () => {
  it("resolves names globally in the goal-member picker", async () => {
    const { taskId, shippingMemberId } = await seedTaskWithCrossCellLinks()

    const members = await getTaskSheetMembers(taskId)

    assert.equal(members.length, 2)
    assert.ok(members.every((m) => m.memberName !== "Miembro eliminado"))
    assert.ok(members.some((m) => m.memberId === shippingMemberId && m.memberName === "Maria Gomez"))
  })

  it("resolves names globally in the goal view", async () => {
    const { taskId } = await seedTaskWithCrossCellLinks()
    const goal = await insertTaskGoal("user-m6", { taskId, name: "Meta diaria", target: 10, type: "daily" })

    const view = await getTaskGoalView(goal)

    assert.equal(view.rows.length, 2)
    assert.ok(view.rows.every((row) => row.memberName !== "Miembro eliminado"))
    assert.deepEqual(
      view.rows.map((r) => r.memberName).sort(),
      ["Juan Perez", "Maria Gomez"],
    )
    assert.equal(view.rows.find((r) => r.memberName === "Maria Gomez")?.done, 3)
  })
})
