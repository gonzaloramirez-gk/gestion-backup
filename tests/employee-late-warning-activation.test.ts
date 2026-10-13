import { beforeEach, afterEach, it, mock } from "node:test"
import assert from "node:assert/strict"
import { resetDb, testDb } from "./helpers/db"
import { insertLog } from "@/lib/db/repos/login-logs"
import { evaluateEmployeeArrival, deliverEmployeeWarning as deliver } from "@/lib/services/employee-late-warnings"
import { finalizeEmployeeArrival, claimEmployeeWarning } from "@/lib/db/repos/employee-late-warnings"

const eligible = { exclusion: async () => null }
const deliverEmployeeWarning = (id:string,send:Parameters<typeof deliver>[1]) => deliver(id,send,{refresh:async()=>true,exclusion:async()=>null})
beforeEach(async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-20T15:00:00Z") })
  await resetDb()
  const db = await testDb()
  await db.execute("UPDATE employee_warning_meta SET value='2026-01-01T00:00:00.000Z'")
  await db.execute("INSERT INTO people (id,canonical_name,display_name,created_at) VALUES ('p','p','Persona','2026-01-01')")
})
afterEach(() => mock.timers.reset())
async function login(personId: string, date: string, time = "12:30:00.000") {
  const log = await insertLog({ personId, email: `${personId}@example.com`, loggedInAt: `${date}T${time}Z`, ip: null, userAgent: null, matched: true, captureArrival: true })
  return { log, warning: await evaluateEmployeeArrival(log.id, eligible) }
}
it("disables 07 Oct, enables 08 Oct ART, and initial week cannot reach three", async () => {
  for (const date of ["2026-10-05", "2026-10-06", "2026-10-07", "2026-10-08", "2026-10-09"]) assert.equal((await login("p", date)).warning, null)
  const db = await testDb()
  assert.equal((await db.execute("SELECT COUNT(*) n FROM employee_login_days WHERE state='counted'")).rows[0].n, 2)
  assert.equal((await db.execute("SELECT COUNT(*) n FROM employee_late_warning_logs")).rows[0].n, 0)
})
it("rejects existing pre-cutoff pending/counted rows and forged warning dispatch", async () => {
  const db = await testDb()
  for (const [date, state] of [["2026-10-06", "counted"], ["2026-10-07", "pending"]]) {
    await db.execute({ sql: "INSERT INTO employee_login_days VALUES ('p',?,'2026-10-05',?,? ,?,NULL)", args: [date, `${date}T12:30:00.000Z`, date, state] })
  }
  assert.equal(await finalizeEmployeeArrival("2026-10-07", null), null)
  await login("p", "2026-10-08")
  await login("p", "2026-10-09")
  assert.equal((await db.execute("SELECT COUNT(*) n FROM employee_late_warning_logs")).rows[0].n, 0)
  await db.execute("INSERT INTO employee_late_warning_logs (id,person_id,week_start,local_date,first_at,person_name,weekly_count,message,status) VALUES ('old','p','2026-10-05','2026-10-07','2026-10-07T12:30:00.000Z','Persona',3,'old','pending')")
  let sends = 0
  await deliverEmployeeWarning("old", async () => { sends++; return { status: "sent", channel: "D", ts: "1" } })
  assert.equal(sends, 0)
  assert.equal(await claimEmployeeWarning("old"), undefined)
})
it("respects later persisted deployment activation and civil midnight ART", async () => {
  const db = await testDb()
  await db.execute("UPDATE employee_warning_meta SET value='2026-10-13T15:00:00.000Z'")
  assert.equal((await login("p", "2026-10-13")).warning, null)
  assert.equal((await db.execute("SELECT COUNT(*) n FROM employee_login_days")).rows[0].n, 0)
  await db.execute("UPDATE employee_warning_meta SET value='2026-01-01T00:00:00.000Z'")
  await login("p", "2026-10-08", "02:59:59.999")
  assert.equal((await db.execute("SELECT COUNT(*) n FROM employee_login_days")).rows[0].n, 0)
})
it("keeps early firsts and exact 13:00 inclusive, excludes 13:00:01", async () => {
  await login("p", "2026-10-13", "12:29:59.999")
  await login("p", "2026-10-13")
  await login("p", "2026-10-14", "16:00:00.000")
  await login("p", "2026-10-15", "16:00:01.000")
  assert.equal((await (await testDb()).execute("SELECT COUNT(*) n FROM employee_login_days WHERE state='counted'")).rows[0].n, 1)
})
it("never authorizes a send before the wall-clock rollout date", async () => {
  let warning:string|null=null
  for(const date of ["2026-10-13","2026-10-14","2026-10-15"]) warning=(await login("p",date)).warning
  assert.ok(warning)
  mock.timers.setTime(new Date("2026-10-08T02:59:59.999Z").getTime())
  assert.equal(await claimEmployeeWarning(warning),undefined)
})
it("isolates 95 simultaneous people and duplicate callbacks, one third-event claim per person", async () => {
  const db = await testDb()
  const people = Array.from({ length: 95 }, (_, n) => `person-${n}`)
  for (const id of people) await db.execute({ sql: "INSERT INTO people (id,canonical_name,display_name,created_at,google_email) VALUES (?,?,?,'2026-01-01',?)", args: [id,id,id,`${id}@example.com`] })
  for (const date of ["2026-10-13", "2026-10-14", "2026-10-15"]) {
    await Promise.all(people.flatMap(id => [login(id,date),login(id,date)]))
  }
  const counts = await db.execute("SELECT person_id,COUNT(*) n FROM employee_login_days WHERE state='counted' GROUP BY person_id")
  assert.equal(counts.rows.length, 95)
  for (const row of counts.rows) assert.equal(row.n, 3)
  const warnings = await db.execute("SELECT * FROM employee_late_warning_logs")
  assert.equal(warnings.rows.length, 95)
  let sends = 0
  await Promise.all(warnings.rows.flatMap(row => [deliverEmployeeWarning(String(row.id),async(email) => { assert.equal(email, `${row.person_id}@example.com`); sends++; return { status: "sent", channel: "D", ts: "1" } }),deliverEmployeeWarning(String(row.id),async()=> { sends++; return { status: "failed" } })]))
  assert.equal(sends, 95)
})
