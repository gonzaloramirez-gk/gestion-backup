/**
 * Repositorio de buckets de exceso (migración 082, rework-baches T4.2 / D1):
 * upsert idempotente por (task_id, scope_key, bucket_date, period), lectura
 * por rango con filtro opcional de tareas y anclaje dual member/person.
 *
 * Harness: BD temporal (tests/helpers/db).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import {
  gapExcessScopeKey,
  listGapExcessBucketsByRange,
  upsertGapExcessBuckets,
} from "@/lib/db/repos/gap-excess-buckets"
import { resetDb, testDb } from "./helpers/db"

beforeEach(async () => {
  await resetDb()
  // Boot real (migrate 001→082 + backfills) antes de cada caso.
  await testDb()
})

describe("gap-excess-buckets — scope_key canónico (D1)", () => {
  it("la persona manda sobre el member; sin ninguno es error", () => {
    assert.equal(gapExcessScopeKey({ memberId: "m1" }), "member:m1")
    assert.equal(gapExcessScopeKey({ personId: "p1" }), "person:p1")
    assert.equal(gapExcessScopeKey({ memberId: "m1", personId: "p1" }), "person:p1")
    assert.equal(gapExcessScopeKey({ memberId: "  ", personId: " p1 " }), "person:p1")
    assert.throws(() => gapExcessScopeKey({}), /memberId o personId/)
  })
})

describe("gap-excess-buckets — upsert y lectura", () => {
  it("persiste los dos períodos y re-upsertea sin duplicar (idempotente)", async () => {
    await upsertGapExcessBuckets([
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "morning", excessSeconds: 480 },
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "afternoon", excessSeconds: 240 },
    ])

    const first = await listGapExcessBucketsByRange("2026-08-25", "2026-08-25")
    assert.equal(first.length, 2)
    assert.deepEqual(
      first.map((bucket) => [bucket.period, bucket.excessSeconds, bucket.capSeconds]),
      [
        ["morning", 480, 3600],
        ["afternoon", 240, 3600],
      ],
    )
    assert.equal(first[0].scopeKey, "member:m1")
    assert.equal(first[0].taskId, "t1")
    assert.ok(first[0].computedAt.length > 0)

    // Mismo key (task, scope, fecha, período) → UPDATE, nunca una fila nueva.
    await upsertGapExcessBuckets([
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "morning", excessSeconds: 3600 },
    ])

    const after = await listGapExcessBucketsByRange("2026-08-25", "2026-08-25")
    assert.equal(after.length, 2)
    assert.equal(after.find((bucket) => bucket.period === "morning")?.excessSeconds, 3600)
    assert.equal(after.find((bucket) => bucket.period === "afternoon")?.excessSeconds, 240)
  })

  it("un bucket por (persona, tarea, fecha, período): no comparte el tope entre tareas", async () => {
    await upsertGapExcessBuckets([
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "morning", excessSeconds: 3600 },
      { scopeKey: "member:m1", taskId: "t2", bucketDate: "2026-08-25", period: "morning", excessSeconds: 3600 },
      { scopeKey: "person:p1", taskId: "supabase:s1", bucketDate: "2026-08-25", period: "morning", excessSeconds: 600 },
    ])

    const rows = await listGapExcessBucketsByRange("2026-08-25", "2026-08-25")
    assert.equal(rows.length, 3)
    assert.equal(
      rows.filter((bucket) => bucket.scopeKey === "member:m1").reduce((sum, bucket) => sum + bucket.excessSeconds, 0),
      7200,
    )
  })

  it("lee por rango de fechas y filtra por tareas", async () => {
    await upsertGapExcessBuckets([
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-24", period: "morning", excessSeconds: 60 },
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "morning", excessSeconds: 120 },
      { scopeKey: "member:m1", taskId: "t2", bucketDate: "2026-08-25", period: "afternoon", excessSeconds: 300 },
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-09-01", period: "morning", excessSeconds: 900 },
    ])

    const week = await listGapExcessBucketsByRange("2026-08-24", "2026-08-31")
    assert.equal(week.length, 3)
    assert.deepEqual(
      week.map((bucket) => [bucket.bucketDate, bucket.taskId, bucket.period]),
      [
        ["2026-08-24", "t1", "morning"],
        ["2026-08-25", "t1", "morning"],
        ["2026-08-25", "t2", "afternoon"],
      ],
    )

    const onlyT1 = await listGapExcessBucketsByRange("2026-08-24", "2026-08-31", ["t1"])
    assert.equal(onlyT1.length, 2)
    assert.deepEqual(await listGapExcessBucketsByRange("2026-08-24", "2026-08-31", []), [])
  })

  it("exceso inválido se normaliza (no negativo, entero) y el cap custom se persiste", async () => {
    await upsertGapExcessBuckets([
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "morning", excessSeconds: -30 },
      { scopeKey: "member:m1", taskId: "t1", bucketDate: "2026-08-25", period: "afternoon", excessSeconds: 120.9, capSeconds: 1800 },
    ])

    const rows = await listGapExcessBucketsByRange("2026-08-25", "2026-08-25")
    assert.equal(rows.find((bucket) => bucket.period === "morning")?.excessSeconds, 0)
    const afternoon = rows.find((bucket) => bucket.period === "afternoon")
    assert.equal(afternoon?.excessSeconds, 120)
    assert.equal(afternoon?.capSeconds, 1800)
  })

  it("lista vacía no escribe nada", async () => {
    await upsertGapExcessBuckets([])
    assert.deepEqual(await listGapExcessBucketsByRange("2026-08-25", "2026-08-25"), [])
  })
})
