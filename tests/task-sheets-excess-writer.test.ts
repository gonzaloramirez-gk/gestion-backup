/**
 * Writer de planilla: piso único + buckets de exceso persistidos (rework-baches
 * Fase 6, T6.4).
 *
 * Reglas cubiertas:
 * - R1.3 / R8.2: el piso del writer es `BACHE_MIN_SECONDS` (el legacy
 *   `gap_threshold_seconds` ya no eleva el piso) — mismo conjunto de baches que
 *   el overview.
 * - R2/D1: los buckets de exceso de planilla se persisten por (member, tarea,
 *   fecha, período), uno por tarea (no comparten el tope).
 * - Idempotencia: re-correr el writer con los mismos datos no duplica y una
 *   fecha que queda sin exceso borra su bucket viejo.
 * - Cero cálculo al vuelo: el overview lee en vivo (fuente única) y el writer
 *   deja el valor persistido idéntico.
 *
 * Harness: BD temporal (tests/helpers/db).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { listGapExcessBucketsByRange, replaceGapExcessBucketsForTaskDates } from "@/lib/db/repos/gap-excess-buckets"
import { insertMember } from "@/lib/db/repos/members"
import { getTaskById, insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { getSupervisorBachesOverview } from "@/lib/services/baches-overview"
import { recomputeTaskSheetDates } from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-08-25"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedTask(opts: { maxGapToleranceSeconds: number; gapThresholdSeconds?: number }) {
  const task = await insertTask("user-gonza", {
    title: "Planilla Writer",
    maxGapToleranceSeconds: opts.maxGapToleranceSeconds,
    ...(opts.gapThresholdSeconds !== undefined ? { gapThresholdSeconds: opts.gapThresholdSeconds } : null),
  })
  const member = await insertMember("user-gonza", {
    name: "Ana",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return { task, memberId: member.id }
}

type Row = { start: string; end: string }

async function seedRows(taskId: string, memberId: string, rows: Row[]): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row, index) => ({
      memberId,
      date: DATE,
      result: "done",
      timestampStart: `${DATE} ${row.start}`,
      timestampEnd: `${DATE} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    })),
  )
}

/** Hueco 09:21 → 09:30 (9 min, tolerancia 1 min): con el modelo 2026-09-30 el
 *  cortito inter aporta el G COMPLETO (la tolerancia no se resta) → 9 min. Las
 *  filas son ≤ M (60 s) para no sumar intra. */
const EXCESS_ROWS: Row[] = [
  { start: "09:20:00", end: "09:21:00" },
  { start: "09:30:00", end: "09:31:00" },
]

describe("writer de planilla — piso único (R1.3/R8.2)", () => {
  it("el umbral legacy ya no eleva el piso: un hueco de 15 min se cuenta igual", async () => {
    const { task, memberId } = await seedTask({ maxGapToleranceSeconds: 60, gapThresholdSeconds: 3600 })
    // Hueco 09:05 → 09:20 (15 min). Con el legacy (3600) el writer lo salteaba.
    await seedRows(task.id, memberId, [
      { start: "09:00:00", end: "09:05:00" },
      { start: "09:20:00", end: "09:25:00" },
    ])

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DATE])

    const stat = await db.execute({
      sql: "SELECT total_gap_seconds, gap_count FROM task_daily_stats WHERE task_id = ? AND member_id = ? AND date = ? AND result = 'done'",
      args: [task.id, memberId, DATE],
    })
    assert.equal(Number(stat.rows[0]?.gap_count), 1)
    assert.equal(Number(stat.rows[0]?.total_gap_seconds), 15 * 60)
  })
})

describe("writer de planilla — buckets de exceso persistidos (T6.4)", () => {
  it("persiste el exceso sub-10-min por período y tarea", async () => {
    const { task, memberId } = await seedTask({ maxGapToleranceSeconds: 60 })
    await seedRows(task.id, memberId, EXCESS_ROWS)

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DATE])

    const buckets = await listGapExcessBucketsByRange(DATE, DATE)
    assert.equal(buckets.length, 1)
    assert.equal(buckets[0].scopeKey, `member:${memberId}`)
    assert.equal(buckets[0].taskId, task.id)
    assert.equal(buckets[0].period, "morning")
    assert.equal(buckets[0].excessSeconds, 9 * 60)
    assert.equal(buckets[0].capSeconds, 3600)
  })

  it("no persiste exceso cuando el hueco es bache (R4.3)", async () => {
    const { task, memberId } = await seedTask({ maxGapToleranceSeconds: 60 })
    // Hueco 09:01 → 09:13 (12 min) = bache, 0 exceso. Filas ≤ M (60 s) para
    // no sumar intra cortito.
    await seedRows(task.id, memberId, [
      { start: "09:00:00", end: "09:01:00" },
      { start: "09:13:00", end: "09:14:00" },
    ])

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DATE])

    assert.deepEqual(await listGapExcessBucketsByRange(DATE, DATE), [])
  })

  it("re-run idempotente: mismas filas, sin duplicar", async () => {
    const { task, memberId } = await seedTask({ maxGapToleranceSeconds: 60 })
    await seedRows(task.id, memberId, EXCESS_ROWS)

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DATE])
    const first = await listGapExcessBucketsByRange(DATE, DATE)
    await recomputeTaskSheetDates(fresh, [DATE])
    const second = await listGapExcessBucketsByRange(DATE, DATE)

    assert.equal(second.length, first.length)
    assert.deepEqual(
      second.map((bucket) => [bucket.scopeKey, bucket.period, bucket.excessSeconds]),
      first.map((bucket) => [bucket.scopeKey, bucket.period, bucket.excessSeconds]),
    )
  })

  it("un bucket por tarea: dos tareas del mismo miembro no comparten el tope", async () => {
    const { task: taskA, memberId } = await seedTask({ maxGapToleranceSeconds: 60 })
    const taskB = await insertTask("user-gonza", { title: "Planilla B", maxGapToleranceSeconds: 60 })
    for (const taskId of [taskA.id, taskB.id]) {
      await seedRows(taskId, memberId, EXCESS_ROWS)
      const fresh = await getTaskById(taskId)
      assert.ok(fresh)
      await recomputeTaskSheetDates(fresh, [DATE])
    }

    const buckets = await listGapExcessBucketsByRange(DATE, DATE)
    assert.equal(buckets.length, 2)
    assert.deepEqual(
      buckets.map((bucket) => [bucket.taskId, bucket.excessSeconds]).sort(),
      [
        [taskA.id, 9 * 60],
        [taskB.id, 9 * 60],
      ].sort(),
    )
  })

  it("una fecha que queda sin exceso borra su bucket viejo (reemplazo por fecha)", async () => {
    const { task, memberId } = await seedTask({ maxGapToleranceSeconds: 60 })
    await seedRows(task.id, memberId, EXCESS_ROWS)

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DATE])
    assert.equal((await listGapExcessBucketsByRange(DATE, DATE)).length, 1)

    // Reemplazo por fecha: un writer que re-sincroniza la fecha SIN exceso
    // (filas que ya no generan hueco sub-10-min) borra el bucket viejo.
    await replaceGapExcessBucketsForTaskDates(task.id, [DATE], [])
    assert.deepEqual(await listGapExcessBucketsByRange(DATE, DATE), [])

    // Y una fecha distinta no se toca.
    await replaceGapExcessBucketsForTaskDates(task.id, ["2026-08-26"], [])
    assert.equal((await listGapExcessBucketsByRange("2026-08-26", "2026-08-26")).length, 0)
  })

  it("el bucket persistido por el writer coincide con el overview en vivo (paridad T6.4)", async () => {
    // Supervisor dueño para que el overview scopee su célula.
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
      args: ["u-alfa", "alfa", "hash", "Alfa", new Date().toISOString()],
    })
    const task = await insertTask("u-alfa", { title: "Planilla Paridad", maxGapToleranceSeconds: 60 })
    const member = await insertMember("u-alfa", {
      name: "Ana",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    await seedRows(task.id, member.id, EXCESS_ROWS)

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [DATE])

    // Persistido por el writer.
    const persisted = await listGapExcessBucketsByRange(DATE, DATE)
    assert.equal(persisted.length, 1)
    const persistedSeconds = persisted[0].excessSeconds

    // En vivo por el overview (la MISMA extracción/partición/cobertura).
    const groups = (await getSupervisorBachesOverview("u-alfa", DATE, DATE)).groups
    const entry = groups
      .flatMap((group) => group.persons)
      .flatMap((person) => person.tasks)
      .find((item) => item.taskId === task.id)
    assert.ok(entry, "la tarea debería listarse en el overview")
    assert.equal(entry.excessSeconds, persistedSeconds, "overview y writer no pueden divergir")
  })
})
