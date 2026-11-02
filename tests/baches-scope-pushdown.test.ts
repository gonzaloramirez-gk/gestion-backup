/**
 * Paridad scope-pushdown del overview de baches: ON vs OFF con el MISMO scope.
 *
 * `/members/baches` corre con el scope del supervisor (SU célula). El pushdown
 * empuja ese scope a la base (sheet rows por `member_id IN (…)`) y a la memoria
 * (entregas ya matcheadas), ANTES de los motores, para no procesar datos de toda
 * la empresa. Es SOLO rendimiento: el resultado debe ser idéntico al camino de
 * rango completo con el MISMO `scopeCelulas`.
 *
 * La referencia correcta es `pushdown ON == pushdown OFF` (mismo scope), NO
 * "scoped == unscoped-filtrado-por-célula". Esa segunda igualdad ya difería
 * ANTES de este cambio para una persona con members en más de una célula:
 * `aggregateBachesOverview` → `ensurePerson` descarta al member con
 * `!inScope(member.celula)` desde siempre, así que la corrida con scope deja
 * fuera los aportes del member fuera de scope mientras la corrida sin scope los
 * atribuye a la célula del primer member visto. Ese gate es PRE-EXISTENTE, no
 * una regresión del pushdown (en la data real: 0 personIds en más de una
 * célula). Con el seed SIN persona compartida la igualdad scoped-vs-unscoped sí
 * vale y también se cubre.
 *
 * Toggle: `BACHES_SCOPE_PUSHDOWN=0` desactiva el pushdown (default ON).
 * Chunking: `OVERVIEW_CHUNK_DAYS` (default 7; `1` = un chunk por día).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { loadBachesOverview } from "@/lib/services/baches-overview"
import { listDeliveriesByRange, listDeliveriesByRangeForUsernames, upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { upsertRpcPersonLink } from "@/lib/db/repos/rpc-links"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const C1 = "Celula Uno"
const C2 = "Celula Dos"

const D1 = "2026-09-01"
const D2 = "2026-09-02"

const PERSON_SHARED = "persona.compartida"
const PERSON_C1 = "persona.c1"
const PERSON_C2 = "persona.c2"

const MEMBER_C1_SHARED = "m-c1-shared"
const MEMBER_C2_SHARED = "m-c2-shared"
const MEMBER_C1_SOLO = "m-c1-solo"
const MEMBER_C2_SOLO = "m-c2-solo"

const PREV_CHUNK = process.env.OVERVIEW_CHUNK_DAYS
const PREV_PUSHDOWN = process.env.BACHES_SCOPE_PUSHDOWN

let db: Client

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

/** Corre `fn` con el pushdown prendido/apagado y restaura el env al salir. */
async function withPushdown<T>(enabled: boolean, fn: () => Promise<T>): Promise<T> {
  process.env.BACHES_SCOPE_PUSHDOWN = enabled ? "1" : "0"
  try {
    return await fn()
  } finally {
    if (PREV_PUSHDOWN === undefined) delete process.env.BACHES_SCOPE_PUSHDOWN
    else process.env.BACHES_SCOPE_PUSHDOWN = PREV_PUSHDOWN
  }
}

async function seedUser(id: string, username: string, celula: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?)",
    args: [id, username, celula, new Date().toISOString()],
  })
}

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

/** Member con link global EXPLÍCITO (raw: evita el recluster de `insertMember`). */
async function seedMemberRow(id: string, userId: string, personId: string, name: string): Promise<void> {
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
          VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
    args: [id, userId, personId, name],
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
function bacheRow(memberId: string, date: string, sortOrder: number): SeedRow[] {
  return [
    { memberId, date, start: "09:00:00", end: "09:05:00", sortOrder },
    { memberId, date, start: "09:30:00", end: "09:32:00", sortOrder: sortOrder + 1 },
  ]
}

/** Art 09:00–09:05 y 09:30–09:35 (submitted_at = FIN del intervalo). */
function supabaseBacheDeliveries(): Array<{ submittedAt: string; duration: number }> {
  return [
    { submittedAt: `${D2}T12:05:00.000Z`, duration: 300 },
    { submittedAt: `${D2}T12:35:00.000Z`, duration: 300 },
  ]
}

/** Linkea y siembra un bache Supabase del D2 para el username dado. */
async function seedSupabaseBache(
  startEventId: number,
  username: string,
  personId: string,
  taskId: string,
  fullName: string,
): Promise<number> {
  await upsertRpcPersonLink(username, personId, null)
  let eventId = startEventId
  for (const { submittedAt, duration } of supabaseBacheDeliveries()) {
    await upsertDelivery({
      eventId: eventId++,
      schemaId: "sch-supa",
      taskId,
      rpcUsername: username,
      rpcFullName: fullName,
      submittedAt,
      durationSeconds: duration,
    })
  }
  return eventId
}

/**
 * Dos células INDEPENDIENTES (sin persona compartida): cada una con su persona,
 * member, tarea, bache de planilla (D1), bache del segundo día (D2) y bache
 * Supabase (D2).
 */
async function seedIndependentCells(): Promise<void> {
  await seedUser("u-c1", "sup-c1", C1)
  await seedUser("u-c2", "sup-c2", C2)
  await seedPerson(PERSON_C1, "Persona C1")
  await seedPerson(PERSON_C2, "Persona C2")
  await seedMemberRow(MEMBER_C1_SOLO, "u-c1", PERSON_C1, "Solo C1")
  await seedMemberRow(MEMBER_C2_SOLO, "u-c2", PERSON_C2, "Solo C2")

  const taskC1 = await insertTask("u-c1", { title: "Planilla C1" })
  const taskC2 = await insertTask("u-c2", { title: "Planilla C2" })
  await seedRows(taskC1.id, [...bacheRow(MEMBER_C1_SOLO, D1, 1), ...bacheRow(MEMBER_C1_SOLO, D2, 10)])
  await seedRows(taskC2.id, [...bacheRow(MEMBER_C2_SOLO, D1, 1), ...bacheRow(MEMBER_C2_SOLO, D2, 10)])

  await upsertInitiative({ schemaId: "sch-supa", name: "Init Supabase" })
  let eventId = 1
  eventId = await seedSupabaseBache(eventId, "solo.c1", PERSON_C1, "t-c1", "Persona C1")
  await seedSupabaseBache(eventId, "solo.c2", PERSON_C2, "t-c2", "Persona C2")
}

/**
 * Persona en DOS células (dos members, mismo `personId`). `task-bache` (creada
 * antes) tiene el bache del member de C1; `task-cover` (otra tarea, tolerancia
 * intra default) tiene la fila del member de C2 que lo cubre → switch, y su
 * propio exceso (600 s − M). Es el caso adverso para la paridad ON==OFF: el
 * member fuera de scope aporta emisión propia además de cobertura.
 */
async function seedSharedCoverPerson(): Promise<void> {
  await seedUser("u-c1", "sup-c1", C1)
  await seedUser("u-c2", "sup-c2", C2)
  await seedPerson(PERSON_SHARED, "Persona Compartida")
  await seedPerson(PERSON_C1, "Persona C1")
  await seedPerson(PERSON_C2, "Persona C2")

  await seedMemberRow(MEMBER_C1_SHARED, "u-c1", PERSON_SHARED, "Shared C1")
  await seedMemberRow(MEMBER_C2_SHARED, "u-c2", PERSON_SHARED, "Shared C2")
  await seedMemberRow(MEMBER_C1_SOLO, "u-c1", PERSON_C1, "Solo C1")
  await seedMemberRow(MEMBER_C2_SOLO, "u-c2", PERSON_C2, "Solo C2")

  const taskBache = await insertTask("u-c1", { title: "Planilla Bache" })
  const taskCover = await insertTask("u-c1", { title: "Planilla Cover" })
  // Orden explícito por created_at (listTasks ordena por created_at, id) para
  // que el personKey compartido quede atribuido a C1 (primer member visto).
  await db.execute({
    sql: "UPDATE tasks SET created_at = ? WHERE id = ?",
    args: ["2026-01-01T00:00:00.000Z", taskBache.id],
  })
  await db.execute({
    sql: "UPDATE tasks SET created_at = ? WHERE id = ?",
    args: ["2026-01-02T00:00:00.000Z", taskCover.id],
  })

  await seedRows(taskBache.id, [
    // D1: bache del member C1 de la persona compartida (hueco 09:05→09:30).
    ...bacheRow(MEMBER_C1_SHARED, D1, 1),
    // D2: bache de C1 en el SEGUNDO día (fuerza el 2do chunk con chunk=1).
    ...bacheRow(MEMBER_C1_SOLO, D2, 10),
  ])
  await seedRows(taskCover.id, [
    // D1: fila del member C2 de la MISMA persona que cubre el hueco (otra tarea).
    { memberId: MEMBER_C2_SHARED, date: D1, start: "09:10:00", end: "09:20:00", sortOrder: 1 },
    // D1: bache propio de C2 (fuera del scope de C1).
    ...bacheRow(MEMBER_C2_SOLO, D1, 10),
  ])

  await upsertInitiative({ schemaId: "sch-supa", name: "Init Supabase" })
  let eventId = 1
  eventId = await seedSupabaseBache(eventId, "shared.user", PERSON_SHARED, "t-shared", "Persona Compartida")
  await seedSupabaseBache(eventId, "solo.c2", PERSON_C2, "t-c2", "Persona C2")
}

describe("scope pushdown — ON vs OFF con el MISMO scope", () => {
  it("persona compartida entre células: [C1] y [C2] ON == OFF (default y 1-día-por-chunk)", async () => {
    await seedSharedCoverPerson()

    for (const celula of [C1, C2]) {
      const onDefault = await withPushdown(true, () => loadBachesOverview(D1, D2, [celula]))
      const offDefault = await withPushdown(false, () => loadBachesOverview(D1, D2, [celula]))
      assert.deepEqual(onDefault, offDefault)

      const onChunked = await withChunkDays(1, () =>
        withPushdown(true, () => loadBachesOverview(D1, D2, [celula])),
      )
      const offChunked = await withChunkDays(1, () =>
        withPushdown(false, () => loadBachesOverview(D1, D2, [celula])),
      )
      assert.deepEqual(onChunked, offChunked)
    }

    // El edge no es vacuo: en [C1] la persona compartida aparece y su hueco del
    // D1 viaja como switch (cobertura de su member de C2), no como bache.
    const c1 = await withPushdown(true, () => loadBachesOverview(D1, D2, [C1]))
    const shared = c1.find((g) => g.celula === C1)?.persons.find((p) => p.key === PERSON_SHARED)
    assert.ok(shared, "la persona compartida aparece en C1")
    assert.ok(shared.tasks.some((t) => t.switches.length > 0), "el hueco compartido del D1 es un switch")
    // Prorrateo: la cobertura 09:10–09:20 deja 15′ de bache real en el hueco.
    assert.equal(shared.tasks.flatMap((t) => t.baches).filter((b) => b.date === D1).length, 1)
  })
})

describe("scope pushdown — lectura de entregas por usernames", () => {
  it("listDeliveriesByRangeForUsernames == listDeliveriesByRange filtrado (con orden)", async () => {
    await seedIndependentCells()
    const usernames = ["solo.c1", "solo.c2"]
    const viaUsernames = await listDeliveriesByRangeForUsernames(D1, D2, usernames)
    const viaRange = (await listDeliveriesByRange(D1, D2)).filter((d) => usernames.includes(d.rpc_username))
    assert.deepEqual(viaUsernames, viaRange)
  })
})

describe("scope pushdown — células independientes: scoped == unscoped filtrado", () => {
  it("[C1] y [C2] == unscoped filtrado (1 chunk y 1-día-por-chunk)", async () => {
    await seedIndependentCells()

    for (const celula of [C1, C2]) {
      const single = await withChunkDays(1000, async () => {
        const scoped = await loadBachesOverview(D1, D2, [celula])
        const unscoped = (await loadBachesOverview(D1, D2, null)).filter((g) => g.celula === celula)
        assert.deepEqual(scoped, unscoped)
        return scoped
      })
      const chunked = await withChunkDays(1, async () => {
        const scoped = await loadBachesOverview(D1, D2, [celula])
        const unscoped = (await loadBachesOverview(D1, D2, null)).filter((g) => g.celula === celula)
        assert.deepEqual(scoped, unscoped)
        return scoped
      })
      assert.deepEqual(chunked, single)
      assert.ok(single.some((g) => g.celula === celula))
    }
  })
})
