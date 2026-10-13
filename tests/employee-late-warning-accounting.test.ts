import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"
import { resetDb, testDb } from "./helpers/db"
import { insertLog } from "@/lib/db/repos/login-logs"
import { arrivalPolicy } from "@/lib/domain/employee-late-warning"
import { evaluateEmployeeArrival, employeeArrivalExclusion } from "@/lib/services/employee-late-warnings"
import { listEmployeeWarnings } from "@/lib/db/repos/employee-late-warnings"
import { setHolidayMeta, upsertHolidays, addHolidayRemoval } from "@/lib/db/repos/holidays"
import { setPeopleForceMeta, upsertPeopleForceLeaves } from "@/lib/db/repos/peopleforce"
import { todayISO } from "@/lib/domain/date"
import { handleOAuthCallback, startOAuthFlow } from "@/lib/services/google-auth"

let db: Client
const eligible = { exclusion: async () => null }
beforeEach(async () => {
  await resetDb()
  db = await testDb()
  await db.execute("INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES ('p', 'p', 'Persona', '2026-01-01', 'p@example.com')")
  await db.execute("UPDATE employee_warning_meta SET value='2026-01-01T00:00:00.000Z' WHERE key='activated_at'")
})
async function login(date: string, time = "12:30:00.000", capture = true) {
  return insertLog({ personId: "p", email: "p@example.com", loggedInAt: `${date}T${time}Z`, ip: null, userAgent: null, matched: true, captureArrival: capture })
}
async function count() {
  const result = await db.execute("SELECT COUNT(*) AS n FROM employee_login_days WHERE state='counted'")
  return Number(result.rows[0].n)
}

describe("first daily employee login accounting", () => {
  it("uses exact inclusive seconds and Argentina Monday week keys", () => {
    for (const [utc, expected] of [["12:29:59.999", false], ["12:30:00.000", true], ["16:00:00.000", true], ["16:00:00.001", false]] as const) {
      const p = arrivalPolicy(`2026-10-13T${utc}Z`)
      assert.equal(p.inWindow, expected)
      assert.equal(p.weekStart, "2026-10-12")
    }
    assert.equal(arrivalPolicy("2026-10-13T01:00:00.000Z").date, "2026-10-12")
    assert.equal(arrivalPolicy("2026-10-18T12:30:00.000Z").workday, false)
  })
  it("preserves an early first login and ignores later reentry", async () => {
    const first = await login("2026-10-13", "11:00:00.000")
    const second = await login("2026-10-13")
    await evaluateEmployeeArrival(second.id, eligible)
    await evaluateEmployeeArrival(first.id, eligible)
    assert.equal(await count(), 0)
    const rows = await db.execute("SELECT first_at FROM employee_login_days")
    assert.equal(rows.rows.length, 1)
    assert.equal(rows.rows[0].first_at, first.loggedInAt)
  })
  it("only claims the third event, suppresses duplicates, and resets Monday", async () => {
    const claims: string[] = []
    for (const date of ["2026-10-12", "2026-10-13", "2026-10-14", "2026-10-15", "2026-10-16", "2026-10-19"]) {
      const log = await login(date)
      const results = await Promise.all([evaluateEmployeeArrival(log.id, eligible), evaluateEmployeeArrival(log.id, eligible)])
      claims.push(...results.filter((id): id is string => Boolean(id)))
    }
    assert.equal(claims.length, 1)
    assert.equal(await count(), 6)
    const logs = await listEmployeeWarnings({ desde: "2026-10-01", hasta: "2026-10-31", celula: null })
    assert.equal(logs.length, 1)
    assert.equal(logs[0].local_date, "2026-10-14")
    assert.equal(logs[0].weekly_count, 3)
  })
  it("excludes weekends and recorded licenses/holidays", async () => {
    for (const date of ["2026-10-10", "2026-10-11", "2026-10-12", "2026-10-13"]) {
      const log = await login(date)
      await evaluateEmployeeArrival(log.id, { exclusion: async () => date === "2026-10-12" ? "holiday" : "peopleforce-license" })
    }
    assert.equal(await count(), 0)
  })
  it("does not replay historical first logins or retry exclusion-read failures", async () => {
    await login("2026-10-12", "11:00:00.000", false)
    const later = await login("2026-10-12")
    const failed = await login("2026-10-13")
    await evaluateEmployeeArrival(later.id, eligible)
    await evaluateEmployeeArrival(failed.id, { exclusion: async () => { throw new Error("offline") } })
    await evaluateEmployeeArrival(failed.id, eligible)
    assert.equal(await count(), 0)
    const rows = await db.execute("SELECT reason FROM employee_login_days ORDER BY local_date")
    assert.equal(rows.rows[0].reason, "earlier-login")
    assert.equal(rows.rows[1].reason, "exclusion-unavailable")
  })
  it("does not count events older than feature activation", async () => {
    await db.execute("UPDATE employee_warning_meta SET value='2026-10-14T00:00:00.000Z'")
    const log = await login("2026-10-13")
    await evaluateEmployeeArrival(log.id, eligible)
    assert.equal(await count(), 0)
  })
  it("reads actual effective holidays and official partial-day PeopleForce licenses offline", async () => {
    await db.execute("UPDATE users SET celula='Celula 5' WHERE id='user-gonza'")
    await db.execute("INSERT INTO members (id, user_id, name, role, status, joined_at, next_checkin_at, person_id) VALUES ('m','user-gonza','Persona','','active','2026-01-01','2026-01-01','p')")
    await setHolidayMeta("last_fetch", todayISO())
    await setPeopleForceMeta("last_sync", todayISO())
    await upsertHolidays([{ date: "2026-10-12", name: "Feriado", type: "manual", source: "manual" }])
    assert.equal(await employeeArrivalExclusion("p", "2026-10-12"), "holiday")
    await addHolidayRemoval("2026-10-12")
    assert.equal(await employeeArrivalExclusion("p", "2026-10-12"), null)
    await upsertPeopleForceLeaves([{ id: "leave", personId: "p", memberId: "m", leaveType: "Turno médico", startsOn: "2026-10-13", endsOn: "2026-10-15", halfDay: "afternoon", employeeEmail: "p@example.com", employeeName: "Persona", comment: "", approvals: [], attachments: [], createdAt: "2026-10-01", updatedAt: "2026-10-01" }])
    assert.equal(await employeeArrivalExclusion("p", "2026-10-13"), "peopleforce-license")
    assert.equal(await employeeArrivalExclusion("p", "2026-10-15"), "peopleforce-license")
    assert.equal(await employeeArrivalExclusion("p", "2026-10-16"), null)
    await db.execute("UPDATE peopleforce_leaves SET official=0")
    assert.equal(await employeeArrivalExclusion("p", "2026-10-14"), null)
  })
  it("deduplicates simultaneous live authentications for a global multi-member identity", async () => {
    await db.execute("INSERT INTO members (id, user_id, name, role, status, joined_at, next_checkin_at, person_id) VALUES ('m','user-gonza','Persona','','active','2026-01-01','2026-01-01','p')")
    await db.execute("INSERT INTO members (id, user_id, name, role, status, joined_at, next_checkin_at, person_id) VALUES ('m2','user-admin','Persona','','active','2026-01-01','2026-01-01','p')")
    const arrivals = await Promise.all([login("2026-10-13"), login("2026-10-13")])
    await Promise.all(arrivals.map((row) => evaluateEmployeeArrival(row.id, eligible)))
    assert.equal(await count(), 1)
    assert.equal((await db.execute("SELECT * FROM employee_login_days")).rows.length, 1)
  })
  it("captures a real successful OAuth authentication before returning the session timestamp", async () => {
    await db.execute("UPDATE people SET google_email='p@grupokelsoft.com'")
    const flow = startOAuthFlow()
    const result = await handleOAuthCallback({ code: "fake", verifier: flow.verifier, stateCookie: flow.stateSigned, stateParam: flow.state, ip: null, userAgent: null, now: new Date("2026-10-13T12:30:00.000Z") }, {
      exchange: async () => ({ idToken: "fake-token", refreshToken: null }),
      verifyToken: async () => ({ sub: "p-sub", email: "p@grupokelsoft.com", emailVerified: true, name: "Persona", givenName: "Persona", familyName: null, picture: null, hd: "grupokelsoft.com", locale: "es-AR" }),
    })
    const rows = await db.execute("SELECT * FROM employee_login_days")
    assert.equal(rows.rows.length, 1)
    assert.equal(rows.rows[0].login_log_id, result.logId)
    assert.equal(rows.rows[0].first_at, result.loginAt)
    await evaluateEmployeeArrival(result.logId, eligible)
    assert.equal(await count(), 1)
  })
  it("preserves successful login logging when the optional arrival capture fails", async () => {
    await db.execute("DROP TABLE employee_login_days")
    const result = await login("2026-10-13")
    assert.equal(result.personId, "p")
    const rows = await db.execute("SELECT id FROM login_logs")
    assert.equal(rows.rows[0].id, result.id)
  })
  it("fails closed when the PeopleForce mirror freshness is unknown", async () => {
    const previousKey = process.env.PEOPLEFORCE_API_KEY
    delete process.env.PEOPLEFORCE_API_KEY
    try {
      await setHolidayMeta("last_fetch", todayISO())
      const log = await login("2026-10-13")
      await evaluateEmployeeArrival(log.id)
      assert.equal(await count(), 0)
      const rows = await db.execute("SELECT state, reason FROM employee_login_days")
      assert.equal(rows.rows[0].state, "error")
      assert.equal(rows.rows[0].reason, "exclusion-unavailable")
    } finally {
      if (previousKey === undefined) delete process.env.PEOPLEFORCE_API_KEY
      else process.env.PEOPLEFORCE_API_KEY = previousKey
    }
  })
})
