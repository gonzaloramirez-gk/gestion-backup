/**
 * Seguimiento por RANGO [desde, hasta] — repo + reporte agregado.
 *
 * Patrón tests/seguimiento-celula.test.ts (node:test + temp-file libsql
 * por test vía tests/helpers/db.ts).
 *
 * Reglas que se verifican:
 * - listDeliveriesByRange(AndSchema): ventana cerrada [desde, hasta].
 * - getCelulaRangeReport agrega por miembro (tareas suma, promedio
 *   ponderado) con baches INTRADÍA (el overnight entre días nunca es bache).
 * - days[] trae un reporte diario por día CON movimiento (vacíos salteados),
 *   con sus timelines propias (sin modelo mergeado).
 * - resolveDateRange: default un día (hoy), alias legacy ?fecha=, swap si
 *   desde > hasta, clamp a 31 días.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  listDeliveriesByRange,
  listDeliveriesByRangeAndSchema,
  upsertDelivery,
  upsertInitiative,
} from "@/lib/db/repos/initiatives"
import { getCelulaRangeReport, getCelulaDailyReport } from "@/lib/services/seguimiento"
import { addDays, resolveDateRange, todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"
import { createJustification, listActiveForSupabaseTask } from "@/lib/db/repos/gap-justifications"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(canonical: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [canonical, canonical, displayName, new Date().toISOString(), email],
  })
}

async function seedMember(id: string, userId: string, name: string, personId: string): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: `INSERT INTO members
          (id, user_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at, person_id)
          VALUES (?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?, ?)`,
    args: [id, userId, name, now, now, personId],
  })
}

const DAY1 = "2026-10-09"
const DAY2 = "2026-10-10"
const DAY3 = "2026-10-11"
const NOON1 = "2026-10-09T12:00:00.000Z" // 09:00 ART → art_date DAY1
const NOON2 = "2026-10-10T12:00:00.000Z" // 09:00 ART → art_date DAY2

async function seedRange(): Promise<void> {
  await seedUser("sup-a", "sup.a@grupokelsoft.com", "Celula A")
  await seedUser("u-juan", "juan.munoz@grupokelsoft.com", null)
  await seedPerson("juan.munoz", "Juan Muñoz", "juan.munoz@grupokelsoft.com")
  await seedPerson("lucia.fernandez", "Lucía Fernández", "lucia.fernandez@grupokelsoft.com")
  await seedMember("m-juan", "sup-a", "Juan Muñoz", "juan.munoz")
  await seedMember("m-lucia", "sup-a", "Lucía Fernández", "lucia.fernandez")

  await upsertInitiative({ schemaId: "s1", name: "Init 1" })
  await upsertInitiative({ schemaId: "s2", name: "Init 2" })
  // Juan: una entrega corta por día (5 min, sin self) en s1 — el overnight
  // (~24 h) entre días NO debe contarse como bache en el agregado.
  await upsertDelivery({ eventId: 1, schemaId: "s1", taskId: "t1", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: NOON1, durationSeconds: 300 })
  await upsertDelivery({ eventId: 2, schemaId: "s1", taskId: "t2", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: NOON2, durationSeconds: 300 })
  // Otra iniciativa el día 2 (para el filtro por schema del repo).
  await upsertDelivery({ eventId: 3, schemaId: "s2", taskId: "t9", rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: NOON2, durationSeconds: 100 })
  // Sin vincular el día 1.
  await upsertDelivery({ eventId: 4, schemaId: "s1", taskId: "tf", rpcUsername: "fantasma.perez", rpcFullName: "Fantasma Pérez", submittedAt: NOON1, durationSeconds: 50 })
}

describe("listDeliveriesByRange(AndSchema) — ventana cerrada", () => {
  beforeEach(seedRange)

  it("por schema trae solo las filas del rango", async () => {
    const one = await listDeliveriesByRangeAndSchema(DAY1, DAY1, "s1")
    assert.deepEqual(
      one.map((r) => r.task_id).sort(),
      ["t1", "tf"],
    )
    const both = await listDeliveriesByRangeAndSchema(DAY1, DAY2, "s1")
    assert.deepEqual(
      both.map((r) => r.task_id).sort(),
      ["t1", "t2", "tf"],
    )
  })

  it("sin schema trae todas las iniciativas del rango", async () => {
    const rows = await listDeliveriesByRange(DAY2, DAY2)
    assert.deepEqual(
      rows.map((r) => r.task_id).sort(),
      ["t2", "t9"],
    )
  })

  it("rango vacío → vacío", async () => {
    assert.deepEqual(await listDeliveriesByRange(DAY3, DAY3), [])
    assert.deepEqual(await listDeliveriesByRangeAndSchema(DAY3, DAY3, "s1"), [])
  })
})

describe("getCelulaRangeReport — agregado + días", () => {
  beforeEach(seedRange)

  it("agrega por miembro: tareas suman, promedio pondera, overnight no es bache", async () => {
    const range = await getCelulaRangeReport("Celula A", DAY1, DAY2, "s1")
    assert.equal(range.desde, DAY1)
    assert.equal(range.hasta, DAY2)
    assert.deepEqual(
      range.ranked.map((r) => r.stats.displayName),
      ["Juan Muñoz"],
    )
    const juan = range.ranked[0].stats
    assert.equal(juan.tareas, 2)
    assert.equal(juan.promedio, 300)
    // Una entrega aislada por día = 0 bache intradía cada día; el salto de
    // ~24 h entre días no suma.
    assert.equal(juan.baches, 0)
    // Lucía no entregó en todo el rango: no se lista pero se cuenta.
    assert.equal(range.zeroCount, 1)
  })

  it("days[] trae un reporte por día con movimiento, con timelines propias", async () => {
    const range = await getCelulaRangeReport("Celula A", DAY1, DAY2, "s1")
    assert.deepEqual(
      range.days.map((d) => d.artDate),
      [DAY1, DAY2],
    )
    for (const day of range.days) {
      assert.equal(day.schemaId, "s1")
      const timeline = day.timelines["m-juan"]
      assert.ok(timeline, `día ${day.artDate} sin timeline de Juan`)
      assert.equal(timeline.intervals.length, 1)
    }
    // El agregado suma lo que los días muestran.
    const dayTareas = range.days.reduce(
      (acc, d) => acc + d.ranked.reduce((a, r) => a + r.stats.tareas, 0),
      0,
    )
    assert.equal(dayTareas, range.ranked.reduce((acc, r) => acc + r.stats.tareas, 0))
  })

  it("shares range read inputs once without changing standalone daily reports", async () => {
    const statements: string[] = []
    const execute = db.execute.bind(db)
    db.execute = async (statement) => {
      statements.push(typeof statement === "string" ? statement : statement.sql)
      return execute(statement)
    }
    let range
    try {
      range = await getCelulaRangeReport("Celula A", DAY1, DAY2, "s1")
    } finally {
      db.execute = execute
    }
    assert.equal(statements.filter((sql) => sql.includes("SELECT id, display_name, google_email, picture FROM people")).length, 1)
    assert.equal(statements.filter((sql) => sql.includes("FROM person_meetings")).length, 1)
    assert.equal(statements.filter((sql) => sql.includes("j.task_id = ? AND j.anchor_kind = 'window'")).length, 1)
    for (const day of range.days) {
      assert.deepEqual(day, await getCelulaDailyReport("Celula A", day.artDate, "s1"))
    }
  })

  it("retries optional daily reads if the shared range read fails", async () => {
    const expected = await getCelulaRangeReport("Celula A", DAY1, DAY2, "s1")
    const execute = db.execute.bind(db)
    let failedWindows = false
    let failedMeetings = false
    let windows = 0
    let meetings = 0
    db.execute = async (statement) => {
      const sql = typeof statement === "string" ? statement : statement.sql
      if (sql.includes("j.task_id = ? AND j.anchor_kind = 'window'")) {
        windows++
        if (!failedWindows) {
          failedWindows = true
          throw new Error("transient windows read")
        }
      }
      if (sql.includes("FROM person_meetings")) {
        meetings++
        if (!failedMeetings) {
          failedMeetings = true
          throw new Error("transient meetings read")
        }
      }
      return execute(statement)
    }
    try {
      assert.deepEqual(await getCelulaRangeReport("Celula A", DAY1, DAY2, "s1"), expected)
    } finally {
      db.execute = execute
    }
    assert.equal(windows, 3, "one failed range read plus two daily retries")
    assert.equal(meetings, 3, "one failed range read plus two daily retries")
  })

  it("reads window annotations only on exact movement dates in a sparse range", async () => {
    await upsertInitiative({ schemaId: "sparse", name: "Sparse initiative" })
    for (const [eventId, date] of [[10, DAY1], [11, DAY3]] as const) {
      await upsertDelivery({ eventId, schemaId: "sparse", taskId: `t${eventId}`, rpcUsername: "juan.munoz", rpcFullName: "Juan Muñoz", submittedAt: `${date}T12:00:00.000Z`, durationSeconds: 300 })
    }
    for (const date of [DAY1, DAY2, DAY3]) {
      await createJustification({ taskId: "supabase:sparse", memberId: "", personId: "juan.munoz", gapDate: date, windowFrom: "09:15", windowTo: "09:30", minutes: 15, motive: "Fixture", authorUserId: "sup-a" })
    }
    assert.equal((await listActiveForSupabaseTask("supabase:sparse", DAY1, DAY3)).length, 3)
    const exact = await listActiveForSupabaseTask("supabase:sparse", DAY1, DAY3, [DAY3, DAY1, DAY1])
    assert.deepEqual(exact.map((row) => row.gapDate), [DAY3, DAY1])
    assert.deepEqual(await listActiveForSupabaseTask("supabase:sparse", DAY1, DAY3, []), [])
    const execute = db.execute.bind(db)
    const reads: Array<{ sql: string; args: unknown; rows: number }> = []
    db.execute = async (statement) => {
      const result = await execute(statement)
      const sql = typeof statement === "string" ? statement : statement.sql
      if (sql.includes("j.task_id = ? AND j.anchor_kind = 'window'")) {
        reads.push({ sql, args: typeof statement === "string" ? [] : statement.args, rows: result.rows.length })
      }
      return result
    }
    let range
    try {
      range = await getCelulaRangeReport("Celula A", DAY1, DAY3, "sparse")
    } finally {
      db.execute = execute
    }
    assert.equal(reads.length, 1)
    assert.ok(reads[0].sql.includes("j.gap_date IN (?,?)"))
    assert.deepEqual(reads[0].args, ["supabase:sparse", DAY1, DAY3])
    assert.equal(reads[0].rows, 2, "annotation on empty DAY2 is not read")
    for (const day of range.days) assert.deepEqual(day, await getCelulaDailyReport("Celula A", day.artDate, "sparse"))
  })

  it("días vacíos se saltean (solo días con movimiento)", async () => {
    // s2 solo tiene movimiento el DAY2: el rango trae un solo día.
    const range = await getCelulaRangeReport("Celula A", DAY1, DAY3, "s2")
    assert.deepEqual(
      range.days.map((d) => d.artDate),
      [DAY2],
    )
    assert.equal(range.ranked[0].stats.displayName, "Juan Muñoz")
    assert.equal(range.ranked[0].stats.tareas, 1)
  })

  it("el bucket sin vincular agrega todo el rango", async () => {
    const range = await getCelulaRangeReport("Celula A", DAY1, DAY2, "s1")
    assert.deepEqual(
      range.unlinked.map((u) => u.rpcUsername),
      ["fantasma.perez"],
    )
    assert.equal(range.unlinked[0].stats.tareas, 1)
  })

  it("rango sin movimiento → agregado vacío y sin días", async () => {
    const range = await getCelulaRangeReport("Celula A", DAY3, DAY3, "s1")
    assert.deepEqual(range.ranked, [])
    assert.deepEqual(range.days, [])
    assert.equal(range.zeroCount, 2)
  })
})

describe("resolveDateRange — params del filtro", () => {
  it("sin params → hoy..hoy (igual que el ?fecha= anterior)", () => {
    const today = todayISO()
    assert.deepEqual(resolveDateRange({}), { desde: today, hasta: today })
  })

  it("?fecha= legacy vale como alias desde=hasta=fecha", () => {
    assert.deepEqual(resolveDateRange({ fecha: DAY1 }), { desde: DAY1, hasta: DAY1 })
  })

  it("?fecha= inválida se ignora", () => {
    const today = todayISO()
    assert.deepEqual(resolveDateRange({ fecha: "no-es-fecha" }), { desde: today, hasta: today })
  })

  it("rango invertido se ordena", () => {
    assert.deepEqual(resolveDateRange({ desde: DAY2, hasta: DAY1 }), { desde: DAY1, hasta: DAY2 })
  })

  it("rango largo se limita a 31 días desde el inicio", () => {
    const { desde, hasta } = resolveDateRange({ desde: DAY1, hasta: "2027-12-31" })
    assert.equal(desde, DAY1)
    assert.equal(hasta, addDays(DAY1, 30))
  })
})
