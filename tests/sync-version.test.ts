/**
 * getDataVersion — versión combinada del SyncWatcher vivo
 * (lib/db/repos/tasks.ts): cubre el sync de planillas Y las entregas
 * Supabase del worker de la VPS en una sola query barata.
 *
 * Patrón tests/tasks-central.test.ts (node:test + temp-file libsql vía
 * tests/helpers/db.ts).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { getDataVersion, getSyncStatus, insertTask, setTaskLastSyncedAt, updateTaskById } from "@/lib/db/repos/tasks"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: ["user-a", "alice", "hash", new Date().toISOString()],
  })
}

const SCHEMA = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"

async function seedDelivery(eventId: number, submittedAt: string): Promise<void> {
  await upsertInitiative({ schemaId: SCHEMA, name: "Search 1P Legacy" })
  await upsertDelivery({
    eventId,
    schemaId: SCHEMA,
    taskId: "task-1",
    rpcUsername: "juan.munoz",
    submittedAt,
    durationSeconds: 10,
  })
}

describe("getDataVersion (versión combinada sheets + supabase)", () => {
  it("es estable entre llamadas sin cambios", async () => {
    await seedUser()
    const task = await insertTask("user-a", { title: "T1" })
    await setTaskLastSyncedAt(task.id, "2026-08-10T12:00:00.000Z")
    await seedDelivery(1, "2026-09-03 16:08:48+00")

    assert.equal(await getDataVersion(), await getDataVersion())
  })

  it("mantiene la versión semántica estable al avanzar solo last_synced_at", async () => {
    await seedUser()
    const task = await insertTask("user-a", { title: "T1" })

    const before = await getDataVersion()
    const stamp = "2026-08-10T12:00:00.000Z"
    await setTaskLastSyncedAt(task.id, stamp)

    assert.equal(await getDataVersion(), before)
    const status = await getSyncStatus()
    assert.equal(status.lastSyncedAt, stamp)
    assert.deepEqual(status.taskSyncs, [{ taskId: task.id, lastSyncedAt: stamp }])
  })

  it("cambia cuando cambian inputs visibles/configurables de una tarea", async () => {
    await seedUser()
    const task = await insertTask("user-a", { title: "T1" })
    const before = await getDataVersion()

    await updateTaskById(task.id, { title: "T2" })

    assert.notEqual(await getDataVersion(), before)
  })

  it("cambia cuando llega una entrega Supabase (sin tocar planillas)", async () => {
    await seedUser()
    const task = await insertTask("user-a", { title: "T1" })
    await setTaskLastSyncedAt(task.id, "2026-08-10T12:00:00.000Z")

    const before = await getDataVersion()
    await seedDelivery(132331, "2026-09-03 16:08:48+00")

    assert.notEqual(await getDataVersion(), before)
  })

  it("cambia ante un backfill con submitted_at viejo (el MAX(rowid) lo delata)", async () => {
    await seedDelivery(1, "2026-09-03 16:08:48+00")

    const before = await getDataVersion()
    // Backfill de una entrega vieja: no mueve el MAX(submitted_at) pero sí
    // el MAX(rowid) — toda fila nueva avanza el watermark en O(1).
    await seedDelivery(2, "2026-08-01 10:00:00+00")

    assert.notEqual(await getDataVersion(), before)
  })
})
