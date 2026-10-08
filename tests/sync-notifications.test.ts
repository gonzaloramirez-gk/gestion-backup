/**
 * Sync wiring para notificaciones — spec auto-notifications (Fase 1).
 *
 * Cubre syncTaskSheet: una task sin sheetUrl notifica sync-error en la
 * transición (creador + PM) y relanza el error original sin taparlo; un
 * segundo fallo ya en estado error no re-notifica.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { syncTaskSheet } from "@/lib/services/task-sheets"
import { insertTask } from "@/lib/db/repos/tasks"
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

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

async function notifTypes(): Promise<string[]> {
  const rows = await db.execute({ sql: "SELECT type FROM notifications ORDER BY created_at ASC" })
  return (rows.rows as unknown as Array<{ type: string }>).map((r) => r.type)
}

describe("syncTaskSheet wiring — sync-error en la transición", () => {
  it("task sin sheetUrl → notifica sync-error y relanza el error (no lo tapa)", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })

    await assert.rejects(() => syncTaskSheet(task.id), /no tiene una hoja vinculada/)

    assert.deepEqual(await notifTypes(), ["sync-error", "sync-error"])
    const rows = (await db.execute({ sql: "SELECT recipient_user_id, recipient_role FROM notifications ORDER BY created_at ASC" })).rows as unknown as Array<{ recipient_user_id: string | null; recipient_role: string | null }>
    assert.equal(rows[0].recipient_user_id, "user-m6")
    assert.equal(rows[1].recipient_role, "pm")
  })

  it("segundo fallo en estado error → no re-notifica", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })

    await assert.rejects(() => syncTaskSheet(task.id), /no tiene una hoja vinculada/)
    await assert.rejects(() => syncTaskSheet(task.id), /no tiene una hoja vinculada/)

    assert.equal(await countNotifications(), 2)
  })

  it("tolerateError → warning en vez de relanzar (no bloquea el guardado de la tarea)", async () => {
    await seedUser("user-m6", "m6", null)
    const task = await insertTask("user-m6", { title: "T1" })

    // Mismo fallo que el primer test, pero con tolerateError: no tira.
    const summary = await syncTaskSheet(task.id, { tolerateError: true })

    assert.equal(summary.taskId, task.id)
    assert.equal(summary.countedRows, 0)
    assert.match(String(summary.warning), /no tiene una hoja vinculada/)
    // El error igual quedó persistido para que la UI lo muestre.
    const row = await db.execute({ sql: "SELECT last_sync_error FROM tasks WHERE id = ?", args: [task.id] })
    assert.ok(String((row.rows[0] as unknown as { last_sync_error: string | null }).last_sync_error).length > 0)
  })
})
