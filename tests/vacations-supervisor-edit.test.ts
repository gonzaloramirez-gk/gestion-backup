/**
 * Política de cambios (decisión con la PM): la persona ya NO edita ni cancela
 * sus pedidos — el SUPERVISOR de la célula lo hace (D9). Estos tests cubren
 * cancelVacationSupervisor + editVacationSupervisor:
 *   1. El supervisor cancela un pedido de su célula → cancelled y libera las
 *      semanas para el resto de la célula.
 *   2. La cancelación es idempotente (segunda llamada no-op).
 *   3. La cancelación del supervisor es SIN guard de 30 días (gestiona la
 *      célula y libera semanas en cualquier momento).
 *   4. Supervisor de OTRA célula no puede cancelar ("No autorizado.").
 *   5. La edición del supervisor persiste las fechas nuevas, resetea AMBAS
 *      aprobaciones a pending (re-aprobación) y notifica el camino edited.
 *   6. La edición del supervisor SÍ tiene guard de 30 días sobre las fechas
 *      nuevas: rechaza un inicio a menos de 30 días (pedido intacto) y acepta
 *      inicios con 30+ días de antelación.
 *   7. La edición del supervisor rechaza solapamiento de célula (pre-check de
 *      validación o VacationConflictError del repo — ambos deterministas en
 *      el resultado: el pedido queda intacto).
 *   8. Supervisor de OTRA célula no puede editar ("No autorizado.").
 *   9. Regresión: editVacation/cancelVacation de la persona SIGUEN con el
 *      guard de 30 días (VR-9 se mantiene en el camino de la persona).
 *  10. cancelVacationPm (política sin rechazo, decisión con la PM): la PM
 *      cancela pedidos de CUALQUIER célula (cross-tenant, idempotente) y un
 *      supervisor no puede usar la acción de PM ("No autorizado.").
 *
 * Patrón vacations-approval.test.ts: UN solo boot de DB + wipe con retry BUSY
 * entre tests (evita el kill del entorno bajo carga paralela).
 */
import { before, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { setHolidayMeta } from "@/lib/db/repos/holidays"
import { getVacationRequest, insertVacationRequest } from "@/lib/db/repos/vacations"
import {
  approveVacationPm,
  approveVacationSupervisor,
  cancelVacation,
  cancelVacationPm,
  cancelVacationSupervisor,
  editVacation,
  editVacationSupervisor,
  requestVacation,
} from "@/lib/services/vacations"
import { addDays, todayISO } from "@/lib/domain/date"
import { canEditOrCancel, isWeekEnabled, mondayOf } from "@/lib/domain/vacations"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const WIPE_STATEMENTS = [
  "DELETE FROM vacation_blocks",
  "DELETE FROM vacation_requests",
  "DELETE FROM notifications",
  "DELETE FROM members",
  "DELETE FROM people",
]

/** Wipe con retry por SQLITE_BUSY (el client abre conexión por transaction). */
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

before(async () => {
  await resetDb()
  db = await testDb()
  // Cache de feriados "fresco" para que el service no toque la red.
  await setHolidayMeta("last_fetch", new Date().toISOString().slice(0, 10))
})

beforeEach(wipeDb)

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

/** Célula del supervisor default (user-gonza) + members con persona global. */
async function seedCell(celula: string | null, memberIds: string[]): Promise<void> {
  await db.execute({
    sql: celula ? "UPDATE users SET celula = ? WHERE id = 'user-gonza'" : "UPDATE users SET celula = NULL WHERE id = 'user-gonza'",
    args: celula ? [celula] : [],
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
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
      args: [id, `persona.${id}`, `Persona ${id}`, now, `${id}@grupokelsoft.com`],
    })
    await db.execute({ sql: "UPDATE members SET person_id = ? WHERE id = ?", args: [id, id] })
  }
}

/** Supervisor extra (idempotente entre tests). */
async function seedSupervisor(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: `INSERT INTO users (id, username, password_hash, role, celula, created_at)
          VALUES (?, ?, 'test-hash', 'supervisor', ?, ?)
          ON CONFLICT (id) DO UPDATE SET celula = excluded.celula`,
    args: [id, username, celula, new Date().toISOString()],
  })
}

/** Solicitud estándar de member-1 en Celula A (un bloque, enero 2027). */
async function seedRequest(): Promise<{ id: string }> {
  const request = await requestVacation("member-1", {
    memberId: "member-1",
    blocks: [{ startDate: "2027-01-04" }],
  })
  return { id: request.id }
}

/**
 * Solicitud directa por repo con un bloque a MENOS de 30 días de hoy (el
 * service la rechazaría por el guard de la persona; el repo no valida).
 */
async function seedNearRequest(): Promise<{ id: string; startDate: string }> {
  const startDate = mondayOf(addDays(todayISO(), 7)) // a 1..7 días de hoy
  const request = await insertVacationRequest({
    userId: "user-gonza",
    memberId: "member-1",
    celula: "Celula A",
    blocks: [{ startDate, endDate: addDays(startDate, 6) }],
  })
  return { id: request.id, startDate }
}

/** Cantidad de notificaciones del pedido para una etapa (uniqueKey LIKE). */
async function countNotifications(requestId: string, stage: string): Promise<number> {
  const rows = await db.execute({
    sql: "SELECT COUNT(*) AS n FROM notifications WHERE unique_key LIKE ?",
    args: [`vacation:${requestId}:${stage}%`],
  })
  return Number((rows.rows[0] as unknown as { n: number }).n)
}

/**
 * Primer lunes ≥ 60 días de hoy que toca un mes HABILITADO (isWeekEnabled):
 * el rules engine rechaza un mes no habilitado, así que el caso feliz del
 * guard de 30 días se prueba contra un mes válido — determinista en cualquier
 * fecha de corrida (nov y may están excluidos, pero sus últimos lunes tocan
 * el mes habilitado siguiente).
 */
function farEnabledMonday(): string {
  const start = mondayOf(addDays(todayISO(), 60))
  for (let i = 0; i < 12; i++) {
    const monday = addDays(start, i * 7)
    if (isWeekEnabled(monday)) return monday
  }
  throw new Error("No hay lunes habilitado ≥ 60 días de hoy (revisar ENABLED_MONTHS).")
}

// ---------------------------------------------------------------------------
// Cancelación por el supervisor
// ---------------------------------------------------------------------------

describe("cancelVacationSupervisor — el supervisor cancela pedidos de su célula", () => {
  it("cancela un pedido de su célula → status cancelled y libera las semanas", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const { id } = await seedRequest()

    await cancelVacationSupervisor("user-gonza", id)

    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "cancelled")
    assert.ok(persisted?.cancelledAt)

    // La célula queda libre: otro member puede pedir las mismas fechas.
    const second = await requestVacation("member-2", {
      memberId: "member-2",
      blocks: [{ startDate: "2027-01-04" }],
    })
    assert.equal(second.status, "pending")
  })

  it("es idempotente: la segunda cancelación no cambia nada", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await cancelVacationSupervisor("user-gonza", id)
    await cancelVacationSupervisor("user-gonza", id) // no-op, sin throw

    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "cancelled")
  })

  it("cancela SIN guard de 30 días (bloque a menos de 30 días de hoy)", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id, startDate } = await seedNearRequest()
    assert.equal(canEditOrCancel(todayISO(), startDate), false) // < 30 días

    await cancelVacationSupervisor("user-gonza", id)

    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "cancelled")
  })

  it("un supervisor de OTRA célula no puede cancelar (No autorizado) y nada cambia", async () => {
    await seedCell("Celula A", ["member-1"])
    await seedSupervisor("user-sup2", "sup2", "Celula B")
    const { id } = await seedRequest()

    await assert.rejects(
      () => cancelVacationSupervisor("user-sup2", id),
      /No autorizado/,
    )
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "pending")
    assert.equal(persisted?.cancelledAt, null)
  })
})

// ---------------------------------------------------------------------------
// Edición por el supervisor
// ---------------------------------------------------------------------------

describe("editVacationSupervisor — el supervisor edita pedidos de su célula", () => {
  it("persiste las fechas nuevas, resetea ambas aprobaciones a pending y notifica el camino edited", async () => {
    await seedCell("Celula A", ["member-1"])
    const request = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-01-04" }],
    })
    await approveVacationSupervisor("user-gonza", request.id)
    await approveVacationPm("user-admin", request.id)
    assert.equal((await getVacationRequest(request.id))?.status, "approved")

    const updated = await editVacationSupervisor("user-gonza", request.id, [{ startDate: "2027-03-01" }])

    assert.equal(updated.blocks.length, 1)
    assert.equal(updated.blocks[0].startDate, "2027-03-01")
    assert.equal(updated.statusSupervisor, "pending") // re-aprobación
    assert.equal(updated.statusPm, "pending")
    assert.equal(updated.status, "pending")
    // Notificación del camino edited (uniqueKey vacation:<id>:requested:edit).
    assert.ok((await countNotifications(request.id, "requested")) > 0)
  })

  it("rechaza la edición a una fecha a menos de 30 días (el pedido queda intacto)", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()
    const nearStart = mondayOf(addDays(todayISO(), 7)) // a 1..7 días de hoy

    await assert.rejects(
      () => editVacationSupervisor("user-gonza", id, [{ startDate: nearStart }]),
      /30 días/,
    )

    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.blocks[0].startDate, "2027-01-04")
    assert.equal(persisted?.status, "pending")
  })

  it("edita a una fecha con 30 días o más de antelación → ok", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()
    const farStart = farEnabledMonday() // ≥ 60 días y en un mes habilitado
    assert.equal(canEditOrCancel(todayISO(), farStart), true)

    const updated = await editVacationSupervisor("user-gonza", id, [{ startDate: farStart }])

    assert.equal(updated.blocks[0].startDate, farStart)
    assert.equal(updated.status, "pending")
  })

  it("rechaza el solapamiento de célula (el pedido queda intacto)", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    const a = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-02-01" }],
    })
    // B ya tiene la semana del 04/01 en la misma célula.
    await insertVacationRequest({
      userId: "user-gonza",
      memberId: "member-2",
      celula: "Celula A",
      blocks: [{ startDate: "2027-01-04", endDate: "2027-01-10" }],
    })

    await assert.rejects(
      () => editVacationSupervisor("user-gonza", a.id, [{ startDate: "2027-01-04" }]),
      (error: unknown) => error instanceof Error && /ya tiene vacaciones|justo antes que vos/.test(error.message),
    )
    const persisted = await getVacationRequest(a.id)
    assert.equal(persisted?.blocks.length, 1)
    assert.equal(persisted?.blocks[0].startDate, "2027-02-01")
  })

  it("un supervisor de OTRA célula no puede editar (No autorizado) y nada cambia", async () => {
    await seedCell("Celula A", ["member-1"])
    await seedSupervisor("user-sup2", "sup2", "Celula B")
    const { id } = await seedRequest()

    await assert.rejects(
      () => editVacationSupervisor("user-sup2", id, [{ startDate: "2027-03-01" }]),
      /No autorizado/,
    )
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.blocks[0].startDate, "2027-01-04")
  })

  it("edita un pedido con bloques corridos/continuados usando las ANCLAS recuperadas (mondayOf) → persiste los mismos rangos reales", async () => {
    await seedCell("Celula A", ["member-1"])
    // Carnaval 2027: lun 08/02 y mar 09/02 feriados (override, sin red).
    await db.execute({
      sql: "INSERT INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
      args: ["2027-02-08", "Carnaval"],
    })
    await db.execute({
      sql: "INSERT INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
      args: ["2027-02-09", "Carnaval"],
    })

    // El service aplica corrección (10..16) + continuación (17..23): la DB
    // guarda los INICIOS REALES (miércoles 10 y 17), no las anclas.
    const request = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-02-08" }, { startDate: "2027-02-15" }],
    })
    const before = await getVacationRequest(request.id)
    assert.equal(before?.blocks[0].startDate, "2027-02-10")
    assert.equal(before?.blocks[1].startDate, "2027-02-17")

    // El dialog del supervisor envía las ANCLAS recuperadas con mondayOf del
    // inicio almacenado — la MISMA forma que el flujo del usuario.
    const anchors = before!.blocks.map((block) => mondayOf(block.startDate))
    assert.deepEqual(anchors, ["2027-02-08", "2027-02-15"])

    const updated = await editVacationSupervisor(
      "user-gonza",
      request.id,
      anchors.map((startDate) => ({ startDate })),
    )
    assert.equal(updated.blocks[0].startDate, "2027-02-10")
    assert.equal(updated.blocks[0].endDate, "2027-02-16")
    assert.equal(updated.blocks[1].startDate, "2027-02-17")
    assert.equal(updated.blocks[1].endDate, "2027-02-23")
    assert.equal(updated.status, "pending") // re-aprobación
  })

  it("salvedad de feriado en integración: A pide 15+22/02 y B pide el lunes 08/02 (feriado) → ambos entran", async () => {
    await seedCell("Celula A", ["member-1", "member-2"])
    // Carnaval 2027: lun 08/02 y mar 09/02 feriados (override, sin red).
    // OR IGNORE: otro test del archivo ya pudo insertarlos.
    await db.execute({
      sql: "INSERT OR IGNORE INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
      args: ["2027-02-08", "Carnaval"],
    })
    await db.execute({
      sql: "INSERT OR IGNORE INTO holidays (date, name, type, source) VALUES (?, ?, 'feriado', 'override')",
      args: ["2027-02-09", "Carnaval"],
    })

    const a = await requestVacation("member-1", {
      memberId: "member-1",
      blocks: [{ startDate: "2027-02-15" }, { startDate: "2027-02-22" }],
    })
    assert.equal(a.status, "pending")

    // B: el lunes 08 es feriado → bloque 10..16. Los días 15/16 (prestados)
    // tocan la semana de A pero NO bloquean (salvedad del corrimiento).
    const b = await requestVacation("member-2", {
      memberId: "member-2",
      blocks: [{ startDate: "2027-02-08" }],
    })
    assert.equal(b.status, "pending")
    assert.equal(b.blocks[0].startDate, "2027-02-10")
    assert.equal(b.blocks[0].endDate, "2027-02-16")
    assert.equal(b.blocks[0].exclEnd, "2027-02-14")
  })
})

// ---------------------------------------------------------------------------
// Cancelación por la PM (política sin rechazo, decisión con la PM)
// ---------------------------------------------------------------------------

describe("cancelVacationPm — la PM cancela pedidos de cualquier célula (cross-tenant)", () => {
  it("cancela un pedido de cualquier célula → status cancelled; idempotente", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await cancelVacationPm("user-admin", id)

    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "cancelled")
    assert.ok(persisted?.cancelledAt)

    // Idempotente: la segunda cancelación no cambia nada (sin throw).
    await cancelVacationPm("user-admin", id)
    const after = await getVacationRequest(id)
    assert.equal(after?.status, "cancelled")
  })

  it("rechaza a un supervisor (No autorizado) y nada cambia", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id } = await seedRequest()

    await assert.rejects(
      () => cancelVacationPm("user-gonza", id),
      /No autorizado/,
    )
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "pending")
    assert.equal(persisted?.cancelledAt, null)
  })
})

// ---------------------------------------------------------------------------
// Regresión — la persona conserva el guard de 30 días (VR-9)
// ---------------------------------------------------------------------------

describe("regresión — el camino de la persona mantiene el guard de 30 días", () => {
  it("editVacation/cancelVacation rechazan un bloque a menos de 30 días", async () => {
    await seedCell("Celula A", ["member-1"])
    const { id, startDate } = await seedNearRequest()
    assert.equal(canEditOrCancel(todayISO(), startDate), false) // < 30 días

    await assert.rejects(
      () => cancelVacation("member-1", id),
      /30 días/,
    )
    await assert.rejects(
      () =>
        editVacation("member-1", id, {
          memberId: "member-1",
          blocks: [{ startDate: "2027-03-01" }],
        }),
      /30 días/,
    )

    // El pedido sigue activo y sin cambios.
    const persisted = await getVacationRequest(id)
    assert.equal(persisted?.status, "pending")
    assert.equal(persisted?.cancelledAt, null)
    assert.equal(persisted?.blocks[0].startDate, startDate)
  })
})