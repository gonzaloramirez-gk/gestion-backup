/**
 * Paridad chunk vs no-chunk del overview de baches.
 *
 * El overview materializa el rango entero en memoria (filas de planilla +
 * entregas Supabase). Un mes completo tumbaba el proceso por OOM; el fix
 * trocea el rango en chunks de días y MERGEA los `BacheCelulaGroup[]`.
 *
 * La propiedad dura: para el MISMO rango, calcularlo de una sola pasada vs
 * partido en chunks debe dar EXACTAMENTE el mismo resultado (deep equal).
 * El merge reconoce la semántica del motor (clamps por fecha/período, orden
 * DESC, "Sin célula" al final) en vez de sumar a ciegas.
 *
 * Se corre con `OVERVIEW_CHUNK_DAYS` grande (1 chunk = camino histórico) vs
 * `1` (un chunk por día) sobre la MISMA BD sembrada.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import {
  BACHES_CHUNK_DAYS,
  bachesChunkDays,
  getPmBachesOverview,
  loadBachesOverview,
  mergeBacheGroups,
  resolveBachesRange,
  type BacheCelulaGroup,
  type BachePersonEntry,
  type BacheTaskEntry,
} from "@/lib/services/baches-overview"
import { upsertDelivery, upsertInitiative, listDeliveriesByRange } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { createJustification } from "@/lib/db/repos/gap-justifications"
import { addDays } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client
const PREV_CHUNK = process.env.OVERVIEW_CHUNK_DAYS

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

/** Corre `fn` con la granularidad de chunk pedida y restaura el env al salir. */
async function withChunkDays<T>(days: number, fn: () => Promise<T>): Promise<T> {
  process.env.OVERVIEW_CHUNK_DAYS = String(days)
  try {
    return await fn()
  } finally {
    if (PREV_CHUNK === undefined) delete process.env.OVERVIEW_CHUNK_DAYS
    else process.env.OVERVIEW_CHUNK_DAYS = PREV_CHUNK
  }
}

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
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

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

type SeedRow = { memberId: string; date: string; start: string; end: string; sortOrder: number }

async function seedRows(taskId: string, rows: SeedRow[]): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row) => ({
      memberId: row.memberId,
      date: row.date,
      result: "done",
      timestampStart: `${row.date} ${row.start}`,
      timestampEnd: `${row.date} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: row.sortOrder,
    })),
  )
}

/** Un bache entre-tareas: 09:00–09:05 y 09:30–09:32 → hueco 09:05→09:30. */
function bacheRow(memberId: string, date: string, sortOrder: number, secondAt = "09:30:00"): SeedRow[] {
  return [
    { memberId, date, start: "09:00:00", end: "09:05:00", sortOrder },
    { memberId, date, start: secondAt, end: "09:32:00", sortOrder: sortOrder + 1 },
  ]
}

// ---------------------------------------------------------------------------
// bachesChunkDays — override de test
// ---------------------------------------------------------------------------

describe("bachesChunkDays — tamaño de chunk", () => {
  it("default de producción = BACHES_CHUNK_DAYS", () => {
    delete process.env.OVERVIEW_CHUNK_DAYS
    assert.equal(bachesChunkDays(), BACHES_CHUNK_DAYS)
    assert.equal(BACHES_CHUNK_DAYS, 7)
  })

  it("override válido se respeta; inválido cae al default", () => {
    process.env.OVERVIEW_CHUNK_DAYS = "1"
    assert.equal(bachesChunkDays(), 1)
    process.env.OVERVIEW_CHUNK_DAYS = "0"
    assert.equal(bachesChunkDays(), BACHES_CHUNK_DAYS)
    process.env.OVERVIEW_CHUNK_DAYS = "no-numero"
    assert.equal(bachesChunkDays(), BACHES_CHUNK_DAYS)
    delete process.env.OVERVIEW_CHUNK_DAYS
  })
})

// ---------------------------------------------------------------------------
// Cambio A — clamp del preset `mes`
// ---------------------------------------------------------------------------

describe("resolveBachesRange — clamp del preset mes", () => {
  it("un mes calendario (≤ 31 días) NO se recorta: septiembre = 30 días intactos", () => {
    const range = resolveBachesRange({ periodo: "mes", ref: "2026-09-15" })
    assert.equal(range.desde, "2026-09-01")
    assert.equal(range.hasta, "2026-09-30")
    assert.equal(range.periodo, "mes")
    assert.equal(range.rangeError, null)
  })

  it("el clamp del mes usa el MISMO tope visible que el personalizado", () => {
    // 31 días: entra justo (día 1 → día 31 inclusive = 31 días).
    const range = resolveBachesRange({ periodo: "mes", ref: "2026-08-30" })
    assert.equal(range.desde, "2026-08-01")
    assert.equal(range.hasta, "2026-08-31")
  })
})

// ---------------------------------------------------------------------------
// Paridad end-to-end (BD) — el test que no puede faltar
// ---------------------------------------------------------------------------

const D1 = "2026-09-01" // martes
const D2 = "2026-09-02"
const D3 = "2026-09-03"
const D4 = "2026-09-04"
const D5 = "2026-09-05"

async function seedScenario(): Promise<void> {
  await seedUser("u-alfa", "alfa", "Alfa")
  await seedUser("u-beta", "beta", "Beta")
  await seedUser("u-solo", "solo", null)
  const ana = await seedMember("u-alfa", "Ana Perez")
  const bruno = await seedMember("u-alfa", "Bruno Diaz")
  const carla = await seedMember("u-beta", "Carla Ruiz")
  const solo = await seedMember("u-solo", "Solo Suelt")
  // Task A: Ana/Bruno con baches en días distintos. Task B: cobertura
  // cross-task de Ana el día D3.
  const taskA = await insertTask("u-alfa", { title: "Planilla A" })
  const taskB = await insertTask("u-alfa", { title: "Planilla B", maxGapToleranceSeconds: 600 })
  await seedRows(taskA.id, [
    // D1: Ana un bache (hueco 25 min).
    ...bacheRow(ana, D1, 1),
    // D1: Bruno un bache.
    ...bacheRow(bruno, D1, 10),
    // D3: Ana un bache que en realidad está cubierto por task B (switch).
    ...bacheRow(ana, D3, 20),
    // D5: Ana bache en el ÚLTIMO día (chunk propio si size=1).
    ...bacheRow(ana, D5, 30),
    // D2 sin datos (día vacío dentro del rango).
    // Beta: bache en D2.
    ...bacheRow(carla, D2, 40),
    // Sin célula: bache en D4.
    ...bacheRow(solo, D4, 50),
  ])
  // Cobertura cross-task el D3: una fila de B pisa el hueco de A.
  await seedRows(taskB.id, [{ memberId: ana, date: D3, start: "09:10:00", end: "09:20:00", sortOrder: 1 }])

  // Justificación de VENTANA anclada al bache de Ana en D5 (último chunk con
  // size=1, primer chunk con size=7): debe resolver igual en ambos caminos.
  await createJustification({
    taskId: taskA.id,
    memberId: ana,
    gapDate: D5,
    windowFrom: "09:05",
    windowTo: "09:30",
    minutes: 10,
    motive: "Reunión externa",
    authorUserId: "u-alfa",
    link: null,
  })

  // Plataforma: Juan con baches en D1 (primer chunk) y D5 (último chunk).
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
  await seedMember("u-alfa", "Juan Muñoz")
  await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  let eventId = 1
  for (const day of [D1, D5]) {
    await upsertDelivery({
      eventId: eventId++,
      schemaId: "s1",
      taskId: "t1",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: `${day}T12:05:00.000Z`, // 09:05 ART
      durationSeconds: 300,
    })
    await upsertDelivery({
      eventId: eventId++,
      schemaId: "s1",
      taskId: "t2",
      rpcUsername: "juan.munoz",
      rpcFullName: "Juan Muñoz",
      submittedAt: `${day}T12:30:00.000Z`, // 09:30 ART
      durationSeconds: 600,
    })
  }
}

describe("paridad chunk vs no-chunk (BD, end-to-end)", () => {
  it("rango de 5 días: 1 chunk vs 1 día por chunk → MISMO BacheCelulaGroup[]", async () => {
    await seedScenario()
    const single = await withChunkDays(1000, () => getPmBachesOverview(D1, D5))
    const chunked = await withChunkDays(1, () => getPmBachesOverview(D1, D5))
    assert.deepEqual(chunked, single)
  })

  it("rango que entra en 1 chunk por default (semana) → camino sin merge idéntico", async () => {
    await seedScenario()
    // Sin override: la semana cabe en un chunk de 7 → no se mergea nada.
    const def = await getPmBachesOverview(D1, D5)
    const explicitlySingle = await withChunkDays(1000, () => getPmBachesOverview(D1, D5))
    assert.deepEqual(def, explicitlySingle)
  })

  it("rango de exactamente 2 chunks (size=2) → paridad", async () => {
    await seedScenario()
    const single = await withChunkDays(1000, () => getPmBachesOverview(D1, D5))
    const twoChunks = await withChunkDays(2, () => getPmBachesOverview(D1, D5))
    assert.deepEqual(twoChunks, single)
  })

  it("cruce de borde de semana y día sin datos: la paridad se mantiene", async () => {
    await seedScenario()
    // 2026-09-06 es domingo, 2026-09-07 lunes: cruza el borde semanal.
    const desde = D4
    const hasta = addDays(D4, 4) // D4..D8 (con D6/D7 sin datos)
    const single = await withChunkDays(1000, () => getPmBachesOverview(desde, hasta))
    const chunked = await withChunkDays(1, () => getPmBachesOverview(desde, hasta))
    assert.deepEqual(chunked, single)
  })

  it("totales de grupo = suma de sus personas, y orden estable tras el merge", async () => {
    await seedScenario()
    const chunked = await withChunkDays(1, () => getPmBachesOverview(D1, D5))
    for (const group of chunked) {
      assert.equal(group.totalSeconds, group.persons.reduce((s, p) => s + p.totalSeconds, 0))
      assert.equal(group.netSeconds, group.persons.reduce((s, p) => s + p.netSeconds, 0))
      assert.equal(group.bacheCount, group.persons.reduce((s, p) => s + p.bacheCount, 0))
      assert.equal(group.excessSeconds, group.persons.reduce((s, p) => s + p.excessSeconds, 0))
      assert.equal(group.switchSeconds, group.persons.reduce((s, p) => s + p.switchSeconds, 0))
      for (const person of group.persons) {
        assert.equal(person.netSeconds, person.tasks.reduce((s, t) => s + t.netSeconds, 0))
        assert.equal(person.totalSeconds, person.tasks.reduce((s, t) => s + t.totalSeconds, 0))
      }
    }
    // Orden: grupos DESC por neto, "Sin célula" siempre al final.
    const last = chunked[chunked.length - 1]
    if (last) assert.equal(last.celula, null)
    for (let i = 1; i < chunked.length - 1; i++) {
      assert.ok(chunked[i - 1].netSeconds >= chunked[i].netSeconds)
    }
    // Personas DESC por neto dentro de cada grupo.
    for (const group of chunked) {
      for (let i = 1; i < group.persons.length; i++) {
        assert.ok(group.persons[i - 1].netSeconds >= group.persons[i].netSeconds)
      }
    }
  })

  it("la persona con baches en DOS chunks distintos preserva el orden cronológico", async () => {
    await seedScenario()
    const chunked = await withChunkDays(1, () => getPmBachesOverview(D1, D5))
    const alfa = chunked.find((g) => g.celula === "Alfa")
    assert.ok(alfa)
    const ana = alfa.persons.find((p) => p.displayName === "Ana Perez")
    assert.ok(ana)
    const taskA = ana.tasks.find((t) => t.taskTitle === "Planilla A")
    assert.ok(taskA)
    const dates = taskA.baches.map((b) => b.date)
    assert.deepEqual(dates, [...dates].sort()) // ascendente
    // El bache justificado del último día DEBE seguir marcado tras el merge.
    const justified = taskA.baches.find((b) => b.date === D5)
    assert.ok(justified)
    assert.equal(justified.justified, true)
    assert.equal(justified.justificationMotive, "Reunión externa")
  })

  // El dashboard PM pasa `preloadedDeliveries` (las del RANGO entero) para no
  // duplicar el query. Con el chunking, el camino con preload PARTICIONA ese
  // array en memoria por chunk; el camino sin preload consulta por chunk. Ambos
  // deben dar EXACTAMENTE el mismo resultado (y coincidir con el camino de un
  // solo chunk que es el histórico).
  it("preloadedDeliveries (rango entero) == sin preload, en 1 chunk y en N chunks", async () => {
    await seedScenario()
    const range = await listDeliveriesByRange(D1, D5)

    const noPreloadSingle = await withChunkDays(1000, () =>
      loadBachesOverview(D1, D5, null),
    )
    const preloadSingle = await withChunkDays(1000, () =>
      loadBachesOverview(D1, D5, null, { preloadedDeliveries: range }),
    )
    assert.deepEqual(preloadSingle, noPreloadSingle)

    const noPreloadChunked = await withChunkDays(1, () =>
      loadBachesOverview(D1, D5, null),
    )
    const preloadChunked = await withChunkDays(1, () =>
      loadBachesOverview(D1, D5, null, { preloadedDeliveries: range }),
    )
    // Preload vs no-preload con el MISMO chunking.
    assert.deepEqual(preloadChunked, noPreloadChunked)
    // Y el chunking sigue siendo paridad del camino histórico.
    assert.deepEqual(preloadChunked, preloadSingle)
  })
})

// ---------------------------------------------------------------------------
// Paridad pura de mergeBacheGroups (sin BD) — casos sintéticos de clamp
// ---------------------------------------------------------------------------

function task(id: string, overrides: Partial<BacheTaskEntry> = {}): BacheTaskEntry {
  return {
    taskId: id,
    taskTitle: id,
    totalSeconds: 0,
    bacheCount: 0,
    justifiedSeconds: 0,
    justifiedCount: 0,
    partialCount: 0,
    excessSeconds: 0,
    justifiedExcessSeconds: 0,
    excessByPeriod: [],
    netSeconds: 0,
    netCount: 0,
    baches: [],
    switches: [],
    switchCount: 0,
    switchSeconds: 0,
    ...overrides,
  }
}

function person(key: string, tasks: BacheTaskEntry[], overrides: Partial<BachePersonEntry> = {}): BachePersonEntry {
  return {
    key,
    displayName: key,
    totalSeconds: 0,
    bacheCount: 0,
    justifiedSeconds: 0,
    justifiedCount: 0,
    partialCount: 0,
    excessSeconds: 0,
    justifiedExcessSeconds: 0,
    netSeconds: 0,
    netCount: 0,
    switchCount: 0,
    switchSeconds: 0,
    tasks,
    ...overrides,
  }
}

function group(celula: string | null, persons: BachePersonEntry[]): BacheCelulaGroup {
  return {
    celula,
    totalSeconds: 0,
    bacheCount: 0,
    justifiedSeconds: 0,
    justifiedCount: 0,
    partialCount: 0,
    excessSeconds: 0,
    justifiedExcessSeconds: 0,
    netSeconds: 0,
    netCount: 0,
    switchCount: 0,
    switchSeconds: 0,
    persons,
  }
}

describe("mergeBacheGroups — reconstrucción exacta de clamps", () => {
  it("no suma netSeconds de tarea a ciegas: el clamp max(0, exceso−justExc) se re-deriva", () => {
    // Chunk A: exceso 600 s, sin justificar → net = max(0, 600−0) = 600.
    // Chunk B: exceso 500 s, exceso justificado 500 (bucket completo) → net 0.
    // Merge: exceso 1100, justificado 500 → net = max(0, 1100−500) = 600. La
    // suma directa de netos daría 600 (mismo caso con justificado ≤ exceso);
    // lo importante es que el neto sale del clamp GLOBAL sobre los buckets
    // mergeados, no de sumar valores ya clampados por chunk.
    const chunkA = group(null, [
      person("p1", [task("tA", { excessByPeriod: [{ date: "2026-09-01", period: "morning", seconds: 600, justifiedSeconds: 0 }] })]),
    ])
    const chunkB = group(null, [
      person("p1", [
        task("tA", {
          justifiedExcessSeconds: 500,
          excessByPeriod: [{ date: "2026-09-02", period: "morning", seconds: 500, justifiedSeconds: 0 }],
        }),
      ]),
    ])
    const merged = mergeBacheGroups([[chunkA], [chunkB]])
    assert.equal(merged.length, 1)
    const mergedTask = merged[0].persons[0].tasks[0]
    assert.equal(mergedTask.excessSeconds, 1100)
    assert.equal(mergedTask.justifiedExcessSeconds, 500)
    assert.equal(mergedTask.excessByPeriod.length, 2)
    // net = max(0, 1100 − 500) = 600 (clamp GLOBAL, no la suma de netos).
    assert.equal(mergedTask.netSeconds, 600)
  })

  it("concatena baches/switches/excessByPeriod y suma los conteos", () => {
    const b1 = { date: "2026-09-01", from: "2026-09-01 09:05:00", to: "2026-09-01 09:30:00", seconds: 1500, justified: false, justificationMotive: null }
    const b2 = { date: "2026-09-02", from: "2026-09-02 10:05:00", to: "2026-09-02 10:10:00", seconds: 300, justified: false, justificationMotive: null }
    const b3 = { date: "2026-09-02", from: "2026-09-02 11:00:00", to: "2026-09-02 11:15:00", seconds: 900, justified: false, justificationMotive: null }
    const chunkA = group("Alfa", [
      person("p1", [
        task("tA", {
          baches: [b1],
          switches: [{ date: "2026-09-01", from: "a", to: "b", seconds: 60, coveredBy: ["X"] }],
          switchCount: 1,
          switchSeconds: 60,
        }),
      ]),
    ])
    const chunkB = group("Alfa", [
      person("p1", [task("tA", { baches: [b2, b3] })]),
    ])
    const merged = mergeBacheGroups([[chunkA], [chunkB]])
    const mergedTask = merged[0].persons[0].tasks[0]
    assert.equal(mergedTask.baches.length, 3)
    assert.equal(mergedTask.bacheCount, 3)
    // netCount cuenta residuos ≥ BACHE_MIN_SECONDS (600): b2 (300 s) NO cuenta.
    assert.equal(mergedTask.netCount, 2)
    assert.equal(mergedTask.totalSeconds, 2700)
    assert.equal(mergedTask.netSeconds, 2400)
    assert.equal(mergedTask.switchCount, 1)
    assert.equal(mergedTask.switchSeconds, 60)
    assert.deepEqual(mergedTask.baches.map((b) => b.date), ["2026-09-01", "2026-09-02", "2026-09-02"])
  })

  it("merge no muta la salida de los chunks (contrato puro)", () => {
    const bache = { date: "2026-09-01", from: "a", to: "b", seconds: 100, justified: false, justificationMotive: null }
    const original = group("Alfa", [person("p1", [task("tA", { baches: [bache] })])])
    const snapshot = structuredClone(original)
    mergeBacheGroups([[original]])
    // El merge trabajó sobre copias; el input conserva sus valores (incluidos
    // los derivados en 0 del fixture, que el merge NO escribe de vuelta).
    assert.deepEqual(original, snapshot)
  })

  it("ordena personas DESC por neto y deja 'Sin célula' al final", () => {
    const lowBache = { date: "2026-09-01", from: "a", to: "b", seconds: 100, justified: false, justificationMotive: null }
    const highBache = { date: "2026-09-01", from: "a", to: "b", seconds: 900, justified: false, justificationMotive: null }
    const soloBache = { date: "2026-09-01", from: "a", to: "b", seconds: 500, justified: false, justificationMotive: null }
    const alfa = group("Alfa", [person("low", [task("t", { baches: [lowBache] })]), person("high", [task("t", { baches: [highBache] })])])
    const sinCelula = group(null, [person("solo", [task("t", { baches: [soloBache] })])])
    const merged = mergeBacheGroups([[alfa], [sinCelula]])
    assert.deepEqual(merged.map((g) => g.celula), ["Alfa", null])
    assert.deepEqual(merged[0].persons.map((p) => p.key), ["high", "low"])
  })

  it("excessByPeriod del MISMO día queda en orden canónico morning→afternoon", () => {
    // Chunks distintos aportan el mismo día; al mergear, el orden NO puede ser
    // alfabético (localeCompare daría afternoon primero) sino el natural del
    // motor (EXCESS_PERIODS_SEC). Regresión: con localeCompare la paridad
    // chunk vs no-chunk fallaba con los mismos valores en otro orden.
    const day = "2026-09-01"
    const chunkA = group(null, [
      person("p1", [
        task("tA", { excessByPeriod: [{ date: day, period: "afternoon", seconds: 300, justifiedSeconds: 0 }] }),
      ]),
    ])
    const chunkB = group(null, [
      person("p1", [
        task("tA", { excessByPeriod: [{ date: day, period: "morning", seconds: 500, justifiedSeconds: 0 }] }),
      ]),
    ])
    const merged = mergeBacheGroups([[chunkA], [chunkB]])
    assert.deepEqual(
      merged[0].persons[0].tasks[0].excessByPeriod.map((b) => b.period),
      ["morning", "afternoon"],
    )
  })
})
