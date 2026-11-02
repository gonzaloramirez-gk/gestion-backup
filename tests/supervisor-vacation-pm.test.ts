/**
 * Vacaciones de la PM — se cargan desde /pm/vacations y quedan aprobadas al
 * instante (decisión con el usuario: nadie la valida). Comparten el pool de
 * bloqueo de los supervisores, así que ellos las ven y no pueden pisar esas
 * semanas.
 *
 * Lo que fija este test:
 *  1. La PM puede pedir (antes: "No autorizado.").
 *  2. Su pedido nace 'approved' y no queda esperando una aprobación que no
 *     existe.
 *  3. El pedido de un supervisor sigue naciendo 'pending'.
 *  4. El guard de rol no se abrió de más: admin/member/rol vacío rechazan.
 *  5. La PM cancela su propio pedido y libera la semana.
 *  6. El supervisor NO puede cancelar (paridad con la política vigente).
 */
import assert from "node:assert/strict"
import { before, beforeEach, describe, it } from "node:test"

import { resetDb, testDb } from "./helpers/db"
import { mutate, query } from "@/lib/db/query"
import { setHolidayMeta } from "@/lib/db/repos/holidays"
import { addDays, todayISO } from "@/lib/domain/date"
import { FALLBACK_DATASET } from "@/lib/domain/holidays"
import { ENABLED_MONTHS, planVacationBlock } from "@/lib/domain/vacations"
import {
  cancelSupervisorVacation,
  listAllSupervisorVacations,
  requestSupervisorVacation,
} from "@/lib/services/supervisor-vacations"

const PM_ID = "user-pm-vacaciones"
const SUP_ID = "user-sup-vacaciones"

/**
 * Lunes futuros que cumplen el rules engine (mes habilitado y ≥30 días de
 * antelación) y que NO se corren por feriado: así el assert compara contra el
 * ancla elegido sin arrastrar la corrección lun→mar. Fechas fijas no sirven:
 * el test se rompería solo con el paso del tiempo.
 *
 * Con la API sin refrescar, `getHolidaysSet` completa con FALLBACK_DATASET, que
 * es el mismo set que se usa acá para descartar semanas corregidas.
 */
const HOLIDAYS = new Set(FALLBACK_DATASET.map((holiday) => holiday.date))

function nextMondays(count: number): string[] {
  const enabled = new Set<string>(ENABLED_MONTHS)
  const out: string[] = []
  let cursor = addDays(todayISO(), 31)
  while (new Date(`${cursor}T00:00:00Z`).getUTCDay() !== 1) cursor = addDays(cursor, 1)
  for (let i = 0; i < 400 && out.length < count; i += 1) {
    const end = addDays(cursor, 6)
    const plan = planVacationBlock(cursor, HOLIDAYS)
    if (enabled.has(cursor.slice(0, 7)) && enabled.has(end.slice(0, 7)) && !plan.correction) out.push(cursor)
    cursor = addDays(cursor, 7)
  }
  assert.equal(out.length, count, "no hay suficientes semanas habilitadas en el ciclo")
  return out
}

const [WEEK_1, WEEK_2, WEEK_3] = nextMondays(3)

async function seedUser(id: string, role: string): Promise<void> {
  await mutate(
    `INSERT INTO users (id, username, password_hash, role, celula, created_at)
     VALUES (?, ?, 'x', ?, ?, ?)`,
    [id, `${id}@test.local`, role, null, new Date().toISOString()],
  )
}

async function storedStatus(requestId: string): Promise<string | undefined> {
  const rows = await query<{ status: string }>(
    "SELECT status FROM vacation_supervisor_requests WHERE id = ?",
    [requestId],
  )
  return rows[0]?.status
}

describe("vacaciones de la PM", () => {
  before(async () => {
    await resetDb()
    await testDb()
    // Meta de feriados al día: evita que el service salga a la API en el test.
    await setHolidayMeta("last_fetch", todayISO())
  })

  beforeEach(async () => {
    await mutate("DELETE FROM vacation_supervisor_requests")
    await mutate("DELETE FROM vacation_supervisor_config")
    await mutate("DELETE FROM users WHERE username LIKE '%@test.local'")
    await seedUser(PM_ID, "pm")
    await seedUser(SUP_ID, "supervisor")
  })

  it("la PM pide y su pedido nace aprobado en la DB", async () => {
    const request = await requestSupervisorVacation(PM_ID, [{ startDate: WEEK_1 }])

    assert.equal(request.status, "approved")
    assert.equal(request.userId, PM_ID)
    assert.equal(request.blocks.length, 1)
    assert.equal(request.blocks[0].startDate, WEEK_1)
    assert.equal(request.blocks[0].endDate, addDays(WEEK_1, 6))
    assert.equal(await storedStatus(request.id), "approved")
  })

  it("un supervisor sigue naciendo pendiente", async () => {
    const request = await requestSupervisorVacation(SUP_ID, [{ startDate: WEEK_1 }])

    assert.equal(request.status, "pending")
    assert.equal(await storedStatus(request.id), "pending")
  })

  it("el guard no se abrió de más: otros roles rechazan sin escribir", async () => {
    await seedUser("user-admin-vacaciones", "admin")
    await seedUser("user-member-vacaciones", "member")

    for (const id of ["user-admin-vacaciones", "user-member-vacaciones"]) {
      await assert.rejects(requestSupervisorVacation(id, [{ startDate: WEEK_1 }]), /No autorizado\./)
    }
    const rows = await query("SELECT id FROM vacation_supervisor_requests")
    assert.equal(rows.length, 0)
  })

  it("la PM queda en el pool global que ven los supervisores", async () => {
    const mine = await requestSupervisorVacation(PM_ID, [{ startDate: WEEK_1 }])

    const all = await listAllSupervisorVacations()
    assert.equal(all.find((request) => request.id === mine.id)?.status, "approved")
  })

  it("un supervisor no puede pedir la semana que tomó la PM", async () => {
    await requestSupervisorVacation(PM_ID, [{ startDate: WEEK_1 }])

    await assert.rejects(
      requestSupervisorVacation(SUP_ID, [{ startDate: WEEK_1 }]),
      /vacaciones en ese período|fechas justo antes/,
    )
  })

  it("la PM cancela su pedido y la semana se libera", async () => {
    const mine = await requestSupervisorVacation(PM_ID, [{ startDate: WEEK_1 }])

    await cancelSupervisorVacation(PM_ID, mine.id)
    assert.equal(await storedStatus(mine.id), "cancelled")

    // Cancelar dos veces es idempotente, y la semana vuelve a estar libre.
    await cancelSupervisorVacation(PM_ID, mine.id)
    const freed = await requestSupervisorVacation(SUP_ID, [{ startDate: WEEK_1 }])
    assert.equal(freed.status, "pending")
  })

  it("el supervisor NO puede cancelar su pedido (solo la PM)", async () => {
    const request = await requestSupervisorVacation(SUP_ID, [{ startDate: WEEK_1 }])

    await assert.rejects(cancelSupervisorVacation(SUP_ID, request.id), /No autorizado\./)
    assert.equal(await storedStatus(request.id), "pending")
  })

  it("la PM respeta el máximo de bloques", async () => {
    await requestSupervisorVacation(PM_ID, [{ startDate: WEEK_1 }, { startDate: WEEK_2 }])

    await assert.rejects(
      requestSupervisorVacation(PM_ID, [{ startDate: WEEK_3 }]),
      /el máximo para tu configuración es 2/,
    )
  })
})
