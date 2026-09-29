import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client, InStatement } from "@libsql/client"

import {
  deleteInitiative,
  listDeliveriesByRange,
  listDeliveriesByRangeAndSchema,
  recomputeDeliveryDaily,
  repairDirtyDeliveryProjection,
  upsertDeliveriesBatch,
  upsertDelivery,
  upsertInitiative,
} from "@/lib/db/repos/initiatives"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { resetDb, testDb } from "./helpers/db"

let db: Client
const DAY = "2026-09-24"

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function rawRows(from: string, to: string): Promise<InitiativeDeliveryRow[]> {
  const result = await db.execute({
    sql: `SELECT d.*, i.name AS initiative_name
          FROM initiative_deliveries d LEFT JOIN initiatives i ON i.schema_id = d.schema_id
          WHERE d.art_date >= ? AND d.art_date <= ?
          ORDER BY d.submitted_at`,
    args: [from, to],
  })
  return result.rows.map((row) => Object.fromEntries(Object.entries(row).map(([key, value]) =>
    [key, typeof value === "bigint" ? Number(value) : value],
  )) as InitiativeDeliveryRow)
}

describe("lossless delivery projection", () => {
  it("reconstructs all raw fields across 256-event chunks and scopes", async () => {
    await upsertInitiative({ schemaId: "schema-a", name: "M6" })
    await upsertInitiative({ schemaId: "schema-b", name: "M7" })
    await upsertDeliveriesBatch(Array.from({ length: 259 }, (_, index) => ({
      eventId: index + 1,
      schemaId: "schema-a",
      taskId: `task-${index}`,
      rpcUserId: "rpc-ñ",
      rpcUsername: "Ñandú",
      rpcFullName: "Ñandú Test",
      taskType: "SEARCH",
      submittedAt: `2026-09-24T12:${String(Math.floor(index / 60)).padStart(2, "0")}:${String(index % 60).padStart(2, "0")}.000Z`,
      durationSeconds: index / 10,
      attemptNumber: index % 2 + 1,
      teamOwner: "CI",
      bu: "1P",
      track: "Priority",
      activity: "regular_search",
    })))
    await upsertDelivery({ eventId: 1, schemaId: "schema-b", taskId: "another",
      rpcUsername: "other", submittedAt: "2026-09-24T13:00:00.000Z", durationSeconds: 9 })

    const chunks = await db.execute("SELECT event_count, length(events_json) AS bytes FROM initiative_delivery_projection WHERE schema_id = 'schema-a' ORDER BY chunk_index")
    assert.deepEqual(chunks.rows.map((row) => Number(row.event_count)), [256, 3])
    assert.ok(chunks.rows.every((row) => Number(row.bytes) < 100_000))

    assert.deepEqual(await listDeliveriesByRange(DAY, DAY), await rawRows(DAY, DAY))
    assert.deepEqual(await listDeliveriesByRangeAndSchema(DAY, DAY, "schema-a"),
      (await rawRows(DAY, DAY)).filter((row) => row.schema_id === "schema-a"))
  })

  it("updates moved dates and removes projection on schema deletion", async () => {
    await upsertInitiative({ schemaId: "schema-a", name: "M6" })
    const input = { eventId: 3, schemaId: "schema-a", taskId: "t", rpcUsername: "u",
      submittedAt: "2026-09-24T12:00:00.000Z", durationSeconds: 10 }
    await upsertDelivery(input)
    await upsertDelivery({ ...input, submittedAt: "2026-09-25T12:00:00.000Z" })
    assert.deepEqual(await listDeliveriesByRange(DAY, "2026-09-25"),
      await rawRows(DAY, "2026-09-25"))
    assert.equal(Number((await db.execute("SELECT count(*) AS n FROM initiative_delivery_projection WHERE art_date = '2026-09-24'")).rows[0].n), 0)
    await deleteInitiative("schema-a")
    assert.equal(Number((await db.execute("SELECT count(*) AS n FROM initiative_delivery_projection")).rows[0].n), 0)
  })

  it("falls back to raw while refresh is dirty, then repairs without losing an event", async () => {
    await upsertInitiative({ schemaId: "schema-a", name: "M6" })
    await upsertDelivery({ eventId: 1, schemaId: "schema-a", taskId: "first",
      rpcUsername: "u", submittedAt: "2026-09-24T12:00:00.000Z", durationSeconds: 10 })
    // Simulate an interrupted sync AFTER the atomic raw+dirty batch, BEFORE
    // the aggregate/projection refresh. This is the only unsafe gap.
    await db.batch([
      { sql: `INSERT INTO initiative_deliveries
          (event_id,schema_id,task_id,rpc_username,submitted_at,art_date,duration_seconds,attempt_number)
          VALUES (2,'schema-a','second','u','2026-09-24T13:00:00.000Z',?,20,1)`, args: [DAY] },
      { sql: `INSERT INTO initiative_delivery_projection_dirty(schema_id,art_date,generation,dirty)
                VALUES ('schema-a',?,1,1)
                ON CONFLICT(schema_id,art_date) DO UPDATE SET generation=generation+1,dirty=1`, args: [DAY] },
    ], "write")
    assert.deepEqual(await listDeliveriesByRange(DAY, DAY), await rawRows(DAY, DAY))
    await repairDirtyDeliveryProjection("schema-a")
    assert.deepEqual(await listDeliveriesByRange(DAY, DAY), await rawRows(DAY, DAY))
    assert.equal(Number((await db.execute("SELECT count(*) AS n FROM initiative_delivery_projection_dirty WHERE dirty=1")).rows[0].n), 0)
  })

  it("keeps clean partitions projected when an archived unrelated partition is dirty", async () => {
    await upsertInitiative({ schemaId: "schema-a", name: "M6" })
    await upsertInitiative({ schemaId: "schema-b", name: "M7" })
    await upsertDelivery({ eventId: 1, schemaId: "schema-a", taskId: "clean-snapshot",
      rpcUsername: "u", submittedAt: "2026-09-24T12:00:00.000Z", durationSeconds: 10 })
    await upsertDelivery({ eventId: 1, schemaId: "schema-b", taskId: "dirty-archived",
      rpcUsername: "u", submittedAt: "2026-09-24T13:00:00.000Z", durationSeconds: 20 })
    await db.execute("UPDATE initiatives SET archived_at='2026-09-25T00:00:00Z' WHERE schema_id='schema-b'")
    // Model an independent raw mutation that did not touch the clean partition's
    // marker: its persisted projection remains the authoritative clean snapshot.
    await db.execute("UPDATE initiative_deliveries SET task_id='raw-not-projected' WHERE schema_id='schema-a'")
    await db.execute("UPDATE initiative_delivery_projection_dirty SET dirty=1 WHERE schema_id='schema-b' AND art_date=?", [DAY])

    const live = await listDeliveriesByRange(DAY, DAY)
    assert.equal(live.length, 1)
    assert.equal(live[0].schema_id, "schema-a")
    assert.equal(live[0].task_id, "clean-snapshot", "unrelated dirty state must not force a raw range read")

    // Explicit history still includes archived records; the dirty archived
    // partition is read raw while the clean one remains projected.
    const history = await listDeliveriesByRange(DAY, DAY, { includeArchived: true })
    assert.equal(history.length, 2)
    assert.equal(history.find((row) => row.schema_id === "schema-a")?.task_id, "clean-snapshot")
    assert.equal(history.find((row) => row.schema_id === "schema-b")?.task_id, "dirty-archived")
    assert.equal(history.find((row) => row.schema_id === "schema-b")?.initiative_name, "M7")
  })

  it("does not publish stale projection when another writer commits after raw SELECT", async () => {
    await upsertInitiative({ schemaId: "schema-a", name: "M6" })
    await upsertDelivery({ eventId: 1, schemaId: "schema-a", taskId: "first",
      rpcUsername: "u", submittedAt: "2026-09-24T12:00:00.000Z", durationSeconds: 10 })
    const originalBatch = db.batch.bind(db)
    let injected = false
    Object.defineProperty(db, "batch", { configurable: true, value: async (statements: InStatement[], mode: "read" | "write") => {
      if (!injected && statements.some((statement) => typeof statement !== "string" && statement.sql.includes("invalid-json"))) {
        injected = true
        await originalBatch([
          { sql: `INSERT INTO initiative_deliveries
              (event_id,schema_id,task_id,rpc_username,submitted_at,art_date,duration_seconds,attempt_number)
              VALUES (2,'schema-a','second','u','2026-09-24T13:00:00.000Z',?,20,1)`, args: [DAY] },
          { sql: `INSERT INTO initiative_delivery_projection_dirty(schema_id,art_date,generation,dirty)
                  VALUES ('schema-a',?,1,1)
                  ON CONFLICT(schema_id,art_date) DO UPDATE SET generation=generation+1,dirty=1`, args: [DAY] },
        ], "write")
      }
      return originalBatch(statements, mode)
    } })
    try {
      await assert.rejects(recomputeDeliveryDaily("schema-a", [DAY]), /malformed JSON/)
    } finally {
      Object.defineProperty(db, "batch", { configurable: true, value: originalBatch })
    }
    assert.equal(injected, true)
    assert.equal(Number((await db.execute("SELECT sum(event_count) AS n FROM initiative_delivery_projection")).rows[0].n), 1)
    assert.equal(Number((await db.execute("SELECT dirty FROM initiative_delivery_projection_dirty WHERE schema_id='schema-a' AND art_date=?", [DAY])).rows[0].dirty), 1)
    assert.deepEqual(await listDeliveriesByRange(DAY, DAY), await rawRows(DAY, DAY))
    await repairDirtyDeliveryProjection("schema-a")
    assert.equal(Number((await db.execute("SELECT sum(event_count) AS n FROM initiative_delivery_projection")).rows[0].n), 2)
  })

  it("reflects catalog name and archive changes immediately despite read-cache TTL", async () => {
    await upsertInitiative({ schemaId: "schema-a", name: "M6" })
    await upsertDelivery({ eventId: 1, schemaId: "schema-a", taskId: "first",
      rpcUsername: "u", submittedAt: "2026-09-24T12:00:00.000Z", durationSeconds: 10 })
    const previousTtl = process.env.READ_CACHE_TTL_MS
    process.env.READ_CACHE_TTL_MS = "60000"
    try {
      assert.equal((await listDeliveriesByRange(DAY, DAY))[0].initiative_name, "M6")
      await db.execute("UPDATE initiatives SET name='M6 Nueva' WHERE schema_id='schema-a'")
      assert.equal((await listDeliveriesByRange(DAY, DAY))[0].initiative_name, "M6 Nueva")
      await db.execute("UPDATE initiatives SET archived_at='2026-09-25T00:00:00Z' WHERE schema_id='schema-a'")
      assert.deepEqual(await listDeliveriesByRange(DAY, DAY), [])
      assert.equal((await listDeliveriesByRange(DAY, DAY, { includeArchived: true }))[0].initiative_name, "M6 Nueva")
    } finally {
      if (previousTtl === undefined) delete process.env.READ_CACHE_TTL_MS
      else process.env.READ_CACHE_TTL_MS = previousTtl
    }
  })
})
