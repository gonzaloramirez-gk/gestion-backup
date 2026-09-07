/**
 * Actividad de supervisores + bloqueo de dispositivos (spec 2026-09).
 *
 * Cubre: agrupado día → supervisor con conteo, primera/última hora y
 * entradas (hora, tarea, destinatarios); rango inválido cae al default en la
 * page. Y el detector de UA móviles/tablets del proxy (iPhone, Android con
 * o sin "Mobile", iPad, Kindle/Silk, sec-ch-ua-mobile).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { getSupervisorActivity } from "@/lib/services/supervisor-activity"
import { isMobileOrTabletDevice } from "@/proxy"
import { resetDb, testDb } from "./helpers/db"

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

async function seedPerson(id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedBankTask(id: string, title: string): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, description, scope, created_by, created_at, updated_at) VALUES (?, ?, 'https://link.test', NULL, 'shared', 'user-sup1', ?, ?)",
    args: [id, title, now, now],
  })
}

async function seedAssignment(
  id: string,
  taskId: string,
  personId: string,
  assignDate: string,
  assignedBy: string,
  createdAt: string,
): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at) VALUES (?, ?, ?, ?, ?, 'https://link.test', ?)",
    args: [id, taskId, personId, assignDate, assignedBy, createdAt],
  })
}

describe("getSupervisorActivity — día → supervisor → entradas", () => {
  it("agrupa por día desc, supervisor por conteo desc y entradas por hora asc", async () => {
    await seedUser("user-sup1", "sup1", "M6")
    await seedUser("user-sup2", "sup2", "M9")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedBankTask("bank-a", "Tarea A")
    await seedBankTask("bank-b", "Tarea B")

    // sup1 asigna A a juan (09:15) y a ana (09:15, misma acción) + B a juan (17:40).
    // sup2 asigna A a ana (10:02).
    await seedAssignment("asg-1", "bank-a", "juan.perez", "2026-08-12", "user-sup1", "2026-08-12T12:15:00.000Z")
    await seedAssignment("asg-2", "bank-a", "ana.gomez", "2026-08-12", "user-sup1", "2026-08-12T12:15:40.000Z")
    await seedAssignment("asg-3", "bank-b", "juan.perez", "2026-08-12", "user-sup1", "2026-08-12T20:40:00.000Z")
    await seedAssignment("asg-4", "bank-b", "ana.gomez", "2026-08-12", "user-sup2", "2026-08-12T13:02:00.000Z")
    await seedAssignment("asg-5", "bank-b", "ana.gomez", "2026-08-11", "user-sup1", "2026-08-11T14:00:00.000Z")

    const days = await getSupervisorActivity("2026-08-11", "2026-08-12")

    // Días desc.
    assert.deepEqual(days.map((d) => d.date), ["2026-08-12", "2026-08-11"])
    const today = days[0]
    assert.equal(today.total, 4)
    // Supervisores por conteo desc.
    assert.deepEqual(
      today.supervisors.map((s) => ({ name: s.supervisorName, count: s.count, celula: s.celula })),
      [
        { name: "sup1", count: 3, celula: "M6" },
        { name: "sup2", count: 1, celula: "M9" },
      ],
    )
    const sup1 = today.supervisors[0]
    assert.equal(sup1.firstAt, "09:15")
    assert.equal(sup1.lastAt, "17:40")
    // Misma tarea + mismo minuto → UNA entrada con ambos destinatarios.
    assert.deepEqual(
      sup1.entries.map((e) => ({ time: e.time, task: e.taskTitle, to: e.recipients.map((r) => r.personName) })),
      [
        { time: "09:15", task: "Tarea A", to: ["Ana Gomez", "Juan Perez"] },
        { time: "17:40", task: "Tarea B", to: ["Juan Perez"] },
      ],
    )
  })

  it("rango sin asignaciones → lista vacía", async () => {
    const days = await getSupervisorActivity("2026-08-12", "2026-08-12")
    assert.deepEqual(days, [])
  })
})

describe("isMobileOrTabletDevice — bloqueo de teléfonos y tablets", () => {
  const desktopChrome =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
  const iPhone = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1"
  const androidPhone =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36"
  const androidTablet = "Mozilla/5.0 (Linux; Android 13; SM-X810) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
  const iPad = "Mozilla/5.0 (iPad; CPU OS 16_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.0 Mobile/15E148 Safari/604.1"
  const macSafari = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15"

  it("teléfonos y tablets se bloquean; desktop pasa", () => {
    assert.equal(isMobileOrTabletDevice(iPhone, null), true)
    assert.equal(isMobileOrTabletDevice(androidPhone, null), true)
    assert.equal(isMobileOrTabletDevice(androidTablet, null), true)
    assert.equal(isMobileOrTabletDevice(iPad, null), true)
    assert.equal(isMobileOrTabletDevice(desktopChrome, null), false)
    assert.equal(isMobileOrTabletDevice(macSafari, null), false)
  })

  it("sec-ch-ua-mobile (?1) bloquea aunque el UA no diga nada", () => {
    assert.equal(isMobileOrTabletDevice(desktopChrome, "?1"), true)
    assert.equal(isMobileOrTabletDevice(desktopChrome, "?0"), false)
  })
})
