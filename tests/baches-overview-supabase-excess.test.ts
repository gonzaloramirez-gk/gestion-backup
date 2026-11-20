/**
 * Exceso de plataforma (Supabase) en el overview + agregado persistido
 * (rework-baches Fase 6.5, R9.1/R9.2).
 *
 * Cubre:
 * - el caso canónico 10×9 min → 60 min (tope) en la entrada `supabase:<schema>`;
 * - cero doble conteo (un hueco de 10 min es bache y aporta 0 exceso);
 * - paridad planilla ↔ plataforma con el MISMO patrón y la MISMA tolerancia;
 * - una persona con SOLO exceso de plataforma se lista (R9.2);
 * - el bucket persistido en 082 (`person:<id>`) es idempotente al re-sync.
 *
 * Harness: BD temporal (mismo patrón que tests/baches-overview.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  getSupervisorBachesOverview,
  type BacheCelulaGroup,
  type BachePersonEntry,
} from "@/lib/services/baches-overview"
import { SUPABASE_MAX_GAP_TOLERANCE_SECONDS } from "@/lib/domain/baches"
import { listGapExcessBucketsByRange } from "@/lib/db/repos/gap-excess-buckets"
import { recomputeDeliveryDaily, upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DATE = "2026-08-25"
const WEEK_FROM = "2026-08-24"
const WEEK_TO = "2026-08-30"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return artIsoOn(25, hour, minute, second)
}

/** Igual que `artIso` pero para un día de agosto 2026 (regresión multi-día). */
function artIsoOn(day: number, hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 7, day, hour + 3, minute, second)).toISOString()
}

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string, email: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

function personOf(groups: BacheCelulaGroup[], keyOrName: string): BachePersonEntry {
  const person = groups
    .flatMap((group) => group.persons)
    .find((entry) => entry.key === keyOrName || entry.displayName === keyOrName)
  assert.ok(person, `persona ${keyOrName} ausente`)
  return person
}

/**
 * 11 entregas de 1 min cada 10 min desde 09:15 ART → 10 huecos de 9 min.
 * `days` permite sembrar el MISMO patrón en varios días (regresión multi-día).
 */
async function seedCanonicalSupabase(
  schemaId: string,
  username: string,
  eventBase: number,
  days: readonly number[] = [25],
): Promise<void> {
  await upsertInitiative({ schemaId, name: `Init ${schemaId}` })
  let eventId = eventBase
  for (const day of days) {
    for (let index = 0; index < 11; index++) {
      const startMin = 9 * 60 + 15 + index * 10
      const endMin = startMin + 1
      await upsertDelivery({
        eventId: eventId++,
        schemaId,
        taskId: `t-${index}`,
        rpcUsername: username,
        rpcFullName: null,
        submittedAt: artIsoOn(day, Math.floor(endMin / 60), endMin % 60),
        durationSeconds: 60,
      })
    }
  }
}

describe("overview — exceso de plataforma (R9.1/R9.2)", () => {
  it("caso canónico: 10 huecos de 9 min en la mañana → 60 min (tope)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("u-alfa", "Juan Muñoz")
    await seedCanonicalSupabase("s1", "juan.munoz", 100)

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Juan Muñoz")
    const entry = person.tasks.find((task) => task.taskId === "supabase:s1")
    assert.ok(entry)

    assert.equal(entry.bacheCount, 0, "ningún hueco llega a 10 min (R6.3)")
    assert.equal(entry.excessSeconds, 5400)
    assert.equal(entry.totalSeconds, 5400, "total = bache + exceso (R6.1)")
    assert.equal(entry.netSeconds, 5400)
    assert.deepEqual(entry.excessByPeriod, [{ date: DATE, period: "morning", seconds: 5400, justifiedSeconds: 0 }])
    assert.equal(person.excessSeconds, 5400)
  })

  it("regresión multi-día: el exceso de plataforma acumula TODAS las fechas del rango (R2/R6.1)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    await seedMember("u-alfa", "Juan Muñoz")
    // MISMO patrón (10 huecos de 9 min = 90 min) en DOS días del rango.
    await seedCanonicalSupabase("s1", "juan.munoz", 600, [25, 26])

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Juan Muñoz")
    const entry = person.tasks.find((task) => task.taskId === "supabase:s1")
    assert.ok(entry)

    assert.equal(entry.bacheCount, 0)
    // Antes del fix, el mapa de fechas de la (persona, tarea) se REEMPLAZABA
    // por el del último día: 5400 en vez de 10800.
    assert.equal(entry.excessSeconds, 10800, "el exceso suma los dos días, no solo el último")
    assert.equal(entry.totalSeconds, 10800, "total = bache + exceso (R6.1)")
    assert.equal(entry.netSeconds, 10800)
    assert.deepEqual(entry.excessByPeriod, [
      { date: "2026-08-25", period: "morning", seconds: 5400, justifiedSeconds: 0 },
      { date: "2026-08-26", period: "morning", seconds: 5400, justifiedSeconds: 0 },
    ])
    assert.equal(person.excessSeconds, 10800)
  })

  it("cero doble conteo: un hueco de 10 min es bache y aporta 0 exceso", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com")
    await seedMember("u-alfa", "Lucía Fernández")
    await upsertInitiative({ schemaId: "s2", name: "Init s2" })
    // 09:15–09:20 y 09:30–09:35 → hueco 09:20→09:30 (10 min netos).
    await upsertDelivery({
      eventId: 200,
      schemaId: "s2",
      taskId: "t1",
      rpcUsername: "lucia.fernandez",
      rpcFullName: null,
      submittedAt: artIso(9, 20),
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: 201,
      schemaId: "s2",
      taskId: "t2",
      rpcUsername: "lucia.fernandez",
      rpcFullName: null,
      submittedAt: artIso(9, 35),
      durationSeconds: 300,
    })

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const entry = personOf(groups, "Lucía Fernández").tasks.find((task) => task.taskId === "supabase:s2")
    assert.ok(entry)

    assert.equal(entry.bacheCount, 1)
    // Modelo intra (2026-11-13, M=120): el hueco entre tareas de 10 min sigue
    // siendo bache completo (600 s); cada tarea de 5 min aporta su remanente
    // `300 − 120 = 180 s` como cortito. Total = bache + exceso.
    assert.equal(entry.totalSeconds, 10 * 60 + 2 * 180)
    assert.equal(entry.excessSeconds, 2 * 180)
    assert.deepEqual(entry.excessByPeriod, [
      { date: DATE, period: "morning", seconds: 2 * 180, justifiedSeconds: 0 },
    ])
  })

  it("una persona con SOLO exceso de plataforma se lista (R9.2)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("pedro.sosa", "Pedro Sosa", "pedro.sosa@grupokelsoft.com")
    await seedMember("u-alfa", "Pedro Sosa")
    // Dos iniciativas (una por período) con UN hueco de 9 min cada una: 0 baches.
    await upsertInitiative({ schemaId: "s3", name: "Init s3" })
    await upsertInitiative({ schemaId: "s4", name: "Init s4" })
    const seeds: Array<{ schemaId: string; eventId: number; endMin: number }> = [
      { schemaId: "s3", eventId: 300, endMin: 10 * 60 + 30 }, // 10:25–10:30
      { schemaId: "s3", eventId: 301, endMin: 10 * 60 + 44 }, // 10:39–10:44 → hueco 9 min
      { schemaId: "s4", eventId: 302, endMin: 15 * 60 + 30 }, // 15:25–15:30
      { schemaId: "s4", eventId: 303, endMin: 15 * 60 + 44 }, // 15:39–15:44 → hueco 9 min
    ]
    for (const seed of seeds) {
      await upsertDelivery({
        eventId: seed.eventId,
        schemaId: seed.schemaId,
        taskId: `t-${seed.eventId}`,
        rpcUsername: "pedro.sosa",
        rpcFullName: null,
        submittedAt: artIso(Math.floor(seed.endMin / 60), seed.endMin % 60),
        durationSeconds: 300,
      })
    }

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Pedro Sosa")
    assert.equal(person.bacheCount, 0)
    // Modelo intra (2026-11-13, M=120): cada tarea de 5 min aporta 180 s de
    // remanente y cada hueco de 9 min aporta G completo (540 s). Por período:
    // 2 tareas (360) + 1 hueco (540) = 900 s; dos períodos = 1800 s.
    assert.equal(person.excessSeconds, 2 * (2 * 180 + 9 * 60))
    assert.equal(person.totalSeconds, person.excessSeconds)
  })

  it("paridad planilla ↔ plataforma con el MISMO patrón", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    const member = await seedMember("u-alfa", "Juan Muñoz")
    // Planilla: MISMA tolerancia que el default de plataforma.
    const task = await insertTask("u-alfa", {
      title: "Planilla Paridad",
      maxGapToleranceSeconds: SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    })
    const spans = Array.from({ length: 11 }, (_, index) => {
      const startMin = 9 * 60 + 15 + index * 10
      const hm = (minutes: number): string =>
        `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
      return { memberId: member, date: DATE, start: hm(startMin), end: hm(startMin + 1) }
    })
    await insertSheetRows(
      task.id,
      spans.map((span, index) => ({
        memberId: span.memberId,
        date: span.date,
        result: "done" as const,
        timestampStart: `${DATE} ${span.start}`,
        timestampEnd: `${DATE} ${span.end}`,
        elapsedSeconds: 60,
        sortOrder: index + 1,
      })),
    )
    await seedCanonicalSupabase("s1", "juan.munoz", 400)

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Juan Muñoz")
    const sheets = person.tasks.find((entry) => entry.taskId === task.id)
    const platform = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(sheets && platform)

    assert.equal(sheets.excessSeconds, platform.excessSeconds, "mismo input → mismos números (R9.1)")
    assert.equal(sheets.excessSeconds, 5400)
    assert.deepEqual(sheets.excessByPeriod, platform.excessByPeriod)
  })

  it("paridad multi-día planilla ↔ plataforma: el MISMO patrón en 2 días da los MISMOS números (R9.1)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    const member = await seedMember("u-alfa", "Juan Muñoz")
    // Planilla: MISMA tolerancia que el default de plataforma.
    const task = await insertTask("u-alfa", {
      title: "Planilla Paridad Multi-día",
      maxGapToleranceSeconds: SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    })
    const hm = (minutes: number): string =>
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
    const rows = [25, 26].flatMap((day) => {
      const date = `2026-08-${String(day).padStart(2, "0")}`
      return Array.from({ length: 11 }, (_, index) => {
        const startMin = 9 * 60 + 15 + index * 10
        return {
          memberId: member,
          date,
          result: "done" as const,
          timestampStart: `${date} ${hm(startMin)}`,
          timestampEnd: `${date} ${hm(startMin + 1)}`,
          elapsedSeconds: 60,
          sortOrder: index + 1,
        }
      })
    })
    await insertSheetRows(task.id, rows)
    await seedCanonicalSupabase("s1", "juan.munoz", 700, [25, 26])

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Juan Muñoz")
    const sheets = person.tasks.find((entry) => entry.taskId === task.id)
    const platform = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(sheets && platform)

    assert.equal(sheets.excessSeconds, 10800, "planilla suma los dos días sin tope")
    assert.equal(sheets.excessSeconds, platform.excessSeconds, "mismo input multi-día → mismos números (R9.1)")
    assert.deepEqual(sheets.excessByPeriod, platform.excessByPeriod)
  })

  it("el hueco cubierto por OTRA iniciativa no aporta exceso", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("ana.gomez", "Ana Gómez", "ana.gomez@grupokelsoft.com")
    await seedMember("u-alfa", "Ana Gómez")
    await upsertInitiative({ schemaId: "s1", name: "Init s1" })
    await upsertInitiative({ schemaId: "s2", name: "Init s2" })
    // s1: hueco A 09:20→09:24 (4 min, CUBIERTO por s2) y hueco B 09:29→09:33
    // (4 min, sin cobertura) → solo B aporta exceso.
    for (const [index, endMin] of [9 * 60 + 20, 9 * 60 + 29, 9 * 60 + 38].entries()) {
      await upsertDelivery({
        eventId: 500 + index,
        schemaId: "s1",
        taskId: `t-${index}`,
        rpcUsername: "ana.gomez",
        rpcFullName: null,
        submittedAt: artIso(Math.floor(endMin / 60), endMin % 60),
        durationSeconds: 300,
      })
    }
    // s2: trabajo 09:20–09:25 → cubre el hueco A de s1.
    await upsertDelivery({
      eventId: 510,
      schemaId: "s2",
      taskId: "t-cover",
      rpcUsername: "ana.gomez",
      rpcFullName: null,
      submittedAt: artIso(9, 25),
      durationSeconds: 300,
    })

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Ana Gómez")
    const s1 = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(s1)
    // Modelo intra (2026-11-13, M=120): las tareas de 5 min aportan 180 s cada
    // una; la que pisa el trabajo de s2 pierde su remanente por la cobertura, y
    // el hueco B (4 min, sin cobertura) aporta 240 s. Total = 180 + 240 + 180.
    assert.equal(s1.excessSeconds, 600)
  })

  it("regresión multi-día con bucket PARCIAL: plataforma == planilla == persistido (R2/R6.1/R9.1)", async () => {
    await seedUser("u-alfa", "alfa", "Alfa")
    await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
    const member = await seedMember("u-alfa", "Juan Muñoz")

    // Día 25 PARCIAL: 6 entregas de 1 min cada 10 min desde 09:15 → 5 huecos de
    // 9 min → 5 × 540 = 2700 s (< tope de 1 h; G completo, sin restar M). Día 26
    // DENSO: una entrega back-to-back de 45 min → sin huecos → 0 exceso. El tope
    // de 3600 NO enmascara el día parcial: es el caso que el bug multiplicaba
    // por los días de actividad (2) → 3600 (cap), y que el test saturado no
    // detectaba.
    await upsertInitiative({ schemaId: "s1", name: "Init s1" })
    let eventId = 900
    for (let index = 0; index < 6; index++) {
      const endMin = 9 * 60 + 15 + index * 10 + 1
      await upsertDelivery({
        eventId: eventId++,
        schemaId: "s1",
        taskId: `t-${index}`,
        rpcUsername: "juan.munoz",
        rpcFullName: null,
        submittedAt: artIsoOn(25, Math.floor(endMin / 60), endMin % 60),
        durationSeconds: 60,
      })
    }
    await upsertDelivery({
      eventId: eventId++,
      schemaId: "s1",
      taskId: "t-dense",
      rpcUsername: "juan.munoz",
      rpcFullName: null,
      submittedAt: artIsoOn(26, 10, 0),
      durationSeconds: 45 * 60,
    })

    // Planilla: MISMA tolerancia que el default de plataforma, MISMOS patrones.
    const task = await insertTask("u-alfa", {
      title: "Planilla Parcial Multi-día",
      maxGapToleranceSeconds: SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    })
    const hm = (minutes: number): string =>
      `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`
    const rows = Array.from({ length: 6 }, (_, index) => {
      const startMin = 9 * 60 + 15 + index * 10
      return {
        memberId: member,
        date: "2026-08-25",
        result: "done" as const,
        timestampStart: `2026-08-25 ${hm(startMin)}`,
        timestampEnd: `2026-08-25 ${hm(startMin + 1)}`,
        elapsedSeconds: 60,
        sortOrder: index + 1,
      }
    })
    rows.push({
      memberId: member,
      date: "2026-08-26",
      result: "done" as const,
      timestampStart: `2026-08-26 ${hm(9 * 60 + 15)}`,
      timestampEnd: `2026-08-26 ${hm(10 * 60)}`,
      elapsedSeconds: 45 * 60,
      sortOrder: 100,
    })
    await insertSheetRows(task.id, rows)

    const groups = (await getSupervisorBachesOverview("u-alfa", WEEK_FROM, WEEK_TO)).groups
    const person = personOf(groups, "Juan Muñoz")
    const sheets = person.tasks.find((entry) => entry.taskId === task.id)
    const platform = person.tasks.find((entry) => entry.taskId === "supabase:s1")
    assert.ok(sheets && platform)

    // El bug multiplicaba el bucket parcial por los 2 días de actividad → 3600.
    assert.equal(platform.excessSeconds, 2700, "el día parcial NO se multiplica por los días de actividad")
    assert.equal(platform.totalSeconds, 2700, "total = bache + exceso (R6.1)")
    assert.deepEqual(platform.excessByPeriod, [{ date: "2026-08-25", period: "morning", seconds: 2700, justifiedSeconds: 0 }])
    // Paridad (2026-09-30): MISMA regla en ambas fuentes → la planilla da el
    // mismo cortito inter (5 × 540 = 2700); la fila larga del 08-26 (45 min,
    // remanente ≥ 600) es un BACHE intra, no exceso.
    assert.equal(sheets.excessSeconds, 2700, "planilla: INTER cortito = G completo (5 × 540)")
    assert.equal(sheets.excessSeconds, platform.excessSeconds, "planilla == plataforma (R9.1)")
    assert.deepEqual(sheets.excessByPeriod, [{ date: "2026-08-25", period: "morning", seconds: 2700, justifiedSeconds: 0 }])

    // Persistido (082): el fold del agregado da el MISMO número.
    await recomputeDeliveryDaily("s1", ["2026-08-25", "2026-08-26"])
    const persisted = await listGapExcessBucketsByRange("2026-08-25", "2026-08-26", ["supabase:s1"])
    const persistedTotal = persisted.reduce((sum, bucket) => sum + bucket.excessSeconds, 0)
    assert.equal(persistedTotal, 2700, "persistido == plataforma == planilla")
  })
})
