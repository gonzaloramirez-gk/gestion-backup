/**
 * Formato canónico del bache en /members/baches — cierre WARNING-1 de
 * `seguimiento-baches-consistency`, 2026-09-24.
 *
 * El verify independiente dejó WARNING-1: `/seguimiento` renderiza bache/net con
 * `formatBacheMinutes` (round) mientras que `/members/baches` seguía usando
 * `formatDuration` (floor) para el MISMO dato — 1490 s leía "25 min" en una
 * vista y "24 min" en la otra. Este test fija la alineación:
 *
 * - Fuente: `baches-view.tsx` pinta TODO bache/net con `formatBacheMinutes` y no
 *   deja `formatDuration` en ningún valor de bache; los no-bache (breaks,
 *   almuerzo, switches) siguen con `formatDuration`.
 * - Runtime: el MISMO día (self bache de 1490 s) producido por las dos rutas de
 *   datos (`getPmBachesOverview` = /members/baches y `getCelulaDailyReport` =
 *   /seguimiento) rinde el MISMO texto ("25 min") al pasar por el formateador
 *   canónico, y ya no el floor viejo ("24 min").
 *
 * Nota: `BachesView` no se puede montar headless (usa `useRouter` de Next, que
 * exige el App Router montado). Por eso la paridad de render se prueba por
 * aserción de fuente (ambas vistas llaman al MISMO `formatBacheMinutes`) más el
 * caso concreto a nivel de formateador/dato.
 *
 * Harness: node:test + BD temporal (mismo patrón que
 * tests/seguimiento-bache-parity.test.ts).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { formatDuration } from "@/components/feature/seguimiento/format"
import { getPmBachesOverview } from "@/lib/services/baches-overview"
import { getCelulaDailyReport } from "@/lib/services/seguimiento"
import { upsertInitiative } from "@/lib/db/repos/initiatives"
import { BACHE_MIN_SECONDS, formatBacheMinutes } from "@/lib/domain/baches"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const DAY = "2026-09-12"
const SUP = "user-fmt"
const CELULA = "M6"
const PERSON = "ana-format"
const MEMBER = "member-ana-format"
const SCHEMA_A = "sch-format-a"

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 12, hour + 3, minute, second)).toISOString()
}

async function seedBase(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [SUP, SUP, "hash", "supervisor", CELULA, new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [PERSON, "ana.format", "Ana Format", new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [MEMBER, SUP, PERSON, "Ana Format"],
  })
  await upsertInitiative({ schemaId: SCHEMA_A, name: "Iniciativa Formato A" })
}

let eventId = 700

/** Entrega por (inicio ART + duración): submitted_at = inicio + duración. */
async function addDelivery(schemaId: string, taskId: string, hour: number, minute: number, durationSeconds: number): Promise<void> {
  const startMs = Date.parse(artIso(hour, minute))
  await db.execute({
    sql: `INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    args: [eventId++, schemaId, taskId, "ana.format", "Ana Format", new Date(startMs + durationSeconds * 1000).toISOString(), DAY, durationSeconds],
  })
}

/**
 * Self bache de 1490 s: UNA sola entrega (single entry) 09:15:00→09:39:50, sin
 * almuerzo ni break en el rango → bache propio 1489 s (M=1 s), exceso 0.
 * 1489 s es el caso del verify: floor → "24 min", round → "25 min".
 */
async function seedNonRoundDay(): Promise<void> {
  await seedBase()
  // Tolerancia mínima (1 s) para aislar el objeto del test (formato canónico):
  // el remanente intra sigue siendo el span completo a efectos del redondeo.
  await db.execute({
    sql: "UPDATE initiatives SET max_gap_tolerance_seconds = 1 WHERE schema_id = ?",
    args: [SCHEMA_A],
  })
  await addDelivery(SCHEMA_A, "a1", 9, 15, 1490)
}

/** Neto del overview (drives /members/baches) para la persona/tarea. */
async function overviewTaskNet(taskId: string): Promise<number> {
  const groups = await getPmBachesOverview(DAY, DAY)
  const person = groups.flatMap((group) => group.persons).find((p) => p.key === PERSON)
  assert.ok(person, "el overview debe listar a la persona")
  const task = person!.tasks.find((t) => t.taskId === taskId)
  assert.ok(task, `el overview debe listar la tarea ${taskId}`)
  return task!.netSeconds
}

/** Total del día (drives /seguimiento) para la misma persona/día/schema. */
async function seguimientoDayTotal(): Promise<number> {
  const report = await getCelulaDailyReport(CELULA, DAY, SCHEMA_A)
  const row = report.ranked[0]
  assert.ok(row, "/seguimiento debe listar al miembro con entregas")
  return row!.stats.dayTotalSeconds ?? row!.stats.baches
}

const VIEW_SOURCE = readFileSync(
  join(process.cwd(), "components/feature/baches/baches-view.tsx"),
  "utf8",
)

describe("cierre WARNING-1 — /members/baches usa el formato canónico del bache", () => {
  it("la vista pinta todo bache/net con formatBacheMinutes y no deja formatDuration en él", () => {
    // Cada sitio de bache/net de la vista debe usar el formateador canónico.
    for (const site of [
      "formatBacheMinutes(totalSeconds)",
      "formatBacheMinutes(group.netSeconds)",
      "formatBacheMinutes(person.netSeconds)",
      "formatBacheMinutes(task.netSeconds)",
      "formatBacheMinutes(dayNetSeconds)",
      "formatBacheMinutes(dayJustifiedSeconds)",
      "formatBacheMinutes(seconds)",
      "formatBacheMinutes(piece.seconds)",
    ]) {
      assert.ok(VIEW_SOURCE.includes(site), `baches-view.tsx debe usar ${site}`)
    }

    // Ningún valor de bache/net puede quedar con el floor de formatDuration.
    for (const forbidden of [
      "formatDuration(totalSeconds)",
      "formatDuration(group.netSeconds)",
      "formatDuration(person.netSeconds)",
      "formatDuration(task.netSeconds)",
      "formatDuration(dayNetSeconds)",
      "formatDuration(dayJustifiedSeconds)",
      "formatDuration(piece.seconds)",
    ]) {
      assert.ok(!VIEW_SOURCE.includes(forbidden), `baches-view.tsx NO debe usar ${forbidden}`)
    }
  })

  it("los no-bache (breaks y switches) siguen con formatDuration", () => {
    // El import sigue vivo y solo formatea lo que NO es bache.
    assert.match(VIEW_SOURCE, /import \{ formatDuration \}/)
    assert.match(VIEW_SOURCE, /formatDuration\(dayAutoBreakSeconds\)/)
    assert.match(VIEW_SOURCE, /formatDuration\(item\.seconds\)/)
  })

  it("mismo input (1490 s) → mismo texto '25 min' en /seguimiento y /members/baches", async () => {
    await seedNonRoundDay()

    const overviewNet = await overviewTaskNet(`supabase:${SCHEMA_A}`)
    const seguimientoNet = await seguimientoDayTotal()

    // El MISMO dato de las dos rutas: 1489 s (self bache con M=1 s, sin exceso).
    assert.equal(overviewNet, 1489)
    assert.equal(seguimientoNet, 1489)

    // El texto canónico coincide en ambas y ya no es el floor viejo.
    assert.equal(formatBacheMinutes(overviewNet), "25 min")
    assert.equal(formatBacheMinutes(seguimientoNet), "25 min")
    assert.equal(formatBacheMinutes(overviewNet), formatBacheMinutes(seguimientoNet))
    // Documenta la divergencia que WARNING-1 cerró: el floor daba "24 min".
    assert.equal(formatDuration(overviewNet), "24 min")

    // La vista de /members/baches ahora llama a ESE formateador (fuente).
    assert.match(VIEW_SOURCE, /formatBacheMinutes\(group\.netSeconds\)/)
    assert.match(VIEW_SOURCE, /formatBacheMinutes\(person\.netSeconds\)/)
    assert.equal(BACHE_MIN_SECONDS, 600)
  })
})
