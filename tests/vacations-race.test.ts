/**
 * Race condition de célula multi-bloque (VR-5) — dos solicitudes simultáneas
 * que comparten ALGÚN bloque: gana el primer INSERT, el segundo recibe
 * VacationConflictError. El INSERT condicional cubre TODOS los bloques del
 * pedido (ningún día de ningún bloque puede solapar un pedido existente de
 * la misma célula). SQLite serializa los writers (transaction "write").
 *
 * Patrón tests/meetings-*: DB SQLite temp-file con migraciones reales.
 * Optimización: UN solo boot de la DB por archivo + wipe con retry BUSY entre
 * tests — el boot completo por test hacía a este archivo el más lento de la
 * suite (y los archivos DB-pesados sufren kills intermitentes del entorno
 * bajo carga paralela, ver backfill-people/google-oauth).
 */
import { before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  cancelVacationRequest,
  getVacationRequest,
  insertVacationRequest,
  updateVacationRequestBlocks,
  VacationConflictError,
  VacationOwnConflictError,
  type NewVacationRequest,
  type VacationBlock,
} from "@/lib/db/repos/vacations"
import { setHolidayMeta } from "@/lib/db/repos/holidays"
import { editVacation, requestVacation } from "@/lib/services/vacations"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const WIPE_STATEMENTS = [
  "DELETE FROM vacation_blocks",
  "DELETE FROM vacation_requests",
  "DELETE FROM notifications",
  "DELETE FROM members",
  "DELETE FROM people",
]

/**
 * Wipe con retry por SQLITE_BUSY: el client abre una conexión nueva por cada
 * transaction() y la conexión previa puede tardar en liberar el lock del
 * archivo → el DELETE siguiente falla BUSY. Reintento acotado lo absorbe.
 */
async function wipeDb(): Promise<void> {
  for (const sql of WIPE_STATEMENTS) {
    for (let attempt = 0; ; attempt++) {
      try {
        await db.execute({ sql })
        break
      } catch (error) {
        const busy = error instanceof Error && error.message.includes("database is locked")
        if (busy && attempt < 20) {
          await new Promise((resolve) => setTimeout(resolve, 25))
          continue
        }
        throw error
      }
    }
  }
}

/** Boot único de la DB + cache de feriados "fresco" (sin red). */
before(async () => {
  await resetDb()
  db = await testDb()
  await setHolidayMeta("last_fetch", new Date().toISOString().slice(0, 10))
})

/** Deja users (gonza/admin) y vuelve las tablas a cero entre tests. */
beforeEach(wipeDb)

async function seedCell(celula: string, memberIds: string[]): Promise<void> {
  await db.execute({
    sql: "UPDATE users SET celula = ? WHERE id = 'user-gonza'",
    args: [celula],
  })
  const now = new Date().toISOString()
  for (const id of memberIds) {
    await db.execute({
      sql: `INSERT INTO members
              (id, user_id, name, role, display_color, status, joined_at, notes,
               checkin_freq_days, last_checkin_at, next_checkin_at)
            VALUES (?, 'user-gonza', ?, 'Miembro', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)`,
      args: [id, id, now, now],
    })
  }
}

/** Dos bloques salteados típicos (diciembre 2026). */
const TWO_BLOCKS: VacationBlock[] = [
  { startDate: "2026-12-08", endDate: "2026-12-14" },
  { startDate: "2026-12-21", endDate: "2026-12-27" },
]

function baseInput(overrides: Partial<NewVacationRequest> = {}): NewVacationRequest {
  return {
    userId: "user-gonza",
    memberId: "member-1",
    celula: "Celula A",
    blocks: TWO_BLOCKS,
    ...overrides,
  }
}

describe("VR-5 — race condition de célula multi-bloque (INSERT condicional)", () => {
  it("dos inserts simultáneos con los MISMOS bloques → gana 1, el otro VacationConflictError", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])

    const [a, b] = await Promise.allSettled([
      insertVacationRequest(baseInput({ memberId: "member-1" })),
      insertVacationRequest(baseInput({ memberId: "member-2" })),
    ])

    assert.equal(a.status, "fulfilled")
    assert.equal(b.status, "rejected")
    const reason = b.status === "rejected" ? b.reason : null
    assert.ok(reason instanceof VacationConflictError)
    assert.match(reason.message, /ya tiene vacaciones/)

    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 1)
  })

  it("un segundo pedido del MISMO member que solapa su propio pedido activo → VacationOwnConflictError", async () => {
    await seedCell("Celula A", ["member-1"])
    await insertVacationRequest(baseInput({ memberId: "member-1" }))

    await assert.rejects(
      () => insertVacationRequest(baseInput({ memberId: "member-1" })),
      (error: unknown) => error instanceof VacationOwnConflictError,
    )
    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 1)
  })

  it("el INSERT condicional cubre TODOS los bloques: solapar UNO solo → conflicto", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    await insertVacationRequest(baseInput({ memberId: "member-1" }))

    // B comparte SOLO el segundo bloque (21-27/12) con A.
    const b = baseInput({
      memberId: "member-2",
      blocks: [
        { startDate: "2027-01-04", endDate: "2027-01-10" },
        { startDate: "2026-12-21", endDate: "2026-12-27" },
      ],
    })
    await assert.rejects(
      () => insertVacationRequest(b),
      (error: unknown) => error instanceof VacationConflictError,
    )
  })

  it("multi-bloque sin solapar NINGÚN día → ambos aceptados", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const a = await insertVacationRequest(baseInput({ memberId: "member-1" }))
    const b = await insertVacationRequest(
      baseInput({
        memberId: "member-2",
        blocks: [
          { startDate: "2027-01-04", endDate: "2027-01-10" },
          { startDate: "2027-01-11", endDate: "2027-01-17" },
        ],
      }),
    )
    assert.equal(a.blocks.length, 2)
    assert.equal(b.blocks.length, 2)
    // Envolvente del pedido A.
    assert.equal(a.startDate, "2026-12-08")
    assert.equal(a.endDate, "2026-12-27")
  })

  it("células distintas → sin conflicto (mismos bloques)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    await db.execute({ sql: "UPDATE users SET celula = 'Celula B' WHERE id = 'user-admin'" })
    const a = await insertVacationRequest(baseInput({ memberId: "member-1", celula: "Celula A" }))
    const b = await insertVacationRequest(baseInput({ memberId: "member-2", celula: "Celula B" }))
    assert.ok(a.id && b.id)
  })

  it("pedido cancelado queda FUERA del bloqueo de célula (D10)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const first = await insertVacationRequest(baseInput({ memberId: "member-1" }))
    const cancelled = await cancelVacationRequest(first.id)
    assert.ok(cancelled)
    const second = await insertVacationRequest(baseInput({ memberId: "member-2" }))
    assert.ok(second.id)
  })

  it("edición multi-bloque que solapa otro pedido activo → VacationConflictError (D10)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const a = await insertVacationRequest(baseInput({ memberId: "member-1" }))
    await insertVacationRequest(
      baseInput({
        memberId: "member-2",
        blocks: [
          { startDate: "2027-01-04", endDate: "2027-01-10" },
          { startDate: "2027-01-11", endDate: "2027-01-17" },
        ],
      }),
    )

    // A edita a un bloque que ya tiene B.
    await assert.rejects(
      () =>
        updateVacationRequestBlocks(a.id, {
          blocks: [
            { startDate: "2027-01-04", endDate: "2027-01-10" },
            { startDate: "2027-02-01", endDate: "2027-02-07" },
          ],
          celula: "Celula A",
        }),
      (error: unknown) => error instanceof VacationConflictError,
    )
  })

  it("edición válida reemplaza los bloques y resetea ambas aprobaciones a pending (D10)", async () => {
    await seedCell("Celula A", ["member-1"])
    const a = await insertVacationRequest(baseInput({ memberId: "member-1" }))
    await db.execute({
      sql: "UPDATE vacation_requests SET status_supervisor = 'approved', status_pm = 'approved' WHERE id = ?",
      args: [a.id],
    })

    const updated = await updateVacationRequestBlocks(a.id, {
      blocks: [
        { startDate: "2027-02-01", endDate: "2027-02-07" },
        { startDate: "2027-02-08", endDate: "2027-02-14" },
      ],
      celula: "Celula A",
    })
    assert.equal(updated.blocks.length, 2)
    assert.equal(updated.blocks[0].startDate, "2027-02-01")
    assert.equal(updated.blocks[1].endDate, "2027-02-14")
    assert.equal(updated.startDate, "2027-02-01")
    assert.equal(updated.endDate, "2027-02-14")
    assert.equal(updated.statusSupervisor, "pending")
    assert.equal(updated.statusPm, "pending")
    assert.equal(updated.status, "pending")
  })

  it("un pedido no puede repetir el mismo bloque (PK request_id + start_date)", async () => {
    await seedCell("Celula A", ["member-1"])
    await assert.rejects(
      () =>
        insertVacationRequest(
          baseInput({
            memberId: "member-1",
            blocks: [
              { startDate: "2026-12-08", endDate: "2026-12-14" },
              { startDate: "2026-12-08", endDate: "2026-12-14" },
            ],
          }),
        ),
      /UNIQUE constraint failed|PRIMARY KEY/i,
    )
  })

  it("índices multi-bloque presentes; el índice viejo de la request fue reemplazado", async () => {
    const indexes = await db.execute({
      sql: "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('idx_vacation_blocks_dates', 'idx_vacation_blocks_request', 'idx_vacation_requests_celula_dates')",
    })
    const names = indexes.rows.map((row) => String((row as unknown as { name: string }).name)).sort()
    assert.deepEqual(names, ["idx_vacation_blocks_dates", "idx_vacation_blocks_request"])
  })
})

describe("Regla del usuario — corrimiento por feriado no bloquea el lunes siguiente", () => {
  it("bloque corrido (exclEnd = domingo) + pedido del lunes siguiente → aceptado", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    // A: semana del lunes 07/12 (feriado) → corre a mar 08/12..lun 14/12;
    // el lunes 14 (día prestado) NO bloquea → exclEnd = 13/12.
    await insertVacationRequest(
      baseInput({
        memberId: "member-1",
        blocks: [{ startDate: "2026-12-08", endDate: "2026-12-14", exclEnd: "2026-12-13" }],
      }),
    )
    // B pide la semana del lunes 14/12 → comparte el 14 → aceptado.
    const b = await insertVacationRequest(
      baseInput({
        memberId: "member-2",
        blocks: [{ startDate: "2026-12-14", endDate: "2026-12-20" }],
      }),
    )
    assert.ok(b.id)
  })

  it("sin corrimiento (exclEnd ausente = endDate) el día compartido SÍ bloquea", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    // A: bloque que termina el lunes 14 SIN exclEnd → bloquea el 14 completo.
    await insertVacationRequest(
      baseInput({
        memberId: "member-1",
        blocks: [{ startDate: "2026-12-08", endDate: "2026-12-14" }],
      }),
    )
    await assert.rejects(
      () =>
        insertVacationRequest(
          baseInput({
            memberId: "member-2",
            blocks: [{ startDate: "2026-12-14", endDate: "2026-12-20" }],
          }),
        ),
      (error: unknown) => error instanceof VacationConflictError,
    )
  })

  it("service: lunes feriado + pedido del lunes siguiente por otro miembro → aceptado (exclEnd calculado)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    // Feriado 07/12 en el cache compartido (la meta ya está "fresca").
    await db.execute({
      sql: "INSERT INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
      args: ["2026-12-07", "Puente"],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-1", "ana.gomez", "Ana Gómez", new Date().toISOString(), "ana@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-1' WHERE id = 'member-1'" })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-2", "lucas.perez", "Lucas Pérez", new Date().toISOString(), "lucas@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-2' WHERE id = 'member-2'" })

    // A pide la semana del lunes feriado → corre a mar 08/12..lun 14/12.
    const a = await requestVacation("person-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2026-12-07" }],
    })
    assert.equal(a.blocks[0].startDate, "2026-12-08")
    assert.equal(a.blocks[0].exclEnd, "2026-12-13")

    // B pide el lunes siguiente → comparte el 14 (día prestado) → aceptado.
    const b = await requestVacation("person-2", {
      memberId: "member-2",
      blocks: [{ startDate: "2026-12-14" }],
    })
    assert.equal(b.blocks[0].startDate, "2026-12-14")

    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 2)
  })
})

describe("Service — requestVacation multi-bloque (integración)", () => {
  it("persiste los bloques salteados y devuelve el pedido con su envolvente", async () => {
    await seedCell("Celula A", ["member-1"])
    // Persona global linkeada al member (D1: ancla persona×célula).
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-1", "ana.gomez", "Ana Gómez", new Date().toISOString(), "ana@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-1' WHERE id = 'member-1'" })

    const request = await requestVacation("person-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-12-21" }],
    })

    assert.equal(request.blocks.length, 2)
    assert.equal(request.blocks[0].startDate, "2026-10-05")
    assert.equal(request.blocks[0].endDate, "2026-10-11")
    assert.equal(request.blocks[1].startDate, "2026-12-21")
    assert.equal(request.blocks[1].endDate, "2026-12-27")
    // Envolvente.
    assert.equal(request.startDate, "2026-10-05")
    assert.equal(request.endDate, "2026-12-27")
    assert.equal(request.status, "pending")

    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_blocks" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 2)
  })

  it("rechaza un pedido con un bloque inválido (mes excluido) sin insertar nada", async () => {
    await seedCell("Celula A", ["member-1"])
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-1", "ana.gomez", "Ana Gómez", new Date().toISOString(), "ana@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-1' WHERE id = 'member-1'" })

    await assert.rejects(
      () =>
        requestVacation("person-1", {
          memberId: "member-1",
          blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-11-23" }],
        }),
      /excluido/,
    )
    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 0)
  })

  it("requestVacation del mismo member con un pedido activo solapado → VacationOwnConflictError", async () => {
    await seedCell("Celula A", ["member-1"])
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-1", "ana.gomez", "Ana Gómez", new Date().toISOString(), "ana@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-1' WHERE id = 'member-1'" })

    // Pedido previo ACTIVO del mismo member (un solo bloque: no toca el límite
    // acumulado ni el pre-check de célula, que excluye los pedidos propios).
    await insertVacationRequest({
      userId: "user-gonza",
      memberId: "member-1",
      celula: "Celula A",
      blocks: [{ startDate: "2026-10-05", endDate: "2026-10-11" }],
    })

    await assert.rejects(
      () =>
        requestVacation("person-1", {
          memberId: "member-1",
          blocks: [{ startDate: "2026-10-05" }],
        }),
      (error: unknown) =>
        error instanceof VacationOwnConflictError && /pedido pendiente/.test(error.message),
    )

    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 1)
  })

  it("dos requestVacation simultáneos de miembros distintos con los MISMOS bloques → gana 1, el otro recibe el mensaje de carrera", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-1", "ana.gomez", "Ana Gómez", new Date().toISOString(), "ana@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-1' WHERE id = 'member-1'" })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-2", "lucas.perez", "Lucas Pérez", new Date().toISOString(), "lucas@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-2' WHERE id = 'member-2'" })

    const [a, b] = await Promise.allSettled([
      requestVacation("person-1", {
        memberId: "member-1",
        blocks: [{ startDate: "2026-10-05" }],
      }),
      requestVacation("person-2", {
        memberId: "member-2",
        blocks: [{ startDate: "2026-10-05" }],
      }),
    ])

    assert.equal(a.status, "fulfilled")
    assert.equal(b.status, "rejected")
    const reason = b.status === "rejected" ? b.reason : null
    assert.match(reason?.message ?? "", /justo antes que vos/)

    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 1)
  })
})

describe("Service — límite ACUMULADO de bloques (regla confirmada)", () => {
  /** Persona global linkeada al member (D1) + célula. */
  async function seedPerson(): Promise<void> {
    await seedCell("Celula A", ["member-1"])
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: ["person-1", "ana.gomez", "Ana Gómez", new Date().toISOString(), "ana@grupokelsoft.com"],
    })
    await db.execute({ sql: "UPDATE members SET person_id = 'person-1' WHERE id = 'member-1'" })
  }

  it("requestVacation con 2 bloques activos + 1 nuevo → rechazado con 'Ya tenés 2 semanas pedidas' y nada insertado", async () => {
    await seedPerson()

    // Primer pedido ACTIVO con 2 bloques (maxBlocks default = 2 → límite completo).
    const first = await requestVacation("person-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2026-10-05" }, { startDate: "2026-12-21" }],
    })
    assert.equal(first.blocks.length, 2)

    await assert.rejects(
      () =>
        requestVacation("person-1", {
          memberId: "member-1",
          blocks: [{ startDate: "2027-01-04" }],
        }),
      /Ya tenés 2 semanas pedidas/,
    )
    const rows = await db.execute({ sql: "SELECT COUNT(*) AS n FROM vacation_requests" })
    assert.equal(Number((rows.rows[0] as unknown as { n: number }).n), 1)
  })

  it("editVacation a más bloques con otro pedido activo → rechazado y el pedido queda intacto (descuenta el propio)", async () => {
    await seedPerson()

    // A: 1 bloque (oct). B: 1 bloque (dic). maxBlocks default = 2.
    const a = await requestVacation("person-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2026-10-05" }],
    })
    await requestVacation("person-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2026-12-21" }],
    })

    // Editar A a 2 bloques: usedBlocks = 1 (solo B; A se descuenta) → 1+2=3 > 2.
    await assert.rejects(
      () =>
        editVacation("person-1", a.id, {
          memberId: "member-1",
          blocks: [{ startDate: "2026-10-05" }, { startDate: "2027-01-04" }],
        }),
      /Ya tenés 1 semana pedida/,
    )

    // A quedó intacto con su bloque original.
    const after = await getVacationRequest(a.id)
    assert.equal(after?.blocks.length, 1)
    assert.equal(after?.blocks[0].startDate, "2026-10-05")
  })
})