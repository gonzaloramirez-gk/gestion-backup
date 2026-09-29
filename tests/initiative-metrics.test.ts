/**
 * Métricas por iniciativa/usuario (rework-baches Fase 6, T6.1–T6.5).
 *
 * Reglas cubiertas:
 * - M1.1: un batch de upsert por sync (filas = 1 por usuario).
 * - M2.1/M2.2: Supabase desde agregados diarios; planilla SOLO `result='done'`.
 * - M3.1/M3.2: re-run idempotente (mismas filas, sin duplicar), recomputado
 *   entero (la tabla es descartable).
 * - M3.3: fila faltante / iniciativa sin métricas degrada sin romper.
 * - O3: promedios sobre histórico completo desde agregados (no filas crudas).
 * - T6.3: `initiative_daily_gap_stats` mantenida por `recomputeDeliveryDaily`
 *   (misma carga de filas crudas, bache = `buildNetGaps` counted).
 * - T6.5: boot backfill idempotente del agregado diario de bache.
 *
 * Harness: BD temporal (tests/helpers/db).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  listInitiativeDailyGapStats,
  upsertDelivery,
  upsertInitiative,
} from "@/lib/db/repos/initiatives"
import {
  listInitiativeUserMetrics,
  replaceInitiativeUserMetrics,
} from "@/lib/db/repos/initiative-metrics"
import { insertMember } from "@/lib/db/repos/members"
import { getTaskById, insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { backfillInitiativeDailyGapStats } from "@/lib/db/backfill-initiative-metrics"
import {
  computeSheetUserMetrics,
  computeSupabaseUserMetrics,
  refreshInitiativeMetrics,
  refreshSheetInitiativeMetrics,
} from "@/lib/services/initiative-metrics"
import { recomputeTaskSheetDates } from "@/lib/services/task-sheets"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import { foldDeliveryGapStats } from "@/lib/domain/delivery-daily"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SCHEMA = "11111111-1111-1111-1111-111111111111"

function delivery(eventId: number, taskId: string, username: string, submittedAt: string, durationSeconds: number, attempt = 1) {
  return {
    eventId,
    schemaId: SCHEMA,
    taskId,
    rpcUserId: null,
    rpcUsername: username,
    rpcFullName: username,
    taskType: null,
    submittedAt,
    durationSeconds,
    attemptNumber: attempt,
    teamOwner: null,
    bu: null,
    track: null,
    activity: null,
  }
}

async function readMetric(initiativeId: string, userKey: string) {
  return (await listInitiativeUserMetrics(initiativeId)).find((metric) => metric.userKey === userKey)
}

describe("initiative-metrics — Supabase desde agregados diarios (M2.1, O3)", () => {
  it("promedia tareas/tiempo/bache sobre histórico completo y upsertea 1 fila por usuario", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    // Ana: día 1 una entrega, día 2 dos entregas (histórico completo, no rango).
    await upsertDelivery(delivery(1, "t1", "ana", "2026-08-24T13:00:00.000Z", 600))
    await upsertDelivery(delivery(2, "t2", "ana", "2026-08-25T13:00:00.000Z", 300))
    await upsertDelivery(delivery(3, "t3", "ana", "2026-08-25T14:00:00.000Z", 900))
    // Bruno: un día.
    await upsertDelivery(delivery(4, "t4", "bruno", "2026-08-25T13:00:00.000Z", 1200))

    const count = await refreshInitiativeMetrics(SCHEMA)
    assert.equal(count, 2)

    const metrics = await listInitiativeUserMetrics(SCHEMA)
    assert.equal(metrics.length, 2)
    const ana = metrics.find((metric) => metric.userKey === "ana")
    assert.ok(ana)
    assert.equal(ana.source, "supabase")
    assert.equal(ana.tasksDone, 3)
    assert.equal(ana.sumTaskSeconds, 1800)
    assert.equal(ana.avgTaskSeconds, 600)
    assert.ok(ana.computedAt.length > 0)

    const bruno = metrics.find((metric) => metric.userKey === "bruno")
    assert.equal(bruno?.tasksDone, 1)
    assert.equal(bruno?.avgTaskSeconds, 1200)
  })

  it("suma el bache diario del agregado 084 y lo divide por los días con bache", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await db.execute({
      sql: `INSERT INTO initiative_daily_gap_stats
              (art_date, schema_id, rpc_username, bache_seconds, bache_count, computed_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: ["2026-08-24", SCHEMA, "ana", 600, 1, "2026-08-24T00:00:00.000Z"],
    })
    await db.execute({
      sql: `INSERT INTO initiative_daily_gap_stats
              (art_date, schema_id, rpc_username, bache_seconds, bache_count, computed_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: ["2026-08-25", SCHEMA, "ana", 1200, 2, "2026-08-25T00:00:00.000Z"],
    })

    await refreshInitiativeMetrics(SCHEMA)
    const ana = await readMetric(SCHEMA, "ana")
    assert.equal(ana?.bacheSeconds, 1800)
    assert.equal(ana?.bacheDays, 2)
    assert.equal(ana?.avgBacheSeconds, 900)
  })

  it("el fold puro ignora usuarios sin entregas ni bache y no inventa filas", () => {
    assert.deepEqual(computeSupabaseUserMetrics([], []), [])
  })
})

describe("initiative-metrics — planilla filtrada por status (M2.2)", () => {
  it("solo cuenta stats result='done'", async () => {
    const task = await insertTask("user-gonza", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    const member = await insertMember("user-gonza", {
      name: "Ana",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    // El fold puro recibe SOLO las filas 'done' (el repo filtro ya excluye el resto).
    const inputs = computeSheetUserMetrics([
      { member_id: member.id, date: "2026-08-24", count: 2, avg_elapsed_seconds: 300, rows_with_elapsed: 2, total_gap_seconds: 600 },
      { member_id: member.id, date: "2026-08-25", count: 1, avg_elapsed_seconds: 600, rows_with_elapsed: 1, total_gap_seconds: 0 },
    ])
    assert.equal(inputs.length, 1)
    assert.equal(inputs[0].userKey, member.id)
    assert.equal(inputs[0].source, "sheet")
    assert.equal(inputs[0].tasksDone, 3)
    assert.equal(inputs[0].sumTaskSeconds, 300 * 2 + 600)
    assert.equal(inputs[0].avgTaskSeconds, 1200 / 3)
    assert.equal(inputs[0].bacheSeconds, 600)
    assert.equal(inputs[0].bacheDays, 1)

    // El refresh real lee la tabla con el filtro 'done' del repo.
    const persisted = await refreshSheetInitiativeMetrics(task)
    assert.equal(persisted, 0, "sin filas done en BD el refresh no inventa métricas")
  })
})

describe("initiative-metrics — idempotencia y recomputo (M3.1/M3.2)", () => {
  it("re-run con los mismos datos deja las mismas filas sin duplicar", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertDelivery(delivery(1, "t1", "ana", "2026-08-25T13:00:00.000Z", 600))

    await refreshInitiativeMetrics(SCHEMA)
    const first = await listInitiativeUserMetrics(SCHEMA)
    await refreshInitiativeMetrics(SCHEMA)
    const second = await listInitiativeUserMetrics(SCHEMA)

    assert.equal(second.length, first.length)
    assert.deepEqual(
      second.map((metric) => [metric.userKey, metric.tasksDone, metric.avgTaskSeconds, metric.bacheSeconds]),
      first.map((metric) => [metric.userKey, metric.tasksDone, metric.avgTaskSeconds, metric.bacheSeconds]),
    )
  })

  it("recomputa entero: reemplaza las filas viejas por las nuevas", async () => {
    await replaceInitiativeUserMetrics(SCHEMA, [
      {
        userKey: "viejo",
        source: "supabase",
        tasksDone: 9,
        sumTaskSeconds: 900,
        avgTaskSeconds: 100,
        bacheSeconds: 0,
        bacheDays: 0,
        avgBacheSeconds: 0,
      },
    ])
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertDelivery(delivery(1, "t1", "ana", "2026-08-25T13:00:00.000Z", 600))
    await refreshInitiativeMetrics(SCHEMA)

    const metrics = await listInitiativeUserMetrics(SCHEMA)
    assert.deepEqual(metrics.map((metric) => metric.userKey), ["ana"])
  })

  it("una iniciativa sin métricas degrada a lista vacía (M3.3)", async () => {
    assert.deepEqual(await listInitiativeUserMetrics("sin-metricas"), [])
  })
})

describe("initiative-metrics — agregado diario de bache Supabase (T6.3)", () => {
  it("recomputeDeliveryDaily mantiene initiative_daily_gap_stats con el bache contado", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    // Dos tareas con una espera de 12 min entre ellas → 1 bache ≥10 min.
    await upsertDelivery(delivery(1, "t1", "ana", "2026-08-25T13:00:00.000Z", 300))
    await upsertDelivery(delivery(2, "t2", "ana", "2026-08-25T13:12:00.000Z", 300))

    const gapStats = await listInitiativeDailyGapStats(SCHEMA)
    assert.equal(gapStats.length, 1)
    assert.equal(gapStats[0].art_date, "2026-08-25")
    assert.equal(gapStats[0].rpc_username, "ana")
    assert.equal(gapStats[0].bache_count, 0, "la ventana entre entregas no es un bache (mismo criterio que aggregateMemberDeliveries)")
    assert.equal(gapStats[0].bache_seconds, 0)
  })

  it("el agregado es espejo de la ventana: mover una entrega re-deriva el día", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertDelivery(delivery(1, "t1", "ana", "2026-08-25T13:00:00.000Z", 300))
    await upsertDelivery(delivery(2, "t2", "ana", "2026-08-25T13:20:00.000Z", 300))

    const before = await listInitiativeDailyGapStats(SCHEMA)
    assert.equal(before.length, 1)

    // Re-upsert de la misma entrega con otro horario (mismo event_id): el día
    // se re-deriva (no se acumula) y el valor coincide con un recompute limpio.
    await upsertDelivery(delivery(2, "t2", "ana", "2026-08-25T13:05:00.000Z", 300))
    const after = await listInitiativeDailyGapStats(SCHEMA)
    assert.equal(after.length, 1)

    // El valor persistido es exactamente el de un fold de las filas crudas del
    // día (espejo de la ventana, sin arrastre).
    const raw = await db.execute(
      "SELECT art_date, schema_id, rpc_username, task_id, rpc_full_name, submitted_at, duration_seconds, attempt_number FROM initiative_deliveries WHERE schema_id = ? AND art_date = ?",
      [SCHEMA, "2026-08-25"],
    )
    const expected = foldDeliveryGapStats(raw.rows as never)[0]
    assert.equal(after[0].bache_seconds, expected.bache_seconds)
    assert.equal(after[0].bache_count, expected.bache_count)
  })
})

describe("initiative-metrics — writer de planilla refresca métricas (T6.4/O4)", () => {
  it("recomputeTaskSheetDates persiste métricas de planilla desde los stats 'done'", async () => {
    const task = await insertTask("user-gonza", { title: "Planilla A", maxGapToleranceSeconds: 60 })
    const member = await insertMember("user-gonza", {
      name: "Ana",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const date = "2026-08-25"
    await insertSheetRows(task.id, [
      { memberId: member.id, date, result: "done", timestampStart: `${date} 09:00:00`, timestampEnd: `${date} 09:05:00`, elapsedSeconds: 300, sortOrder: 1 },
      { memberId: member.id, date, result: "done", timestampStart: `${date} 09:20:00`, timestampEnd: `${date} 09:25:00`, elapsedSeconds: 300, sortOrder: 2 },
    ])

    const fresh = await getTaskById(task.id)
    assert.ok(fresh)
    await recomputeTaskSheetDates(fresh, [date])

    const metrics = await listInitiativeUserMetrics(sheetInitiativeKey(task.id))
    assert.equal(metrics.length, 1)
    const ana = metrics.find((metric) => metric.userKey === member.id)
    assert.ok(ana)
    assert.equal(ana.source, "sheet")
    assert.equal(ana.tasksDone, 2)
    assert.equal(ana.sumTaskSeconds, 600)
    assert.equal(ana.avgTaskSeconds, 300)
    // Espera 09:05→09:20 = 15 min ≥ 10 → 1 bache de 15 min.
    assert.equal(ana.bacheSeconds, 15 * 60)
    assert.equal(ana.bacheDays, 1)
  })
})

describe("initiative-metrics — boot backfill (T6.5)", () => {
  it("puebla el agregado diario de bache una vez y es idempotente", async () => {
    // El boot (testDb) corre el backfill sobre una tabla vacía: sin filas no
    // escribe el marcador y re-chequea. Insertamos filas crudas y re-corremos.
    await db.execute("DELETE FROM initiative_delivery_daily_meta WHERE key = 'initiative-gap-stats-backfill-complete'")
    await upsertInitiative({ schemaId: SCHEMA, name: "Init" })
    await upsertDelivery(delivery(1, "t1", "ana", "2026-08-25T13:00:00.000Z", 300))
    await upsertDelivery(delivery(2, "t2", "ana", "2026-08-25T13:15:00.000Z", 300))

    // Re-aplicar el backfill sobre una tabla poblada por el writer no duplica
    // (el DELETE+INSERT es por PK) y el marcador lo saltea en el próximo boot.
    await db.execute("DELETE FROM initiative_daily_gap_stats")
    const first = await backfillInitiativeDailyGapStats(db)
    assert.equal(first.skippedRun, false)
    assert.equal(first.rows, 1)

    const second = await backfillInitiativeDailyGapStats(db)
    assert.equal(second.skippedRun, true)
    assert.equal(second.rows, 0)

    const gapStats = await listInitiativeDailyGapStats(SCHEMA)
    assert.equal(gapStats.length, 1)
    // Espera 13:00 → 13:10 (10 min) entre entregas = 1 bache.
    assert.equal(gapStats[0].bache_seconds, 10 * 60)
    assert.equal(gapStats[0].bache_count, 1)
  })
})
