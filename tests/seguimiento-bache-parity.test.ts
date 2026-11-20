/**
 * Paridad numérica /seguimiento ↔ /members/baches — WU5 (T12) de
 * `seguimiento-baches-consistency`, 2026-09-24.
 *
 * Reglas cubiertas (spec #1682):
 * - R1: para el MISMO (día, persona, acción) las dos vistas reportan el MISMO
 *   bache, el MISMO exceso y el MISMO total del día (bache + exceso −
 *   justificado, clamp ≥ 0).
 * - R1.1: días MIXTOS (bache + exceso + justificado) cuadran entre vistas.
 * - R1.2/C4: cobertura cross-iniciativa — un hueco cubierto por trabajo de la
 *   persona en OTRA iniciativa no es bache ni exceso en NINGUNA vista.
 * - R3: el descuento justificado es minutes-aware y baja el total en ambas.
 * - R6: la capa compartida es la ÚNICA fuente del neto (aserción de fuente).
 *
 * Harness: node:test + BD temporal (mismo patrón que
 * tests/seguimiento-member-dialog-excess-justify.test.ts).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { beforeEach, describe, it } from "node:test"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import { getPmBachesOverview } from "@/lib/services/baches-overview"
import { getCelulaDailyReport } from "@/lib/services/seguimiento"
import { upsertInitiative } from "@/lib/db/repos/initiatives"
import { createJustification } from "@/lib/db/repos/gap-justifications"
import { BACHE_MIN_SECONDS, SUPABASE_MAX_GAP_TOLERANCE_SECONDS } from "@/lib/domain/baches"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const DAY = "2026-09-08"
const SUP = "user-sup"
const CELULA = "M6"
const PERSON = "ana-parity"
const MEMBER = "member-ana-parity"
const SCHEMA_A = "sch-parity-a"
const SCHEMA_B = "sch-parity-b"
const TASK_A = `supabase:${SCHEMA_A}`

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 8, hour + 3, minute, second)).toISOString()
}

async function seedBase(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [SUP, SUP, "hash", "supervisor", CELULA, new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [PERSON, "ana.parity", "Ana Parity", new Date().toISOString()],
  })
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')",
    args: [MEMBER, SUP, PERSON, "Ana Parity"],
  })
  await upsertInitiative({ schemaId: SCHEMA_A, name: "Iniciativa Paridad A" })
  await upsertInitiative({ schemaId: SCHEMA_B, name: "Iniciativa Paridad B" })
}

let eventId = 900

/** Entrega por (inicio ART + duración): submitted_at = inicio + duración. */
async function addDelivery(schemaId: string, taskId: string, hour: number, minute: number, durationSeconds: number): Promise<void> {
  const startMs = Date.parse(artIso(hour, minute))
  await db.execute({
    sql: `INSERT INTO initiative_deliveries (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    args: [eventId++, schemaId, taskId, "ana.parity", "Ana Parity", new Date(startMs + durationSeconds * 1000).toISOString(), DAY, durationSeconds],
  })
}

/**
 * Día MIXTO en la iniciativa A:
 * - 5 tareas de 1 min (09:15,09:25,09:35,09:45,09:55) → 5 huecos de 9 min
 *   (exceso cortito: `M < G < 600` aporta G COMPLETO = 540 s; sin bache).
 * - 1 tarea de 12 min (10:05→10:17) → self bache de 720 s.
 * - La iniciativa B cubre el hueco 09:36→09:45 (tarea 09:38→09:43): ese hueco
 *   es un cambio de iniciativa, no exceso → 4 × 540 = 2160 s de exceso.
 */
async function seedMixedDay(): Promise<void> {
  await seedBase()
  await addDelivery(SCHEMA_A, "a1", 9, 15, 60)
  await addDelivery(SCHEMA_A, "a2", 9, 25, 60)
  await addDelivery(SCHEMA_A, "a3", 9, 35, 60)
  await addDelivery(SCHEMA_A, "a4", 9, 45, 60)
  await addDelivery(SCHEMA_A, "a5", 9, 55, 60)
  await addDelivery(SCHEMA_A, "a6", 10, 5, 12 * 60)
  await addDelivery(SCHEMA_B, "b1", 9, 38, 5 * 60)
}

type TaskView = { label: string; bacheSeconds: number; excessSeconds: number; justifiedSeconds: number; justifiedExcessSeconds: number; netSeconds: number }

/** Proyección canónica del overview para UNA tarea Supabase (persona + tarea). */
async function overviewTask(taskId: string): Promise<TaskView> {
  const groups = await getPmBachesOverview(DAY, DAY)
  const person = groups.flatMap((group) => group.persons).find((p) => p.key === PERSON)
  assert.ok(person, "el overview debe listar a la persona")
  const task = person!.tasks.find((t) => t.taskId === taskId)
  assert.ok(task, `el overview debe listar la tarea ${taskId}`)
  return {
    label: "overview",
    bacheSeconds: task!.baches.reduce((sum, bache) => sum + bache.seconds, 0),
    excessSeconds: task!.excessSeconds,
    justifiedSeconds: task!.justifiedSeconds,
    justifiedExcessSeconds: task!.justifiedExcessSeconds,
    netSeconds: task!.netSeconds,
  }
}

/** Proyección canónica de /seguimiento para la misma persona/día/schema. */
async function seguimientoMember(): Promise<TaskView> {
  const report = await getCelulaDailyReport(CELULA, DAY, SCHEMA_A)
  const row = report.ranked[0]
  assert.ok(row, "/seguimiento debe listar al miembro con entregas")
  const stats = row!.stats
  return {
    label: "seguimiento",
    bacheSeconds: stats.baches,
    excessSeconds: stats.excessSeconds ?? -1,
    justifiedSeconds: stats.justifiedSeconds ?? -1,
    justifiedExcessSeconds: stats.justifiedExcessSeconds ?? -1,
    netSeconds: stats.dayTotalSeconds ?? -1,
  }
}

describe("WU5 — paridad /seguimiento ↔ /members/baches (R1/R1.1/C1)", () => {
  it("día mixto (bache + exceso + cobertura) cuadra en bache, exceso y total del día", async () => {
    await seedMixedDay()

    const overview = await overviewTask(TASK_A)
    const seguimiento = await seguimientoMember()

    // Paridad EXACTA en las tres cifras (R1).
    assert.equal(seguimiento.bacheSeconds, overview.bacheSeconds, "mismo bache")
    assert.equal(seguimiento.excessSeconds, overview.excessSeconds, "mismo exceso")
    assert.equal(seguimiento.netSeconds, overview.netSeconds, "mismo total del día")
    assert.equal(seguimiento.justifiedSeconds, overview.justifiedSeconds)
    assert.equal(seguimiento.justifiedExcessSeconds, overview.justifiedExcessSeconds)

    // Números dorados del fixture (modelo intra 2026-11-13, M=120): bache 10 min
    // (self 12′ − 2′), exceso 36 min, total 46 min.
    assert.equal(overview.bacheSeconds, 10 * 60)
    assert.equal(overview.excessSeconds, 2160)
    assert.equal(overview.netSeconds, 10 * 60 + 2160)
    // El bache del día NO cambia por el exceso (R6.3) y es solo bache (C1 nº 1).
    assert.equal(seguimiento.bacheSeconds, 10 * 60)
    assert.equal(seguimiento.netSeconds, 46 * 60)
  })

  it("cobertura cross-iniciativa (R1.2/C4): un hueco cubierto no es bache ni exceso en ninguna vista", async () => {
    await seedBase()
    // Hueco grande 09:17→11:00 (103 min) cubierto por trabajo en B (10:00→10:05).
    await addDelivery(SCHEMA_A, "c1", 9, 15, 2 * 60)
    await addDelivery(SCHEMA_A, "c2", 11, 0, 2 * 60)
    await addDelivery(SCHEMA_B, "c3", 10, 0, 5 * 60)

    const overview = await overviewTask(TASK_A)
    const seguimiento = await seguimientoMember()

    // Prorrateo: 5′ reales de trabajo en B cubren 5′ de los 103′; el resto
    // (98′) sigue siendo bache en ambas superficies.
    assert.equal(overview.bacheSeconds, 98 * 60, "el hueco no cubierto sigue siendo bache")
    assert.equal(overview.excessSeconds, 0)
    assert.equal(seguimiento.bacheSeconds, 98 * 60)
    assert.equal(seguimiento.excessSeconds, 0)
    assert.equal(seguimiento.netSeconds, overview.netSeconds)
    assert.equal(overview.netSeconds, 98 * 60)

    // El overview lo reporta como cambio de iniciativa (visible, fuera de totales).
    const groups = await getPmBachesOverview(DAY, DAY)
    const person = groups.flatMap((group) => group.persons).find((p) => p.key === PERSON)!
    const task = person.tasks.find((t) => t.taskId === TASK_A)!
    assert.equal(task.switchCount, 1)
  })

  it("justificación de bache minutes-aware (R3): descuenta igual en ambas vistas", async () => {
    await seedMixedDay()
    // 5 de los 12 min del self bache 10:05→10:17.
    await createJustification({
      taskId: TASK_A,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      windowFrom: "10:05",
      windowTo: "10:17",
      minutes: 5,
      motive: "micro-pausas",
      authorUserId: SUP,
    })

    const overview = await overviewTask(TASK_A)
    const seguimiento = await seguimientoMember()

    assert.equal(overview.justifiedSeconds, 5 * 60)
    assert.equal(seguimiento.justifiedSeconds, overview.justifiedSeconds)
    assert.equal(seguimiento.bacheSeconds, overview.bacheSeconds)
    assert.equal(seguimiento.netSeconds, overview.netSeconds)
  })

  it("justificación de exceso (R7.4): baja el total del día en ambas vistas", async () => {
    await seedMixedDay()
    await createJustification({
      taskId: TASK_A,
      memberId: "",
      personId: PERSON,
      gapDate: DAY,
      excessPeriod: "morning",
      minutes: 10,
      motive: "coordinación",
      anchorKind: "excess",
      authorUserId: SUP,
    })

    const overview = await overviewTask(TASK_A)
    const seguimiento = await seguimientoMember()

    assert.equal(overview.justifiedExcessSeconds, 10 * 60)
    assert.equal(seguimiento.justifiedExcessSeconds, overview.justifiedExcessSeconds)
    // Total = bache 600 + (exceso 2160 − 600 justificado) = 2160 s.
    assert.equal(overview.netSeconds, 600 + (2160 - 600))
    assert.equal(seguimiento.netSeconds, overview.netSeconds)
    // El exceso justificado NO cambia el bache (R6.3).
    assert.equal(seguimiento.bacheSeconds, 10 * 60)
  })
})

// ---------------------------------------------------------------------------
// R6 — la capa compartida es la ÚNICA fuente del neto / bache canónico
// ---------------------------------------------------------------------------

const SERVICE_SOURCE = readFileSync(join(process.cwd(), "lib/services/seguimiento.ts"), "utf8")
const VIEW_SOURCE = readFileSync(
  join(process.cwd(), "components/feature/seguimiento/seguimiento-view.tsx"),
  "utf8",
)

describe("WU5 — una sola fuente de cálculo (R6/C4)", () => {
  it("el service arma las stats canónicas con la capa compartida (no reimplementa el neto)", () => {
    for (const symbol of ["summarizeInitiativeDay", "splitByCoverage", "summarizeBacheTotals", "accumulateCortitoBucketsByMemberDate"]) {
      assert.match(SERVICE_SOURCE, new RegExp(symbol), `seguimiento.ts debe usar ${symbol}`)
    }
    assert.match(SERVICE_SOURCE, /@\/lib\/domain\/bache-summary/)
    for (const forbidden of [/residualSeconds/, /bacheNetSeconds/, /Math\.max\(0,\s*excessSeconds\s*-\s*justifiedExcessSeconds\)/]) {
      assert.doesNotMatch(SERVICE_SOURCE, forbidden)
    }
  })

  it("la vista formatea TODO bache con formatBacheMinutes y no reimplementa la matemática", () => {
    assert.match(VIEW_SOURCE, /formatBacheMinutes/)
    // El stacked usa el bache CANÓNICO de las stats (no la suma local de gaps).
    assert.match(VIEW_SOURCE, /bacheMinutes\(m\.stats\.baches\)/)
    // Nada de floor para bache en la vista (R2): el bache sale del helper canónico.
    assert.doesNotMatch(VIEW_SOURCE, /formatDuration\([^)]*stats\.baches[^)]*\)/)
    assert.doesNotMatch(VIEW_SOURCE, /formatDuration\([^)]*stats\.dayTotalSeconds[^)]*\)/)
  })

  it("los umbrales canónicos llegan desde el dominio (no hay valores locales)", () => {
    assert.match(SERVICE_SOURCE, /SUPABASE_MAX_GAP_TOLERANCE_SECONDS/)
    assert.equal(SUPABASE_MAX_GAP_TOLERANCE_SECONDS, 120)
    assert.equal(BACHE_MIN_SECONDS, 600)
  })
})
