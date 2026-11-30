/**
 * PM dashboard — agregados del bento /pm (spec pm-dashboard, design
 * pm-dashboard-rework).
 *
 * Cubre: M1 (primer ingreso tardío > 09:25 ART, SIN LATE_LOGIN_CUTOFF,
 * re-ingresos no cuentan), M2 (ubicación nueva vs 4 previas non-null;
 * sin historial → no figura), M6 (baches recalculados en vivo desde
 * task_sheet_rows por la capa canónica), puntualidad %, logs de acceso solo matched=1,
 * bucket "Sin célula" solo para matcheados sin célula, filtro por célula,
 * KPIs y la analítica de accesos pm-ui-revamp (accessByHour 24 buckets
 * ART, accessByGeo por ubicación, LIMIT 2000 sin truncar).
 *
 * RED primero (sdd-apply): estos tests se escriben ANTES que el service
 * lib/services/pm-dashboard.ts.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { getPmDashboard, type PmFilters } from "@/lib/services/pm-dashboard"
import { insertLog, updateLocation } from "@/lib/db/repos/login-logs"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { createAttendanceJustification } from "@/lib/db/repos/attendance-justifications"
import { addDays, toArgWeekday, todayISO } from "@/lib/domain/date"
import { GET } from "@/app/api/pm/licenses-week/route"
import { getLicensesWeek, parseLicensesWeekOffset, resolveLicensesWeekStart } from "@/lib/services/pm-api"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

// ---------------------------------------------------------------------------
// Seeds (SQL directo sobre el schema real)
// ---------------------------------------------------------------------------

async function seedUser(db: Client, id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(db: Client, id: string, displayName: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString()],
  })
}

async function seedMember(
  db: Client,
  id: string,
  userId: string,
  personId: string | null,
  name: string,
  status = "active",
): Promise<void> {
  await db.execute({
    sql: "INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at) VALUES (?, ?, ?, ?, '', '#0a84ff', ?, ?, NULL, 30, NULL, ?)",
    args: [id, userId, personId, name, status, "2026-01-01", "2026-01-01"],
  })
}

type SeedLogin = {
  personId: string | null
  at: string
  ip?: string
  location?: string | null
  matched?: boolean
  email?: string
}

async function seedLogin(db: Client, input: SeedLogin): Promise<void> {
  const log = await insertLog({
    personId: input.personId,
    email: input.email ?? "persona@grupokelsoft.com",
    loggedInAt: input.at,
    ip: input.ip ?? "1.1.1.1",
    userAgent: "test",
    matched: input.matched ?? true,
  })
  if (input.location != null) {
    await updateLocation(log.id, input.location)
  }
}

async function seedAttendance(db: Client, userId: string, memberId: string, date: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO attendance (id, user_id, member_id, date, marked_at, created_at) VALUES (?, ?, ?, ?, '09:00', ?)",
    args: [`att-${userId}-${memberId}-${date}`, userId, memberId, date, new Date().toISOString()],
  })
}

async function seedTask(
  db: Client,
  id: string,
  title: string,
  opts: { createdBy?: string; sheetUrl?: string | null } = {},
): Promise<void> {
  await db.execute({
    sql: "INSERT INTO tasks (id, created_by, title, description, priority, status, due_date, completed_at, sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at) VALUES (?, ?, ?, NULL, 'medium', 'queued', NULL, NULL, ?, NULL, NULL, 120, ?)",
    args: [id, opts.createdBy ?? "user-m6", title, opts.sheetUrl ?? null, new Date().toISOString()],
  })
}

async function seedDailyStat(
  db: Client,
  taskId: string,
  memberId: string,
  date: string,
  gapSeconds: number,
  count = 1,
): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end) VALUES (?, ?, ?, 'done', ?, NULL, NULL, NULL, 0, ?, 0, 0, NULL, NULL)",
    args: [taskId, memberId, date, count, gapSeconds],
  })
}

async function seedAssignment(db: Client, id: string, taskId: string, personId: string, assignDate: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_assignments (id, task_id, person_id, assign_date, assigned_by, link_snapshot, created_at) VALUES (?, ?, ?, ?, 'user-m6', 'https://link.test', ?)",
    args: [id, taskId, personId, assignDate, new Date().toISOString()],
  })
}

/** task_assignments.task_id → task_bank(id): el banco es la FK real. */
async function seedBankTask(db: Client, id: string, title: string): Promise<void> {
  const now = new Date().toISOString()
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, description, scope, created_by, created_at, updated_at) VALUES (?, ?, 'https://link.test', NULL, 'shared', 'user-m6', ?, ?)",
    args: [id, title, now, now],
  })
}

async function seedOpenEvent(db: Client, assignmentId: string, openedAt: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_open_events (id, assignment_id, opened_at, ip, user_agent) VALUES (?, ?, ?, '1.1.1.1', 'test')",
    args: [`ev-${assignmentId}-${openedAt}`, assignmentId, openedAt],
  })
}

function filters(overrides: Partial<PmFilters> = {}): PmFilters {
  return { desde: "2026-08-12", hasta: "2026-08-12", celula: null, ...overrides }
}

/**
 * Fixture principal: 2 células (M6/M9), una persona matcheada SIN member
 * (luis.rey → bucket "Sin célula"), un login unmatched (ghost → excluido),
 * tareas con planilla (task-a con baches; task-zero con SUM 0), asignaciones
 * y asistencia.
 */
async function seedMainFixture(): Promise<void> {
  await seedUser(db, "user-m6", "m6", "M6")
  await seedUser(db, "user-m9", "m9", "M9")
  await seedPerson(db, "juan.perez", "Juan Perez")
  await seedPerson(db, "ana.gomez", "Ana Gomez")
  await seedPerson(db, "pedro.lopez", "Pedro Lopez")
  await seedPerson(db, "luis.rey", "Luis Rey")
  await seedPerson(db, "carlos.gomez", "Carlos Gomez")
  await seedPerson(db, "dario.gomez", "Dario Gomez")
  await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")
  await seedMember(db, "member-ana", "user-m6", "ana.gomez", "Ana Gomez")
  await seedMember(db, "member-pedro", "user-m9", "pedro.lopez", "Pedro Lopez")
  await seedMember(db, "member-carlos", "user-m6", "carlos.gomez", "Carlos Gomez")
  await seedMember(db, "member-dario", "user-m6", "dario.gomez", "Dario Gomez")
  await seedMember(db, "member-recess", "user-m6", null, "En Receso", "recess")

  // Logins del 12/08 (jornada ART 2026-08-12): juan entra 10:00 ART y
  // re-ingresa 2 veces; ana a horario; pedro post-mediodía ART (sin cutoff);
  // luis.rey sin member; ghost sin emparejar (matched=0).
  await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T13:00:00.000Z", location: "Salta, Salta" })
  await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T15:00:00.000Z", location: "Salta, Salta" })
  await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T17:00:00.000Z", location: "Salta, Salta" })
  await seedLogin(db, { personId: "ana.gomez", at: "2026-08-12T12:00:00.000Z", location: "Buenos Aires, Buenos Aires" })
  await seedLogin(db, { personId: "pedro.lopez", at: "2026-08-12T16:00:00.000Z", location: "Córdoba, Córdoba" })
  await seedLogin(db, { personId: "luis.rey", at: "2026-08-12T13:30:00.000Z", location: "Neuquén, Neuquén" })
  await seedLogin(db, { personId: null, at: "2026-08-12T14:00:00.000Z", matched: false, email: "ghost@grupokelsoft.com" })

  await seedAttendance(db, "user-m6", "member-juan", "2026-08-12")
  await seedAttendance(db, "user-m6", "member-ana", "2026-08-12")
  await seedAttendance(db, "user-m9", "member-pedro", "2026-08-12")
  // Carlos: marcó asistencia (entró por /asistencias) aunque no haya login
  // OAuth → NO es ausente. Dario: sin login y sin marcación → ausente.
  await seedAttendance(db, "user-m6", "member-carlos", "2026-08-12")

  await seedTask(db, "task-a", "Tarea A", { sheetUrl: "https://docs.google.com/spreadsheets/d/aaa" })
  await seedTask(db, "task-b", "Tarea B", { createdBy: "user-m9", sheetUrl: null })
  await seedTask(db, "task-zero", "Tarea Cero", { sheetUrl: "https://docs.google.com/spreadsheets/d/zzz" })
  await seedDailyStat(db, "task-a", "member-juan", "2026-08-11", 3000, 10)
  await seedDailyStat(db, "task-a", "member-juan", "2026-08-12", 2400, 8)
  await seedDailyStat(db, "task-zero", "member-ana", "2026-08-12", 0, 2)

  // Filas de planilla REALES del 08-12: el dashboard recalcula el bache en vivo
  // desde `task_sheet_rows` (capa canónica), no desde `task_daily_stats`. Hueco
  // 09:05→09:45 = 40 min, el mismo neto que declara el stat.
  await insertSheetRows("task-a", [
    { memberId: "member-juan", date: "2026-08-12", result: "done", timestampStart: "2026-08-12 09:00:00", timestampEnd: "2026-08-12 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
    { memberId: "member-juan", date: "2026-08-12", result: "done", timestampStart: "2026-08-12 09:45:00", timestampEnd: "2026-08-12 09:50:00", elapsedSeconds: 300, sortOrder: 2 },
  ])

  await seedBankTask(db, "task-a", "Tarea A")
  await seedBankTask(db, "task-b", "Tarea B")
  await seedBankTask(db, "task-zero", "Tarea Cero")
  await seedAssignment(db, "asg-1", "task-a", "juan.perez", "2026-08-12")
  await seedAssignment(db, "asg-2", "task-a", "ana.gomez", "2026-08-12")
  await seedAssignment(db, "asg-3", "task-b", "pedro.lopez", "2026-08-12")
  await seedAssignment(db, "asg-4", "task-a", "luis.rey", "2026-08-12")
  await seedOpenEvent(db, "asg-1", "2026-08-12T13:10:00.000Z")
  await seedOpenEvent(db, "asg-1", "2026-08-12T14:05:00.000Z")
  await seedOpenEvent(db, "asg-3", "2026-08-12T16:30:00.000Z")
}

// ---------------------------------------------------------------------------
// M1 — logins tardíos (task 2.1)
// ---------------------------------------------------------------------------

describe("M1 — logins tardíos", () => {
  it("primer ingreso 10:00 ART figura; post-12:00 ART figura (sin cutoff); 09:00 ART no; re-ingresos no suman", async () => {
    await seedMainFixture()
    const data = await getPmDashboard(filters())

    const late = data.redZone.lateLogins
    assert.equal(late.length, 3)
    const byPerson = new Map(late.map((r) => [r.personId, r]))
    // Juan: primer ingreso 13:00 UTC = 10:00 ART → tarde, UNA sola fila pese
    // a los 2 re-ingresos posteriores.
    assert.deepEqual(
      { time: byPerson.get("juan.perez")?.time, celula: byPerson.get("juan.perez")?.celula, date: byPerson.get("juan.perez")?.date },
      { time: "10:00", celula: "M6", date: "2026-08-12" },
    )
    // Pedro: 16:00 UTC = 13:00 ART — después del cutoff del detector (12:00
    // ART) pero el dashboard lista sin cutoff (superficie de revisión).
    assert.equal(byPerson.get("pedro.lopez")?.time, "13:00")
    assert.equal(byPerson.get("pedro.lopez")?.celula, "M9")
    // Luis: matcheado sin member → figura con célula null (bucket Sin célula).
    assert.equal(byPerson.get("luis.rey")?.celula, null)
    // Ana (12:00 UTC = 09:00 ART) → a horario, no figura.
    assert.ok(!byPerson.has("ana.gomez"))
  })

  it("puntualidad 8 a horario / 2 tarde → 80%", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    for (let i = 1; i <= 10; i++) {
      const id = `persona-${i}`
      await seedPerson(db, id, `Persona ${i}`)
      await seedMember(db, `member-${id}`, "user-m6", id, `Persona ${i}`)
      // 8 personas a horario (12:00 UTC = 09:00 ART), 2 tarde (13:00 UTC).
      await seedLogin(db, {
        personId: id,
        at: i <= 8 ? "2026-08-12T12:00:00.000Z" : "2026-08-12T13:00:00.000Z",
        location: "Buenos Aires, Buenos Aires",
      })
    }
    const data = await getPmDashboard(filters())
    assert.equal(data.kpis.puntualidadPct, 80)
    assert.deepEqual(data.ingresos.daily, [{ date: "2026-08-12", onTime: 8, late: 2 }])
  })

  it("una tardanza justificada deja de contar pero queda listada marcada", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "ana.gomez", "Ana Gomez")
    await seedPerson(db, "pedro.lopez", "Pedro Lopez")
    await seedMember(db, "member-ana", "user-m6", "ana.gomez", "Ana Gomez")
    await seedMember(db, "member-pedro", "user-m6", "pedro.lopez", "Pedro Lopez")
    // Ana a horario (09:00 ART); Pedro tarde (10:00 ART).
    await seedLogin(db, { personId: "ana.gomez", at: "2026-08-12T12:00:00.000Z", location: "Buenos Aires, Buenos Aires" })
    await seedLogin(db, { personId: "pedro.lopez", at: "2026-08-12T13:00:00.000Z", location: "Buenos Aires, Buenos Aires" })

    await createAttendanceJustification({
      userId: "user-m6",
      memberId: "member-pedro",
      date: "2026-08-12",
      kind: "late",
      type: null,
      motive: "Trámite médico",
      authorUserId: "user-m6",
    })

    const data = await getPmDashboard(filters())
    // La fila sigue listada, marcada con su justificación.
    const pedro = data.redZone.lateLogins.find((r) => r.personId === "pedro.lopez")
    assert.ok(pedro)
    assert.equal(pedro.justification?.motive, "Trámite médico")
    // Deja de contar: puntualidad 100% (solo Ana) y Pedro fuera de los conteos.
    assert.equal(data.kpis.puntualidadPct, 100)
    assert.deepEqual(data.ingresos.daily, [{ date: "2026-08-12", onTime: 1, late: 0 }])
  })
})

// ---------------------------------------------------------------------------
// M2 — cambio de ubicación (task 2.2)
// ---------------------------------------------------------------------------

describe("M2 — cambio de ubicación", () => {
  it("ubicación nueva vs 4 previas non-null figura; conocida no; sin historial no", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedPerson(db, "ana.gomez", "Ana Gomez")
    await seedPerson(db, "pedro.lopez", "Pedro Lopez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")
    await seedMember(db, "member-ana", "user-m6", "ana.gomez", "Ana Gomez")
    await seedMember(db, "member-pedro", "user-m6", "pedro.lopez", "Pedro Lopez")

    // Juan: 8 logins previos (ventana del detector) con 2 null — las 4
    // previas non-null desc son [BA, Rosario, BA, Córdoba]. Actual: Salta.
    const prevs: Array<{ at: string; location: string | null }> = [
      { at: "2026-08-11T10:00:00.000Z", location: "Buenos Aires, Buenos Aires" },
      { at: "2026-08-11T09:00:00.000Z", location: "Rosario, Santa Fe" },
      { at: "2026-08-10T15:00:00.000Z", location: "Buenos Aires, Buenos Aires" },
      { at: "2026-08-10T14:00:00.000Z", location: "Córdoba, Córdoba" },
      { at: "2026-08-10T13:00:00.000Z", location: null },
      { at: "2026-08-10T12:00:00.000Z", location: "Buenos Aires, Buenos Aires" },
      { at: "2026-08-09T12:00:00.000Z", location: null },
      { at: "2026-08-09T10:00:00.000Z", location: "Buenos Aires, Buenos Aires" },
    ]
    for (const p of prevs) {
      await seedLogin(db, { personId: "juan.perez", at: p.at, location: p.location })
    }
    await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T13:00:00.000Z", location: "Salta, Salta" })

    // Ana: 4 previas BA + actual BA → conocida.
    for (const at of ["2026-08-11T10:00:00.000Z", "2026-08-10T10:00:00.000Z", "2026-08-09T10:00:00.000Z", "2026-08-08T10:00:00.000Z"]) {
      await seedLogin(db, { personId: "ana.gomez", at, location: "Buenos Aires, Buenos Aires" })
    }
    await seedLogin(db, { personId: "ana.gomez", at: "2026-08-12T12:00:00.000Z", location: "Buenos Aires, Buenos Aires" })

    // Pedro: UN solo login (sin historial) → no hay contra qué comparar.
    await seedLogin(db, { personId: "pedro.lopez", at: "2026-08-12T16:00:00.000Z", location: "Córdoba, Córdoba" })

    const data = await getPmDashboard(filters())
    assert.equal(data.redZone.locationChanges.length, 1)
    const juan = data.redZone.locationChanges[0]
    assert.deepEqual(
      { personId: juan.personId, personName: juan.personName, celula: juan.celula, location: juan.location },
      { personId: "juan.perez", personName: "Juan Perez", celula: "M6", location: "Salta, Salta" },
    )
    assert.deepEqual(juan.previousLocations, [
      "Buenos Aires, Buenos Aires",
      "Rosario, Santa Fe",
      "Buenos Aires, Buenos Aires",
      "Córdoba, Córdoba",
    ])
    assert.ok(!data.redZone.locationChanges.some((r) => r.personId === "ana.gomez"))
    assert.ok(!data.redZone.locationChanges.some((r) => r.personId === "pedro.lopez"))
  })

  it("la 8ª previa non-null contiene la ubicación actual → NO figura (window exacto del detector)", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedPerson(db, "ana.gomez", "Ana Gomez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")
    await seedMember(db, "member-ana", "user-m6", "ana.gomez", "Ana Gomez")

    // Juan: 8 previas donde SOLO 3 de las 7 más recientes son non-null y la
    // 8ª (la más antigua del window) es non-null con la ubicación actual.
    // Con window de 7 previas sería un falso positivo; con las 8 previas
    // exactas del detector, la actual SÍ está entre las 4 previas → no figura.
    const prevs: Array<{ at: string; location: string | null }> = [
      { at: "2026-08-11T10:00:00.000Z", location: "Salta, Salta" },
      { at: "2026-08-11T09:00:00.000Z", location: "Córdoba, Córdoba" },
      { at: "2026-08-10T15:00:00.000Z", location: "Rosario, Santa Fe" },
      { at: "2026-08-10T14:00:00.000Z", location: null },
      { at: "2026-08-10T13:00:00.000Z", location: null },
      { at: "2026-08-10T12:00:00.000Z", location: null },
      { at: "2026-08-09T12:00:00.000Z", location: null },
      { at: "2026-08-09T10:00:00.000Z", location: "Buenos Aires, Buenos Aires" },
    ]
    for (const p of prevs) {
      await seedLogin(db, { personId: "juan.perez", at: p.at, location: p.location })
    }
    await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T13:00:00.000Z", location: "Buenos Aires, Buenos Aires" })

    // Control: ana con 4 previas distintas → SÍ figura (la comparación corre).
    for (const at of ["2026-08-11T10:00:00.000Z", "2026-08-10T10:00:00.000Z", "2026-08-09T10:00:00.000Z", "2026-08-08T10:00:00.000Z"]) {
      await seedLogin(db, { personId: "ana.gomez", at, location: "Salta, Salta" })
    }
    await seedLogin(db, { personId: "ana.gomez", at: "2026-08-12T12:00:00.000Z", location: "Córdoba, Córdoba" })

    const data = await getPmDashboard(filters())
    assert.equal(data.redZone.locationChanges.length, 1)
    assert.equal(data.redZone.locationChanges[0].personId, "ana.gomez")
    assert.ok(!data.redZone.locationChanges.some((r) => r.personId === "juan.perez"))
  })
})

// ---------------------------------------------------------------------------
// M6 — baches por iniciativa (task 2.3)
// ---------------------------------------------------------------------------

describe("M6 — baches por iniciativa", () => {
  it("SUM 5400s → figura con 90 minutos; SUM 0 → no figura", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedPerson(db, "ana.gomez", "Ana Gomez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")
    await seedMember(db, "member-ana", "user-m6", "ana.gomez", "Ana Gomez")

    await seedTask(db, "task-m6", "Task M6", { sheetUrl: "https://docs.google.com/spreadsheets/d/m6" })
    await seedTask(db, "task-zero", "Task Cero", { sheetUrl: "https://docs.google.com/spreadsheets/d/zero" })
    await seedDailyStat(db, "task-m6", "member-juan", "2026-08-11", 3000, 10)
    await seedDailyStat(db, "task-m6", "member-juan", "2026-08-12", 2400, 8)
    await seedDailyStat(db, "task-zero", "member-ana", "2026-08-12", 0, 2)

    // Filas reales que respaldan los stats: hueco 09:05→09:55 (50 min) el 08-11
    // y 09:05→09:45 (40 min) el 08-12. El dashboard los recalcula en vivo.
    await insertSheetRows("task-m6", [
      { memberId: "member-juan", date: "2026-08-11", result: "done", timestampStart: "2026-08-11 09:00:00", timestampEnd: "2026-08-11 09:05:00", elapsedSeconds: 300, sortOrder: 1 },
      { memberId: "member-juan", date: "2026-08-11", result: "done", timestampStart: "2026-08-11 09:55:00", timestampEnd: "2026-08-11 10:00:00", elapsedSeconds: 300, sortOrder: 2 },
      { memberId: "member-juan", date: "2026-08-12", result: "done", timestampStart: "2026-08-12 09:00:00", timestampEnd: "2026-08-12 09:05:00", elapsedSeconds: 300, sortOrder: 3 },
      { memberId: "member-juan", date: "2026-08-12", result: "done", timestampStart: "2026-08-12 09:45:00", timestampEnd: "2026-08-12 09:50:00", elapsedSeconds: 300, sortOrder: 4 },
    ])

    const data = await getPmDashboard(filters({ desde: "2026-08-11", hasta: "2026-08-12" }))

    // Zona roja: solo la iniciativa con SUM > 0; minutos = (5400 + 360 intra) /
    // 60 = 96; la célula es la REAL del creador (user-m6 → M6), no "Sin célula".
    assert.equal(data.redZone.gaps.length, 1)
    assert.deepEqual(
      { taskId: data.redZone.gaps[0].taskId, title: data.redZone.gaps[0].title, celula: data.redZone.gaps[0].celula, gapSeconds: data.redZone.gaps[0].gapSeconds, gapMinutes: data.redZone.gaps[0].gapMinutes },
      { taskId: "task-m6", title: "Task M6", celula: "M6", gapSeconds: 5760, gapMinutes: 96 },
    )
    assert.equal(data.kpis.bachesMinutos, 96)

    // Baches agrupados (día/tarea/célula): una fila por día con gap.
    assert.deepEqual(
      data.baches.map((b) => ({ date: b.date, taskId: b.taskId, gapSeconds: b.gapSeconds })),
      [
        { date: "2026-08-11", taskId: "task-m6", gapSeconds: 3000 },
        { date: "2026-08-12", taskId: "task-m6", gapSeconds: 2400 },
      ],
    )

    // Iniciativas: ambas tasks con planilla, con el done de la fecha `hasta`
    // (08-12) y la célula real del creador (user-m6 → M6).
    const iniciativas = new Map(data.iniciativas.map((i) => [i.key, i]))
    assert.equal(iniciativas.get("sheets:task-m6")?.celula, "M6")
    assert.equal(iniciativas.get("sheets:task-zero")?.celula, "M6")
    assert.deepEqual(iniciativas.get("sheets:task-m6")?.doneToday, 8)
    assert.deepEqual(iniciativas.get("sheets:task-zero")?.doneToday, 2)

    // Top de baches general: desc por tamaño con persona + iniciativa.
    assert.deepEqual(
      data.topBaches.map((b) => ({ personName: b.personName, taskId: b.taskId, minutes: b.minutes, date: b.date })),
      [
        { personName: "Juan Perez", taskId: "task-m6", minutes: 53, date: "2026-08-11" },
        { personName: "Juan Perez", taskId: "task-m6", minutes: 43, date: "2026-08-12" },
      ],
    )
  })
})

// ---------------------------------------------------------------------------
// KPIs, logs de acceso, buckets y filtro célula (task 2.4)
// ---------------------------------------------------------------------------

describe("KPIs, logs de acceso y buckets", () => {
  it("KPIs y bloques del fixture principal (sin filtro)", async () => {
    await seedMainFixture()
    const data = await getPmDashboard(filters())

    // KPIs: 5 activos (recess no), 4 presentes (carlos marcó asistencia),
    // baches del período = 2400 e inter + 180 intra (09:47→09:50) = 2580s/60 =
    // 43 min, puntualidad 1/4 = 25%.
    assert.deepEqual(data.kpis, {
      activos: 5,
      presentesHoy: 4,
      puntualidadPct: 25,
      bachesMinutos: 43,
    })

    // Ausentes: dario no tiene login NI marcación el 12/08 → ausente. Carlos marcó
    // asistencia (aunque no tenga login OAuth) → NO figura. luis.rey no tiene
    // member → no entra al roster. Las cuentas de test hardcodeadas se excluyen.
    // onLeave=false: nadie del fixture tiene licencia oficial (REQ-7).
    assert.deepEqual(data.ausentes, [{ personId: "dario.gomez", personName: "Dario Gomez", celula: "M6", onLeave: false, onSanction: false, picture: null, justification: null }])

    // Ingresos por célula: M6 50% (1 de 2 tarde), M9 100%, Sin célula 100%.
    const byCelula = new Map(data.ingresos.byCelula.map((c) => [c.celula, c.latePct]))
    assert.equal(byCelula.get("M6"), 50)
    assert.equal(byCelula.get("M9"), 100)
    assert.equal(byCelula.get(null), 100)
    assert.deepEqual(data.ingresos.daily, [{ date: "2026-08-12", onTime: 1, late: 3 }])

    // Logs de acceso: solo matched=1 (ghost excluido); re-ingresos visibles
    // (juan total 3); persona matcheada sin member entra al bucket.
    assert.equal(data.accessLogs.length, 4)
    assert.ok(!data.accessLogs.some((g) => g.email === "ghost@grupokelsoft.com"))
    const juan = data.accessLogs.find((g) => g.personId === "juan.perez")
    assert.ok(juan)
    assert.equal(juan.total, 3)
    assert.equal(juan.entries.length, 3)
    assert.equal(juan.entries[0].loggedInAt, "2026-08-12T13:00:00.000Z")
    const luis = data.accessLogs.find((g) => g.personId === "luis.rey")
    assert.ok(luis)
    assert.equal(luis.personName, "Luis Rey")
    assert.equal(luis.matched, true)

    // Iniciativas del día 08-12: task-a (8 done) y task-zero (2 done), con la
    // célula real del creador (M6). Sin deliveries Supabase en el fixture.
    const iniciativas = new Map(data.iniciativas.map((i) => [i.key, i]))
    assert.equal(iniciativas.get("sheets:task-a")?.celula, "M6")
    assert.equal(iniciativas.get("sheets:task-zero")?.celula, "M6")
    assert.deepEqual(iniciativas.get("sheets:task-a")?.doneToday, 8)
    assert.deepEqual(iniciativas.get("sheets:task-zero")?.doneToday, 2)
    assert.ok(!iniciativas.has("sheets:task-b")) // sin planilla → no es iniciativa

    // Top de baches más grandes (ranking general): el período es 08-12 → solo
    // la jornada 08-12 (40 min inter + 3 min intra) = 43 min.
    assert.deepEqual(
      data.topBaches.map((b) => ({ personName: b.personName, taskId: b.taskId, minutes: b.minutes, date: b.date })),
      [{ personName: "Juan Perez", taskId: "task-a", minutes: 43, date: "2026-08-12" }],
    )
  })

  it("filtro por célula M9: todos los bloques reflejan solo M9", async () => {
    await seedMainFixture()
    const data = await getPmDashboard(filters({ celula: "M9" }))

    assert.deepEqual(
      data.redZone.lateLogins.map((r) => r.personId),
      ["pedro.lopez"],
    )
    assert.deepEqual(data.redZone.gaps, []) // task-a es de M6
    assert.deepEqual(data.baches, [])
    assert.equal(data.kpis.activos, 1)
    assert.equal(data.kpis.presentesHoy, 1)
    assert.equal(data.kpis.puntualidadPct, 0)
    assert.equal(data.kpis.bachesMinutos, 0)
    assert.deepEqual(data.accessLogs.map((g) => g.personId), ["pedro.lopez"])
    assert.deepEqual(data.ingresos.byCelula, [{ celula: "M9", latePct: 100 }])
    // Ausentes M9: pedro ingresó → nadie ausente en M9.
    assert.deepEqual(data.ausentes, [])
  })
})

// ---------------------------------------------------------------------------
// Baches de Supabase en el ranking del PM (spec 2026-09)
// ---------------------------------------------------------------------------

async function seedDelivery(
  db: Client,
  schemaId: string,
  eventId: number,
  rpcUsername: string,
  rpcFullName: string | null,
  submittedAt: string,
  artDate: string,
  durationSeconds: number,
): Promise<void> {
  // FK: schema_id → initiatives(schema_id): catalogar la iniciativa primero.
  const now = new Date().toISOString()
  await db.execute({
    sql: "INSERT OR IGNORE INTO initiatives (schema_id, name, team_owner, bu, track, created_at, updated_at) VALUES (?, ?, NULL, NULL, NULL, ?, ?)",
    args: [schemaId, schemaId, now, now],
  })
  await db.execute({
    sql: `INSERT INTO initiative_deliveries
          (schema_id, event_id, task_id, rpc_user_id, rpc_username, rpc_full_name, task_type, submitted_at, art_date, duration_seconds, attempt_number, team_owner, bu, track, activity)
          VALUES (?, ?, ?, NULL, ?, ?, NULL, ?, ?, ?, 1, NULL, NULL, NULL, NULL)`,
    // task_id DISTINTO por entrega: dedupeDeliveries colapsa por (schema, task).
    args: [schemaId, eventId, `task-${schemaId}-${eventId}`, rpcUsername, rpcFullName, submittedAt, artDate, durationSeconds],
  })
}

describe("Baches de Supabase en el ranking", () => {
  it("entregas con hueco ≥ 10 min → insight de la iniciativa + topBaches", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")
    // 07:00→07:02 y 07:20→07:22 ART (10:00/10:20 UTC): hueco de 18 min.
    await seedDelivery(db, "sch-plataforma", 1, "juan.perez", "Juan Perez", "2026-08-12T10:00:00.000Z", "2026-08-12", 120)
    await seedDelivery(db, "sch-plataforma", 2, "juan.perez", "Juan Perez", "2026-08-12T10:20:00.000Z", "2026-08-12", 120)

    const data = await getPmDashboard(filters())

    const insight = data.gapInsights.find((g) => g.taskId === "supabase:sch-plataforma")
    assert.ok(insight, "debe existir el insight de la iniciativa Supabase")
    assert.equal(insight.title, "sch-plataforma") // sin catálogo → fallback al schema
    assert.equal(insight.totalMinutes, 18)
    assert.deepEqual(
      insight.leaders.map((l) => ({ personName: l.personName, minutes: l.minutes, bacheDays: l.bacheDays })),
      [{ personName: "Juan Perez", minutes: 18, bacheDays: 1 }],
    )
    // El ranking general lo fusiona con sheets.
    assert.ok(
      data.topBaches.some((b) => b.taskId === "supabase:sch-plataforma" && b.personName === "Juan Perez" && b.minutes === 18),
    )
  })
})

// ---------------------------------------------------------------------------
// Analítica de accesos — horaria, geo y LIMIT (spec pm-ui-revamp R-analytics)
// ---------------------------------------------------------------------------

describe("Analítica de accesos — accessByHour / accessByGeo", () => {
  it("accessByHour: SIEMPRE 24 buckets (0..23) con el conteo ART de accessRows matched=1", async () => {
    await seedMainFixture()
    const data = await getPmDashboard(filters())

    // Horas ART del fixture: ana 09, juan 10/12/14, luis 10, pedro 13
    // → {9:1, 10:2, 12:1, 13:1, 14:1}; ghost matched=0 excluido.
    const byHour = data.accessByHour
    assert.deepEqual(
      byHour.map((b) => b.hour),
      Array.from({ length: 24 }, (_, h) => h),
    )
    const nonEmpty = byHour.filter((b) => b.count > 0)
    assert.deepEqual(
      nonEmpty.map((b) => ({ hour: b.hour, count: b.count })),
      [
        { hour: 9, count: 1 },
        { hour: 10, count: 2 },
        { hour: 12, count: 1 },
        { hour: 13, count: 1 },
        { hour: 14, count: 1 },
      ],
    )
    // Los re-ingresos de juan SÍ cuentan acá (a diferencia de M1).
    assert.equal(byHour.reduce((s, b) => s + b.count, 0), 6)
  })

  it("accessByHour respeta el filtro por célula (M9 → solo pedro)", async () => {
    await seedMainFixture()
    const data = await getPmDashboard(filters({ celula: "M9" }))

    assert.equal(data.accessByHour.reduce((s, b) => s + b.count, 0), 1)
    assert.equal(data.accessByHour.find((b) => b.hour === 13)?.count, 1) // pedro 16Z = 13 ART
    assert.equal(data.accessByHour.find((b) => b.hour === 9)?.count, 0) // ana es M6
  })

  it("accessByGeo: agrupa por ubicación desc; sin ubicación no figura; ghost excluido", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedPerson(db, "ana.gomez", "Ana Gomez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")

    await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T13:00:00.000Z", location: "Salta, Salta" })
    await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T15:00:00.000Z", location: null }) // sin ubicación
    await seedLogin(db, { personId: "juan.perez", at: "2026-08-12T17:00:00.000Z", location: "Salta, Salta" })
    await seedLogin(db, { personId: "ana.gomez", at: "2026-08-12T12:00:00.000Z", location: "Buenos Aires, Buenos Aires" })
    await seedLogin(db, { personId: null, at: "2026-08-12T14:00:00.000Z", matched: false, email: "ghost@grupokelsoft.com" })

    const data = await getPmDashboard(filters())
    // Salta x2 primero; empate 1-1 → orden alfabético estable. El login sin
    // ubicación suma en horaria pero no en geo; el ghost no figura.
    assert.deepEqual(data.accessByGeo, [
      { location: "Salta, Salta", count: 2 },
      { location: "Buenos Aires, Buenos Aires", count: 1 },
    ])
    // Horaria: 3 de juan + 1 de ana = 4 (la sin ubicación TAMBIÉN cuenta).
    assert.equal(data.accessByHour.reduce((s, b) => s + b.count, 0), 4)
    assert.ok(!data.accessByGeo.some((g) => g.location.includes("ghost")))
  })
})

describe("Analítica de accesos — LIMIT 2000", () => {
  it("205 accesos del período no se truncan: entries completos y analítica íntegra", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")

    // 205 logins entre 10:00 y 13:24 ART — el LIMIT viejo (200) truncaba.
    for (let i = 0; i < 205; i++) {
      const hh = String(13 + Math.floor(i / 60)).padStart(2, "0")
      const mm = String(i % 60).padStart(2, "0")
      await seedLogin(db, {
        personId: "juan.perez",
        at: `2026-08-12T${hh}:${mm}:00.000Z`,
        location: "Salta, Salta",
      })
    }

    const data = await getPmDashboard(filters())
    const juan = data.accessLogs.find((g) => g.personId === "juan.perez")
    assert.ok(juan)
    assert.equal(juan.total, 205)
    assert.equal(juan.entries.length, 205)
    // La analítica se deriva de las MISMAS rows: nada truncado.
    assert.equal(data.accessByHour.reduce((s, b) => s + b.count, 0), 205)
    assert.deepEqual(data.accessByGeo, [{ location: "Salta, Salta", count: 205 }])
  })
})

// ---------------------------------------------------------------------------
// GET /api/pm/licenses-week — navegación por semanas (widget licencias)
// ---------------------------------------------------------------------------

describe("LicensesWeek por semanas — ruta /api/pm/licenses-week", () => {
  async function seedPfLeave(
    id: string,
    personId: string,
    leaveType: string,
    startsOn: string,
    endsOn: string,
  ): Promise<void> {
    await db.execute({
      sql: "INSERT INTO peopleforce_leaves (id, person_id, member_id, leave_type, starts_on, ends_on, half_day, official, employee_email, created_at, updated_at) VALUES (?, ?, 'member-x', ?, ?, ?, NULL, 1, 'emp@grupokelsoft.com', ?, ?)",
      args: [id, personId, leaveType, startsOn, endsOn, new Date().toISOString(), new Date().toISOString()],
    })
  }

  /** Lunes de la semana ART que contiene a `today`. */
  function mondayOf(today: string): string {
    return addDays(today, -toArgWeekday(new Date(`${today}T12:00:00Z`)))
  }

  it("parseLicensesWeekOffset: ausente → 0; entero → tal cual; fuera de rango → recorte ±8", () => {
    assert.equal(parseLicensesWeekOffset(null), 0)
    assert.equal(parseLicensesWeekOffset("0"), 0)
    assert.equal(parseLicensesWeekOffset("2"), 2)
    assert.equal(parseLicensesWeekOffset("-3"), -3)
    assert.equal(parseLicensesWeekOffset("10"), 8)
    assert.equal(parseLicensesWeekOffset("-10"), -8)
  })

  it("parseLicensesWeekOffset: texto, decimal o vacío → null (400)", () => {
    assert.equal(parseLicensesWeekOffset("abc"), null)
    assert.equal(parseLicensesWeekOffset("1.5"), null)
    assert.equal(parseLicensesWeekOffset(""), null)
    assert.equal(parseLicensesWeekOffset("2 semanas"), null)
  })

  it("resolveLicensesWeekStart: 0 = lunes actual; ±N = ±7·N días (today inyectado)", () => {
    // Jueves 2026-09-10 → lunes 07; la anterior cruza a agosto.
    assert.equal(resolveLicensesWeekStart(0, "2026-09-10"), "2026-09-07")
    assert.equal(resolveLicensesWeekStart(1, "2026-09-10"), "2026-09-14")
    assert.equal(resolveLicensesWeekStart(-1, "2026-09-10"), "2026-08-31")
    // Martes 2026-09-29 → lunes 28; la siguiente cruza a octubre.
    assert.equal(resolveLicensesWeekStart(1, "2026-09-29"), "2026-10-05")
  })

  it("GET con offset inválido → 400 con { error } (sin tocar auth ni DB)", async () => {
    for (const raw of ["abc", "1.5", ""]) {
      const res = await GET(new Request(`http://localhost/api/pm/licenses-week?offset=${raw}`))
      assert.equal(res.status, 400)
      const body = (await res.json()) as { error?: unknown }
      assert.equal(typeof body.error, "string")
    }
  })

  it("getLicensesWeek(0) → { offset, days } con la semana actual y sus licencias", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedMember(db, "member-j", "user-m6", "juan.perez", "Juan Perez")
    const monday = mondayOf(todayISO())
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", monday, addDays(monday, 2))

    const payload = await getLicensesWeek(0)

    assert.equal(payload.offset, 0)
    assert.deepEqual(
      payload.days.map((d) => d.date),
      [0, 1, 2, 3, 4].map((i) => addDays(monday, i)),
    )
    // Lu..Mi con licencia, Ju..Vi libres; isToday = hoy ART real.
    assert.equal(payload.days[0].leaves.length, 1)
    assert.equal(payload.days[2].leaves.length, 1)
    assert.deepEqual(payload.days[3].leaves, [])
    assert.deepEqual(
      payload.days.map((d) => d.isToday),
      payload.days.map((d) => d.date === todayISO()),
    )
  })

  it("getLicensesWeek(-1) → semana anterior (lunes −7d) sin arrastrar la actual", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedMember(db, "member-j", "user-m6", "juan.perez", "Juan Perez")
    const monday = mondayOf(todayISO())
    await seedPfLeave("pf-1", "juan.perez", "Vacaciones", monday, addDays(monday, 2))

    const payload = await getLicensesWeek(-1)

    assert.equal(payload.offset, -1)
    assert.deepEqual(
      payload.days.map((d) => d.date),
      [0, 1, 2, 3, 4].map((i) => addDays(monday, i - 7)),
    )
    assert.ok(payload.days.every((d) => d.leaves.length === 0))
  })
})

// ---------------------------------------------------------------------------
// Trabajo por iniciativa — quién trabaja en qué (snapshot `hasta`)
// ---------------------------------------------------------------------------

describe("Trabajo por iniciativa — quién trabaja en qué", () => {
  it("agrupa personas por iniciativa en `hasta`, respeta filtro célula y saltea unmatched", async () => {
    await seedUser(db, "user-m6", "m6", "M6")
    await seedUser(db, "user-m9", "m9", "M9")
    await seedPerson(db, "juan.perez", "Juan Perez")
    await seedPerson(db, "ana.gomez", "Ana Gomez")
    await seedPerson(db, "pedro.lopez", "Pedro Lopez")
    await seedMember(db, "member-juan", "user-m6", "juan.perez", "Juan Perez")
    await seedMember(db, "member-ana", "user-m6", "ana.gomez", "Ana Gomez")
    await seedMember(db, "member-pedro", "user-m9", "pedro.lopez", "Pedro Lopez")

    // Iniciativa Sheets "Tarea A": juan + ana con done el día `hasta` (la fila
    // del 08-11 no cuenta para el snapshot).
    await seedTask(db, "task-a", "Tarea A", { sheetUrl: "https://docs.google.com/spreadsheets/d/aaa" })
    await seedDailyStat(db, "task-a", "member-juan", "2026-08-12", 600, 3)
    await seedDailyStat(db, "task-a", "member-ana", "2026-08-12", 0, 2)
    await seedDailyStat(db, "task-a", "member-juan", "2026-08-11", 900, 5)

    // Iniciativa Supabase "sch-beta": pedro matcheado (canónico) con 2
    // entregas → una sola persona (dedupe); ghost sin match → skip silencioso.
    await seedDelivery(db, "sch-beta", 1, "pedro.lopez", "Pedro Lopez", "2026-08-12T10:00:00.000Z", "2026-08-12", 120)
    await seedDelivery(db, "sch-beta", 2, "pedro.lopez", "Pedro Lopez", "2026-08-12T11:00:00.000Z", "2026-08-12", 120)
    await seedDelivery(db, "sch-beta", 3, "ghost.user", "Ghost User", "2026-08-12T12:00:00.000Z", "2026-08-12", 120)

    const data = await getPmDashboard(filters())

    assert.equal(data.trabajoPorIniciativa.length, 2)
    const byKey = new Map(data.trabajoPorIniciativa.map((t) => [t.key, t]))

    const sheets = byKey.get("sheets:task-a")
    assert.ok(sheets)
    assert.equal(sheets.title, "Tarea A")
    assert.equal(sheets.schemaRef, "task-a")
    assert.deepEqual(
      sheets.personas.map((p) => ({ personName: p.personName, celula: p.celula, picture: p.picture })),
      [
        { personName: "Ana Gomez", celula: "M6", picture: null },
        { personName: "Juan Perez", celula: "M6", picture: null },
      ],
    )

    const supa = byKey.get("supabase:sch-beta")
    assert.ok(supa)
    assert.equal(supa.schemaRef, "sch-beta")
    assert.deepEqual(
      supa.personas.map((p) => ({ personName: p.personName, celula: p.celula })),
      [{ personName: "Pedro Lopez", celula: "M9" }],
    )

    // Títulos acordados con `iniciativas` y orden igual (doneToday desc:
    // task-a 5 > sch-beta 3).
    const iniciativasByKey = new Map(data.iniciativas.map((i) => [i.key, i]))
    assert.equal(iniciativasByKey.get("sheets:task-a")?.title, sheets.title)
    assert.deepEqual(
      data.trabajoPorIniciativa.map((t) => t.key),
      ["sheets:task-a", "supabase:sch-beta"],
    )

    // Filtro célula M6: pedro (M9) sale y la iniciativa supabase queda vacía → oculta.
    const m6 = await getPmDashboard(filters({ celula: "M6" }))
    assert.deepEqual(m6.trabajoPorIniciativa.map((t) => t.key), ["sheets:task-a"])
    assert.deepEqual(
      m6.trabajoPorIniciativa[0].personas.map((p) => p.personName),
      ["Ana Gomez", "Juan Perez"],
    )
  })
})