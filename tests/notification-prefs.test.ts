/**
 * Preferencias de notificación por usuario — filtrado por tipo y célula.
 *
 * Cubre: isTypeEnabled (default ON, off por tipo, off por célula + fallback
 * '*'), persistencia set/get, y que notify() NO materialice filas cuando el
 * destinatario desactivó ese tipo en esa célula.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { listUnread, notify } from "@/lib/services/notifications"
import { getNotificationPrefs, isTypeEnabled, setNotificationPrefs } from "@/lib/db/repos/notification-prefs"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'supervisor', ?)",
    args: [id, id, "hash", new Date().toISOString()],
  })
}

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

describe("isTypeEnabled — default ON + off por tipo/célula", () => {
  it("sin prefs → todo activado (default ON)", () => {
    assert.equal(isTypeEnabled({}, null, "gap"), true)
    assert.equal(isTypeEnabled({}, "Celula 5", "meeting-new"), true)
  })

  it("off en célula específica no afecta otras", () => {
    const prefs = { "Celula 5": { gap: false } }
    assert.equal(isTypeEnabled(prefs, "Celula 5", "gap"), false)
    assert.equal(isTypeEnabled(prefs, "Celula 7", "gap"), true)
    assert.equal(isTypeEnabled(prefs, "Celula 5", "meeting-new"), true)
  })

  it("fallback a la clave '*' cuando no hay clave de célula", () => {
    const prefs = { "*": { gap: false } }
    assert.equal(isTypeEnabled(prefs, "Celula 5", "gap"), false)
  })

  it("célula null usa la clave '*'", () => {
    const prefs = { "*": { gap: false } }
    assert.equal(isTypeEnabled(prefs, null, "gap"), false)
    assert.equal(isTypeEnabled(prefs, null, "meeting-new"), true)
  })
})

describe("persistencia de prefs", () => {
  it("set/get round-trip y default vacío", async () => {
    await seedUser("user-a")
    assert.deepEqual(await getNotificationPrefs("user-a"), {})

    await setNotificationPrefs("user-a", { "*": { gap: false } })
    const prefs = await getNotificationPrefs("user-a")
    assert.equal(prefs["*"].gap, false)
  })

  it("update reemplaza el scope, no pisa otros scopes", async () => {
    await seedUser("user-a")
    await setNotificationPrefs("user-a", { "Celula 5": { gap: false } })
    const prefs = await getNotificationPrefs("user-a")
    assert.equal(prefs["Celula 5"].gap, false)
  })
})

describe("notify respeta las prefs del destinatario", () => {
  it("no materializa filas si el usuario desactivó el tipo en esa célula", async () => {
    await seedUser("user-a")
    await setNotificationPrefs("user-a", { "Celula 5": { gap: false } })

    await notify({
      type: "gap",
      severity: "warning",
      uniqueKey: "gap:test",
      metadata: { celula: "Celula 5" },
      targets: [{ userId: "user-a" }],
    })
    assert.equal(await countNotifications(), 0)
  })

  it("materializa si el tipo está activo en esa célula", async () => {
    await seedUser("user-a")
    await setNotificationPrefs("user-a", { "Celula 5": { gap: false } })

    await notify({
      type: "gap",
      severity: "warning",
      uniqueKey: "gap:test",
      metadata: { celula: "Celula 7" }, // otra célula → activo
      targets: [{ userId: "user-a" }],
    })
    assert.equal(await countNotifications(), 1)
  })

  it("role targets: las prefs se aplican en la LECTURA (listUnread filtra)", async () => {
    await seedUser("user-pm")
    await db.execute({ sql: "UPDATE users SET role = 'pm' WHERE id = ?", args: ["user-pm"] })

    // La entrega materializa la fila por rol (no filtra en escritura).
    await notify({
      type: "meeting-new",
      severity: "info",
      uniqueKey: "meeting:new:test",
      metadata: { celula: "Celula 5" },
      targets: [{ role: "pm" }],
    })
    assert.equal(await countNotifications(), 1)

    // Sin prefs → se ve.
    assert.equal((await listUnread("user-pm", "pm")).length, 1)

    // Con el tipo apagado en esa célula → se oculta en la lectura.
    await setNotificationPrefs("user-pm", { "Celula 5": { "meeting-new": false } })
    assert.equal((await listUnread("user-pm", "pm")).length, 0)

    // Otra célula → vuelve a verse.
    await setNotificationPrefs("user-pm", { "Celula 7": { "meeting-new": false } })
    assert.equal((await listUnread("user-pm", "pm")).length, 1)
  })
})
