/**
 * Notifications data layer — spec auto-notifications (Fase 1).
 *
 * Cubre: CHECK exactamente-uno de destinatario (migración 033) y repo
 * idempotente (`insertIdempotent` dedupe, `listUnread` orden/ownership,
 * `markRead`/`markAllRead` solo propias).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  insertIdempotent,
  listUnread as listUnreadRepo,
  markAllRead as markAllReadRepo,
  markRead as markReadRepo,
} from "@/lib/db/repos/notifications"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

describe("migración 033 — CHECK exactamente-uno de destinatario", () => {
  it("rechaza una notif con AMBOS recipient_user_id y recipient_role seteados", async () => {
    await seedUser("user-x", "x")
    await assert.rejects(() =>
      db.execute({
        sql: `INSERT INTO notifications (id, recipient_user_id, recipient_role, type, severity, metadata, unique_key, read_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        args: ["n1", "user-x", "supervisor", "gap", "warning", "{}", "k1", new Date().toISOString()],
      }),
    )
  })

  it("rechaza una notif con NINGÚN destinatario seteado", async () => {
    await assert.rejects(() =>
      db.execute({
        sql: `INSERT INTO notifications (id, recipient_user_id, recipient_role, type, severity, metadata, unique_key, read_at, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        args: ["n2", null, null, "gap", "warning", "{}", "k2", new Date().toISOString()],
      }),
    )
  })
})

describe("repo notifications — INSERT idempotente + ownership", () => {
  it("dedupe: reinsertar el mismo unique_key es un no-op sin error", async () => {
    const input = { recipientUserId: "user-gonza", recipientRole: null as null, type: "gap" as const, severity: "warning" as const, metadata: {}, uniqueKey: "gap:1:m:d:from" }
    await insertIdempotent(input)
    await insertIdempotent(input)
    await insertIdempotent(input)
    assert.equal(await countNotifications(), 1)
  })

  it("listUnread devuelve solo las propias, nuevas primero (created_at DESC)", async () => {
    // Insert directo con created_at explícito para probar el orden.
    for (const [i, at] of ["2026-08-01T10:00:00.000Z", "2026-08-03T10:00:00.000Z", "2026-08-02T10:00:00.000Z"].entries()) {
      await db.execute({
        sql: `INSERT INTO notifications (id, recipient_user_id, recipient_role, type, severity, metadata, unique_key, read_at, created_at)
              VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
        args: [`n-${i}`, "user-gonza", "gap", "warning", "{}", `key-${i}`, at],
      })
    }
    // Una notif ajena (otro usuario) no debe aparecer.
    await seedUser("user-other", "other")
    await db.execute({
      sql: `INSERT INTO notifications (id, recipient_user_id, recipient_role, type, severity, metadata, unique_key, read_at, created_at)
            VALUES (?, ?, NULL, ?, ?, ?, ?, NULL, ?)`,
      args: ["n-other", "user-other", "gap", "warning", "{}", "key-other", "2026-08-04T10:00:00.000Z"],
    })

    const unread = await listUnreadRepo("user-gonza", "supervisor")
    assert.equal(unread.length, 3)
    assert.equal(unread[0].uniqueKey, "key-1") // 08-03 (más nueva primero)
    assert.equal(unread[2].uniqueKey, "key-0") // 08-01
  })

  it("entrega por rol: un sup ve las notifs role-supervisor sin fila duplicada por usuario", async () => {
    await insertIdempotent({ recipientUserId: null, recipientRole: "supervisor", type: "late-login", severity: "warning", metadata: {}, uniqueKey: "k:role:supervisor" })
    await insertIdempotent({ recipientUserId: null, recipientRole: "pm", type: "late-login", severity: "warning", metadata: {}, uniqueKey: "k:role:pm" })

    const unread = await listUnreadRepo("user-gonza", "supervisor")
    assert.equal(unread.length, 1)
    assert.equal(unread[0].recipientRole, "supervisor")
  })

  it("markRead sobre una notif AJENA no la cambia (ownership)", async () => {
    await seedUser("user-a", "a")
    await seedUser("user-b", "b")
    await insertIdempotent({ recipientUserId: "user-a", recipientRole: null, type: "gap", severity: "warning", metadata: {}, uniqueKey: "k-a" })
    const notif = (await listUnreadRepo("user-a", "supervisor"))[0]

    const changed = await markReadRepo(notif.id, "user-b", "supervisor")
    assert.equal(changed, false)
    assert.equal((await listUnreadRepo("user-a", "supervisor")).length, 1)
    assert.equal((await listUnreadRepo("user-b", "supervisor")).length, 0)
  })

  it("markRead marca una notif propia recibida por rol", async () => {
    await insertIdempotent({ recipientUserId: null, recipientRole: "supervisor", type: "unmatched", severity: "info", metadata: {}, uniqueKey: "k-role" })
    const notif = (await listUnreadRepo("user-gonza", "supervisor"))[0]

    const changed = await markReadRepo(notif.id, "user-gonza", "supervisor")
    assert.equal(changed, true)
    assert.equal((await listUnreadRepo("user-gonza", "supervisor")).length, 0)
  })

  it("markAllRead marca todas las propias (usuario y rol)", async () => {
    await insertIdempotent({ recipientUserId: "user-gonza", recipientRole: null, type: "gap", severity: "warning", metadata: {}, uniqueKey: "k-user" })
    await insertIdempotent({ recipientUserId: null, recipientRole: "supervisor", type: "unmatched", severity: "info", metadata: {}, uniqueKey: "k-role" })

    const changed = await markAllReadRepo("user-gonza", "supervisor")
    assert.equal(changed, 2)
    assert.equal((await listUnreadRepo("user-gonza", "supervisor")).length, 0)
  })
})
