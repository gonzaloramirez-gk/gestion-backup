/**
 * Notify service — spec auto-notifications (Fase 1).
 *
 * Cubre: materialización UNA fila por target con unique_key sufijado por
 * audiencia, idempotencia (re-intento no duplica) y kill-switch
 * (NOTIFICATIONS_ENABLED=false → cero escrituras).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { notify, type NotificationInput } from "@/lib/services/notifications"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function countNotifications(): Promise<number> {
  const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM notifications" })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

async function allNotifications(): Promise<Array<{ type: string; recipient_user_id: string | null; recipient_role: string | null; unique_key: string; read_at: string | null }>> {
  const rows = await db.execute({
    sql: "SELECT type, recipient_user_id, recipient_role, unique_key, read_at FROM notifications ORDER BY created_at ASC",
  })
  return rows.rows as unknown as Array<{ type: string; recipient_user_id: string | null; recipient_role: string | null; unique_key: string; read_at: string | null }>
}

/** Restaura NOTIFICATIONS_ENABLED después de cada manipulación. */
async function withFlag(value: string | null, fn: () => Promise<void>): Promise<void> {
  const prev = process.env.NOTIFICATIONS_ENABLED
  if (value === null) delete process.env.NOTIFICATIONS_ENABLED
  else process.env.NOTIFICATIONS_ENABLED = value
  try {
    await fn()
  } finally {
    if (prev === undefined) delete process.env.NOTIFICATIONS_ENABLED
    else process.env.NOTIFICATIONS_ENABLED = prev
  }
}

describe("servicio notify — materialización por target + flag", () => {
  it("materializa UNA fila por target con unique_key sufijado por audiencia", async () => {
    await notify({
      type: "gap",
      severity: "warning",
      uniqueKey: "gap:t:m:d:from",
      metadata: { seconds: 2400 },
      targets: [{ userId: "user-gonza" }, { role: "pm" }],
    })

    const all = await allNotifications()
    assert.equal(all.length, 2)
    assert.equal(all[0].unique_key, "gap:t:m:d:from:user:user-gonza")
    assert.equal(all[0].recipient_user_id, "user-gonza")
    assert.equal(all[1].unique_key, "gap:t:m:d:from:role:pm")
    assert.equal(all[1].recipient_role, "pm")
  })

  it("re-intento de la misma señal no duplica (idempotencia por unique_key)", async () => {
    const input: NotificationInput = {
      type: "gap",
      severity: "warning",
      uniqueKey: "gap:t:m:d:from",
      metadata: {},
      targets: [{ userId: "user-gonza" }, { role: "pm" }],
    }
    await notify(input)
    await notify(input)
    assert.equal(await countNotifications(), 2)
  })

  it("NOTIFICATIONS_ENABLED=false → cero escrituras (kill-switch)", async () => {
    await withFlag("false", async () => {
      await notify({
        type: "gap",
        severity: "warning",
        uniqueKey: "gap:t:m:d:from",
        metadata: {},
        targets: [{ userId: "user-gonza" }, { role: "pm" }],
      })
    })
    assert.equal(await countNotifications(), 0)
  })
})
