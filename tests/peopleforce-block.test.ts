/**
 * PeopleForce guards & badges — RED suite (task 4.1). Offline: temp DB.
 *
 * Cubre REQ-6 (assignTasks bloquea TODA la llamada con nombres+fecha y cero
 * inserts; filas pre-existentes intactas; el ON CONFLICT legacy sigue
 * aplicando sin licencia; path de grupo), DaySummary.leaveByPerson (REQ-7,
 * badges del resumen) y ausentes[].onLeave del PM dashboard (nunca ocultos,
 * counts intactos, exclusions intactas).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { resetDb, testDb } from "./helpers/db"
import { assignTasks, buildSummary } from "@/lib/services/daily-tasks"
import { isShortLeaveType } from "@/lib/domain/timeoff"
import { getPmDashboard } from "@/lib/services/pm-dashboard"
import { listLicensesWeek } from "@/lib/services/peopleforce"
import { addDays, toArgWeekday, todayISO } from "@/lib/domain/date"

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

async function seedMember(id: string, userId: string, personId: string | null, name: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', 'active', ?, NULL, 30, NULL, ?)",
    args: [id, userId, personId, name, "2026-01-01", "2026-01-01"],
  })
}

async function seedBankTask(id: string, title: string, createdBy: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, description, scope, position, created_by, created_at, updated_at) VALUES (?, ?, ?, NULL, 'shared', 0, ?, ?, ?)",
    args: [id, title, "https://example.com/t", createdBy, new Date().toISOString(), new Date().toISOString()],
  })
}

async function seedPfLeave(id: string, personId: string, leaveType: string, startsOn: string, endsOn: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, 'member-x', ?, ?, ?, NULL, 1, 'emp@grupokelsoft.com', ?, ?)",
    args: [id, personId, leaveType, startsOn, endsOn, new Date().toISOString(), new Date().toISOString()],
  })
}

async function countAssignments(): Promise<number> {
  const result = await db.execute("SELECT COUNT(*) AS n FROM task_assignments")
  return Number((result.rows[0] as unknown as { n: number }).n)
}

const LEAVE_DATE = "2026-09-10"

describe("assignTasks bloquea NEW assignments (REQ-6)", () => {
  it("persona con licencia oficial en assignDate → error con nombre y fecha; cero inserts", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("veronica.cedeno", "Veronica Cedeno")
    await seedMember("member-v", "user-m6", "veronica.cedeno", "Veronica Cedeno")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "veronica.cedeno", "Enfermedad", LEAVE_DATE, LEAVE_DATE)

    await assert.rejects(
      () => assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["veronica.cedeno"], assignDate: LEAVE_DATE }),
      /No se pueden asignar tareas: Veronica Cedeno está de licencia el 2026-09-10\./,
    )
    assert.equal(await countAssignments(), 0)
  })

  it("turno médico o trámite rápido NO bloquea: no es licencia para daily-tasks", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("veronica.cedeno", "Veronica Cedeno")
    await seedMember("member-v", "user-m6", "veronica.cedeno", "Veronica Cedeno")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "veronica.cedeno", "Turno médico o trámite rápido", LEAVE_DATE, LEAVE_DATE)

    const result = await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["veronica.cedeno"], assignDate: LEAVE_DATE })
    assert.deepEqual(result, { assigned: 1, skipped: 0 })
    assert.equal(await countAssignments(), 1)
  })

  it("mixto: Vacaciones bloquea y nombra solo a esa persona; el turno médico no suma", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", LEAVE_DATE, LEAVE_DATE)
    await seedPfLeave("pf-2", "ana.gomez", "Turno médico o trámite rápido", LEAVE_DATE, LEAVE_DATE)

    await assert.rejects(
      () => assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez", "ana.gomez"], assignDate: LEAVE_DATE }),
      /No se pueden asignar tareas: Juan Perez está de licencia el 2026-09-10\./,
    )
    assert.equal(await countAssignments(), 0)
  })

  it("all-or-nothing: UNA persona con licencia tumba la llamada completa (varias personas)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "ana.gomez", "Enfermedad", LEAVE_DATE, LEAVE_DATE)

    await assert.rejects(
      () => assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez", "ana.gomez"], assignDate: LEAVE_DATE }),
      /Ana Gomez está de licencia el 2026-09-10\./,
    )
    assert.equal(await countAssignments(), 0)
  })

  it("varias personas con licencia → nombres separados por coma", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", LEAVE_DATE, LEAVE_DATE)
    await seedPfLeave("pf-2", "ana.gomez", "Enfermedad", LEAVE_DATE, LEAVE_DATE)

    await assert.rejects(
      () => assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez", "ana.gomez"], assignDate: LEAVE_DATE }),
      // El orden de los nombres no está garantizado (ORDER BY starts_on).
      /(Juan Perez.*Ana Gomez|Ana Gomez.*Juan Perez).*están de licencia el 2026-09-10\./,
    )
    assert.equal(await countAssignments(), 0)
  })

  it("path de grupo: miembro del grupo con licencia → bloqueado igual", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "ana.gomez", "Enfermedad", LEAVE_DATE, LEAVE_DATE)
    await db.execute({
      sql: "INSERT INTO task_groups (id, name, owner_user_id, created_at) VALUES (?, ?, ?, ?)",
      args: ["group-1", "G1", "user-m6", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO task_group_members (group_id, person_id, created_at) VALUES (?, ?, ?)",
      args: ["group-1", "ana.gomez", new Date().toISOString()],
    })

    await assert.rejects(
      () => assignTasks("user-m6", { taskIds: ["task-1"], personIds: [], assignDate: LEAVE_DATE, groupId: "group-1" }),
      /Ana Gomez está de licencia el 2026-09-10\./,
    )
    assert.equal(await countAssignments(), 0)
  })

  it("filas pre-existentes quedan INTACTAS tras la llamada bloqueada", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", LEAVE_DATE, LEAVE_DATE)
    // Fila pre-existente de OTRO día (asignada antes de la licencia).
    await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-09-05" })
    assert.equal(await countAssignments(), 1)

    await assert.rejects(
      () => assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: LEAVE_DATE }),
      /Juan Perez está de licencia el 2026-09-10\./,
    )
    assert.equal(await countAssignments(), 1)
  })

  it("sin licencia: el ON CONFLICT legacy sigue aplicando (re-asignar el mismo triple → skip, fila única)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")

    const first = await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: LEAVE_DATE })
    const second = await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: LEAVE_DATE })
    assert.deepEqual(first, { assigned: 1, skipped: 0 })
    assert.deepEqual(second, { assigned: 0, skipped: 1 })
    assert.equal(await countAssignments(), 1)
  })
})

describe("isShortLeaveType (turno médico no es licencia para daily-tasks)", () => {
  it("matchea el tipo exacto de la API", () => {
    assert.equal(isShortLeaveType("Turno médico o trámite rápido"), true)
  })

  it("matchea variantes de capitalización, tildes y espacios", () => {
    assert.equal(isShortLeaveType("TURNO MEDICO O TRAMITE RAPIDO"), true)
    assert.equal(isShortLeaveType("  turno médico o trámite rápido  "), true)
  })

  it("no matchea licencias reales, parciales ni vacío", () => {
    assert.equal(isShortLeaveType("Vacaciones"), false)
    assert.equal(isShortLeaveType("Enfermedad"), false)
    assert.equal(isShortLeaveType("Duelo"), false)
    assert.equal(isShortLeaveType("Turno médico"), false)
    assert.equal(isShortLeaveType(""), false)
  })
})

describe("DaySummary.leaveByPerson (REQ-7)", () => {
  it("persona con licencia oficial en la fecha → leaveType en leaveByPerson", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", LEAVE_DATE, LEAVE_DATE)
    // Asignación PRE-existente sembrada directo: asignar en la fecha de
    // licencia ahora (correctamente) está bloqueado por assignTasks.
    await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
      args: ["assign-1", "task-1", "juan.perez", LEAVE_DATE, "user-m6", "https://example.com/t", new Date().toISOString()],
    })

    const summary = await buildSummary(LEAVE_DATE)
    assert.equal(summary.leaveByPerson["juan.perez"], "Vacaciones")
  })

  it("turno médico o trámite rápido NO entra en leaveByPerson (Vacaciones sí)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedBankTask("task-1", "T1", "user-m6")
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", LEAVE_DATE, LEAVE_DATE)
    await seedPfLeave("pf-2", "ana.gomez", "Turno médico o trámite rápido", LEAVE_DATE, LEAVE_DATE)
    // Asignaciones pre-existentes sembradas directo (assignTasks bloquearía por juan).
    await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
      args: ["assign-1", "task-1", "juan.perez", LEAVE_DATE, "user-m6", "https://example.com/t", new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, position, created_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?)",
      args: ["assign-2", "task-1", "ana.gomez", LEAVE_DATE, "user-m6", "https://example.com/t", new Date().toISOString()],
    })

    const summary = await buildSummary(LEAVE_DATE)
    assert.equal(summary.leaveByPerson["juan.perez"], "Vacaciones")
    assert.equal(summary.leaveByPerson["ana.gomez"], undefined)
  })

  it("sin licencias → leaveByPerson vacío y el resumen no se rompe", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedBankTask("task-1", "T1", "user-m6")
    await assignTasks("user-m6", { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: LEAVE_DATE })

    const summary = await buildSummary(LEAVE_DATE)
    assert.deepEqual(summary.leaveByPerson, {})
    assert.equal(summary.total, 1)
  })
})

describe("PM ausentes onLeave (REQ-7) — nunca ocultos, counts intactos", () => {
  it("ausente con licencia oficial en `hasta` → sigue listado con onLeave: true", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    await seedPfLeave("pf-1", "ana.gomez", "Enfermedad", "2026-08-12", "2026-08-12")

    const data = await getPmDashboard({ desde: "2026-08-12", hasta: "2026-08-12", celula: null })
    assert.deepEqual(data.ausentes, [{ personId: "ana.gomez", personName: "Ana Gomez", celula: "M6", onLeave: true, onSanction: false, picture: null, justification: null }])
  })

  it("ausente SIN licencia → onLeave: false (campo presente)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")

    const data = await getPmDashboard({ desde: "2026-08-12", hasta: "2026-08-12", celula: null })
    assert.deepEqual(data.ausentes, [{ personId: "ana.gomez", personName: "Ana Gomez", celula: "M6", onLeave: false, onSanction: false, picture: null, justification: null }])
  })
})

describe("listLicensesWeek — mini calendario Lu..Vi del PM (weekStart lunes ISO)", () => {
  // Semana de referencia: lunes 2026-09-07 → viernes 2026-09-11.
  const MONDAY = "2026-09-07"

  /** Lunes de la semana ART actual (default del helper sin argumento). */
  function currentMonday(): string {
    const today = todayISO()
    return addDays(today, -toArgWeekday(new Date(`${today}T12:00:00Z`)))
  }

  /** isToday siempre se calcula contra el hoy ART real (determinista). */
  function expectedIsToday(dates: string[]): boolean[] {
    const today = todayISO()
    return dates.map((date) => date === today)
  }

  async function seedWeekFixture(): Promise<void> {
    await seedUser("user-m6", "m6", "M6")
    await seedUser("user-m9", "m9", "M9")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedPerson("pedro.lopez", "Pedro Lopez")
    // Dedupe: misma persona en dos células → vale la primera del roster
    // (orden por nombre: "Ana Gomez" antes que "Zed Clone").
    await seedMember("member-ana-m6", "user-m6", "ana.gomez", "Ana Gomez")
    await seedMember("member-ana-m9", "user-m9", "ana.gomez", "Zed Clone")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-p", "user-m9", "pedro.lopez", "Pedro Lopez")
    // Juan: toda la semana; Ana: solo el miércoles; Pedro: solapa desde el
    // finde anterior hasta el lunes.
    await seedPfLeave("pf-juan", "juan.perez", "Vacaciones", "2026-09-07", "2026-09-11")
    await seedPfLeave("pf-ana", "ana.gomez", "Enfermedad", "2026-09-09", "2026-09-09")
    await seedPfLeave("pf-pedro", "pedro.lopez", "Duelo", "2026-09-05", "2026-09-07")
    // Fuera de la semana → no figura.
    await seedPfLeave("pf-next", "juan.perez", "Vacaciones", "2026-09-14", "2026-09-14")
    // No oficial dentro de la semana → no figura (el espejo solo sirve official=1).
    await db.execute({
      sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, 'member-x', ?, ?, ?, NULL, 0, 'emp@grupokelsoft.com', ?, ?)",
      args: ["pf-unofficial", "pedro.lopez", "Trámite", "2026-09-10", "2026-09-10", new Date().toISOString(), new Date().toISOString()],
    })
  }

  it("lunes explícito: Lu..Vi con solape de rangos, official=1 y dedupe por persona", async () => {
    await seedWeekFixture()

    const week = await listLicensesWeek(MONDAY)

    assert.deepEqual(week.map((d) => d.date), ["2026-09-07", "2026-09-08", "2026-09-09", "2026-09-10", "2026-09-11"])
    assert.deepEqual(week.map((d) => d.weekdayLabel), ["Lu", "Ma", "Mi", "Ju", "Vi"])
    assert.deepEqual(week.map((d) => d.isToday), expectedIsToday(week.map((d) => d.date)))
    // Lunes: Juan (semana completa) + Pedro (solape finde→lunes), por nombre.
    assert.deepEqual(week[0].leaves, [
      { personName: "Juan Perez", celula: "M6", leaveType: "Vacaciones" },
      { personName: "Pedro Lopez", celula: "M9", leaveType: "Duelo" },
    ])
    // Miércoles: Ana (dedupe → primera del roster: M6) + Juan, por nombre.
    assert.deepEqual(week[2].leaves, [
      { personName: "Ana Gomez", celula: "M6", leaveType: "Enfermedad" },
      { personName: "Juan Perez", celula: "M6", leaveType: "Vacaciones" },
    ])
    // Jueves: solo Juan (la fila no oficial de Pedro no figura).
    assert.deepEqual(week[3].leaves, [{ personName: "Juan Perez", celula: "M6", leaveType: "Vacaciones" }])
  })

  it("cruce de mes: lunes 31 ago → viernes 4 sep, con solapes en ambos bordes", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedPerson("ana.gomez", "Ana Gomez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")
    await seedMember("member-a", "user-m6", "ana.gomez", "Ana Gomez")
    // Juan: domingo 30 ago → martes 1 sep (cubre Lu 31 + Ma 1).
    await seedPfLeave("pf-juan", "juan.perez", "Vacaciones", "2026-08-30", "2026-09-01")
    // Ana: jueves 3 → sábado 5 sep (cubre Ju 3 + Vi 4).
    await seedPfLeave("pf-ana", "ana.gomez", "Enfermedad", "2026-09-03", "2026-09-05")

    const week = await listLicensesWeek("2026-08-31")

    assert.deepEqual(week.map((d) => d.date), ["2026-08-31", "2026-09-01", "2026-09-02", "2026-09-03", "2026-09-04"])
    assert.deepEqual(week.map((d) => d.isToday), expectedIsToday(week.map((d) => d.date)))
    assert.deepEqual(week[0].leaves, [{ personName: "Juan Perez", celula: "M6", leaveType: "Vacaciones" }])
    assert.deepEqual(week[1].leaves, [{ personName: "Juan Perez", celula: "M6", leaveType: "Vacaciones" }])
    assert.deepEqual(week[2].leaves, [])
    assert.deepEqual(week[3].leaves, [{ personName: "Ana Gomez", celula: "M6", leaveType: "Enfermedad" }])
    assert.deepEqual(week[4].leaves, [{ personName: "Ana Gomez", celula: "M6", leaveType: "Enfermedad" }])
  })

  it("semana custom futura: trae lo suyo sin arrastrar la semana anterior", async () => {
    await seedWeekFixture()

    const week = await listLicensesWeek("2026-09-14")

    assert.deepEqual(week.map((d) => d.date), ["2026-09-14", "2026-09-15", "2026-09-16", "2026-09-17", "2026-09-18"])
    assert.deepEqual(week.map((d) => d.isToday), expectedIsToday(week.map((d) => d.date)))
    // Solo el pf-next de Juan (2026-09-14); su licencia 07..11 no filtra.
    assert.deepEqual(week[0].leaves, [{ personName: "Juan Perez", celula: "M6", leaveType: "Vacaciones" }])
    assert.ok(week.slice(1).every((d) => d.leaves.length === 0))
  })

  it("semana vacía → 5 días sin licencias", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")

    const week = await listLicensesWeek(MONDAY)

    assert.equal(week.length, 5)
    assert.ok(week.every((d) => d.leaves.length === 0))
  })

  it("sin argumento → semana ART actual (lunes..viernes del todayISO real)", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")

    const week = await listLicensesWeek()

    const monday = currentMonday()
    assert.deepEqual(week.map((d) => d.date), [0, 1, 2, 3, 4].map((i) => addDays(monday, i)))
    assert.deepEqual(week.map((d) => d.isToday), expectedIsToday(week.map((d) => d.date)))
  })

  it("weekStart inválido (no ISO) → cae al lunes de la semana actual", async () => {
    await seedUser("user-m6", "m6", "M6")
    await seedPerson("juan.perez", "Juan Perez")
    await seedMember("member-j", "user-m6", "juan.perez", "Juan Perez")

    const week = await listLicensesWeek("no-es-una-fecha")

    const monday = currentMonday()
    assert.deepEqual(week.map((d) => d.date), [0, 1, 2, 3, 4].map((i) => addDays(monday, i)))
  })
})