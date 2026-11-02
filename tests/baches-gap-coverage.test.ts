/**
 * Bache diario CON cobertura cross-iniciativa (2026-10-28).
 *
 * Caso real: Daniel Camargo (`ext_dancamar`) el 2026-10-21 en 1P Legacy.
 * `/analytics` mostraba 3 h 4 m de bache (lo que lee la API de RRHH) mientras
 * el modal de la iniciativa mostraba 27 min: en el medio había trabajado 97
 * tareas en M6 Plataforma y 63 en Tag KMI.
 *
 * `initiative_daily_gap_stats` se calculaba por iniciativa y sin cobertura.
 * Ahora `foldDeliveryGapStats(rows, coverage)` descuenta el trabajo de las
 * OTRAS iniciativas y `recomputeInitiativeGapStatsForDates` lo persiste.
 *
 * Fixture (15:00–16:05, lejos de almuerzo y breaks para que el neto sea limpio):
 * A = 15:00–15:05 + 16:00–16:05 → hueco de 55 min.
 * B = lo que cubre ese hueco.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import type { DeliveryDailyRawRow } from "@/lib/domain/delivery-daily"
import {
  buildGapCoverageByUserDay,
  foldDeliveryGapStats,
  gapCoverageKey,
} from "@/lib/domain/delivery-daily"
import { recomputeInitiativeGapStatsForDates, upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { resetDb, testDb } from "./helpers/db"

const SCHEMA_A = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"
const SCHEMA_B = "5c4394e4-558e-4460-98aa-47c4ae6f1fbb"
const DATE = "2026-10-21"
const USER = "ext_dancamar"

/** ms UTC de un wall-clock ART del día de prueba. */
const at = (hhmm: string): number => new Date(`${DATE}T${hhmm}-03:00`).getTime()

function row(schemaId: string, from: string, to: string, taskId: string): DeliveryDailyRawRow {
  return {
    art_date: DATE,
    schema_id: schemaId,
    rpc_username: USER,
    task_id: taskId,
    rpc_full_name: "Daniel Camargo",
    submitted_at: new Date(at(to)).toISOString(),
    duration_seconds: (at(to) - at(from)) / 1000,
    attempt_number: 1,
  }
}

const ROWS_A = [row(SCHEMA_A, "15:00", "15:05", "a1"), row(SCHEMA_A, "16:00", "16:05", "a2")]
/** Cubre 15:05→15:35 (30 de los 55 minutos del hueco). */
const ROWS_B = [row(SCHEMA_B, "15:05", "15:35", "b1")]

describe("foldDeliveryGapStats con cobertura", () => {
  it("sin cobertura el hueco de 55 min cuenta entero", () => {
    const [stat] = foldDeliveryGapStats(ROWS_A)
    assert.equal(Math.round(stat.bache_seconds / 60), 55)
    assert.equal(stat.bache_count, 1)
  })

  it("con la rotación descontada queda sólo el tramo que nadie cubrió", () => {
    const coverage = buildGapCoverageByUserDay([...ROWS_A, ...ROWS_B])
    const [stat] = foldDeliveryGapStats(ROWS_A, coverage)
    assert.equal(Math.round(stat.bache_seconds / 60), 25)
  })

  it("cubrir el hueco entero lo deja en cero", () => {
    const full = [row(SCHEMA_B, "15:05", "16:00", "b2")]
    const coverage = buildGapCoverageByUserDay([...ROWS_A, ...full])
    const [stat] = foldDeliveryGapStats(ROWS_A, coverage)
    assert.equal(stat.bache_seconds, 0)
    assert.equal(stat.bache_count, 0)
  })

  it("la MISMA iniciativa no se auto-cubre", () => {
    const coverage = buildGapCoverageByUserDay(ROWS_A)
    const [stat] = foldDeliveryGapStats(ROWS_A, coverage)
    assert.equal(Math.round(stat.bache_seconds / 60), 55)
  })

  it("la clave del mapa es día + username normalizado", () => {
    const coverage = buildGapCoverageByUserDay([...ROWS_A, ...ROWS_B])
    assert.ok(coverage.has(gapCoverageKey(DATE, USER.toLowerCase())))
  })
})

describe("recomputeInitiativeGapStatsForDates", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
    await upsertInitiative({ schemaId: SCHEMA_A, name: "1P Legacy" })
    await upsertInitiative({ schemaId: SCHEMA_B, name: "M6 Plataforma" })
  })

  async function seed(): Promise<void> {
    let eventId = 1000
    for (const item of [...ROWS_A, ...ROWS_B]) {
      eventId += 1
      await upsertDelivery({
        eventId,
        schemaId: item.schema_id,
        taskId: item.task_id,
        rpcUsername: item.rpc_username,
        rpcFullName: item.rpc_full_name,
        submittedAt: item.submitted_at,
        durationSeconds: item.duration_seconds,
      })
    }
  }

  it("persiste el bache con la rotación descontada", async () => {
    await seed()
    const result = await recomputeInitiativeGapStatsForDates([DATE])
    assert.equal(result.dates, 1)
    assert.ok(result.schemas.includes(SCHEMA_A))

    const db = await testDb()
    const rows = await db.execute(
      "SELECT schema_id, bache_seconds, bache_count FROM initiative_daily_gap_stats WHERE art_date = ? AND rpc_username = ?",
      [DATE, USER],
    )
    const bySchema = new Map((rows.rows as unknown as Array<{ schema_id: string; bache_seconds: number; bache_count: number }>).map((r) => [r.schema_id, r]))
    // A: 55 min de hueco, B cubre 30 → quedan 25.
    assert.equal(Math.round(Number(bySchema.get(SCHEMA_A)?.bache_seconds ?? -1) / 60), 25)
    assert.equal(Number(bySchema.get(SCHEMA_A)?.bache_count), 1)
  })

  it("es idempotente", async () => {
    await seed()
    await recomputeInitiativeGapStatsForDates([DATE])
    const db = await testDb()
    const before = await db.execute("SELECT COUNT(*) n FROM initiative_daily_gap_stats")
    await recomputeInitiativeGapStatsForDates([DATE])
    const after = await db.execute("SELECT COUNT(*) n FROM initiative_daily_gap_stats")
    const count = (result: { rows: unknown[] }) => Number((result.rows[0] as { n: number }).n)
    assert.equal(count(after), count(before))
  })

  it("sin fechas no hace nada", async () => {
    const result = await recomputeInitiativeGapStatsForDates([null, "", undefined])
    assert.deepEqual(result, { dates: 0, rows: 0, schemas: [] })
  })
})
