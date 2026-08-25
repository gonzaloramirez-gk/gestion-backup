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