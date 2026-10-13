import { beforeEach, afterEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"
import { testDb, resetDb } from "./helpers/db"
import { insertLog } from "@/lib/db/repos/login-logs"
import { evaluateEmployeeArrival, deliverEmployeeWarning as deliver } from "@/lib/services/employee-late-warnings"
import { listEmployeeWarnings } from "@/lib/db/repos/employee-late-warnings"
import { sendEmployeeWarningDm } from "@/lib/services/slack-notifications"

const originalFetch = globalThis.fetch
const originalToken = process.env.SLACK_BOT_TOKEN
const deliverEmployeeWarning = (id:string, send=sendEmployeeWarningDm) => deliver(id,send,{refresh:async()=>true,exclusion:async()=>null})
beforeEach(async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-20T15:00:00Z") })
  await resetDb()
  const db = await testDb()
  await db.execute("INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES ('p','p','Persona','2026-01-01','p@example.com')")
  await db.execute("UPDATE employee_warning_meta SET value='2026-01-01T00:00:00.000Z'")
  process.env.SLACK_BOT_TOKEN = "test-only"
})
afterEach(() => {
  mock.timers.reset()
  globalThis.fetch = originalFetch
  if (originalToken === undefined) delete process.env.SLACK_BOT_TOKEN
  else process.env.SLACK_BOT_TOKEN = originalToken
})
async function third() {
  let id: string | null = null
  for (const date of ["2026-10-13", "2026-10-14", "2026-10-15"]) {
    const log = await insertLog({ personId: "p", email: "p@example.com", loggedInAt: `${date}T12:30:00.000Z`, ip: null, userAgent: null, matched: true, captureArrival: true })
    id = await evaluateEmployeeArrival(log.id, { exclusion: async () => null })
  }
  assert.ok(id)
  return id
}
const response = (value: object) => new Response(JSON.stringify(value), { headers: { "Content-Type": "application/json" } })
const logs = () => listEmployeeWarnings({ desde: "2026-10-01", hasta: "2026-10-31", celula: null })

describe("employee Slack warning outcomes", () => {
  it("confirms real Slack-shaped responses and sends only once under concurrency", async () => {
    const id = await third()
    let posts = 0
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("lookupByEmail")) return response({ ok: true, user: { id: "U1" } })
      posts++
      const body = JSON.parse(String(init?.body))
      assert.equal(body.channel, "U1")
      assert.match(body.text, /09:15/)
      assert.match(body.text, /previa evaluación/)
      return response({ ok: true, channel: "D1", ts: "1.2" })
    }
    await Promise.all([deliverEmployeeWarning(id), deliverEmployeeWarning(id)])
    assert.equal(posts, 1)
    const [row] = await logs()
    assert.equal(row.status, "sent")
    assert.equal(row.channel, "D1")
    assert.equal(row.slack_ts, "1.2")
  })
  it("logs Slack ok:false as failed, not sent", async () => {
    const id = await third()
    globalThis.fetch = async (url) => String(url).includes("lookupByEmail") ? response({ ok: true, user: { id: "U1" } }) : response({ ok: false, error: "not_in_channel" })
    await deliverEmployeeWarning(id)
    assert.equal((await logs())[0].status, "failed")
    assert.equal((await logs())[0].error, "not_in_channel")
  })
  it("marks post transport failure uncertain and never blindly retries", async () => {
    const id = await third()
    let posts = 0
    globalThis.fetch = async (url) => {
      if (String(url).includes("lookupByEmail")) return response({ ok: true, user: { id: "U1" } })
      posts++
      throw new Error("connection lost after acceptance")
    }
    await deliverEmployeeWarning(id)
    await deliverEmployeeWarning(id)
    assert.equal(posts, 1)
    assert.equal((await logs())[0].status, "uncertain")
  })
  it("does not mistake missing confirmation fields for sent", async () => {
    globalThis.fetch = async (url) => String(url).includes("lookupByEmail") ? response({ ok: true, user: { id: "U1" } }) : response({ ok: true })
    assert.equal((await sendEmployeeWarningDm("p@example.com", "message")).status, "uncertain")
  })
  it("reports missing configuration/recipient and lookup errors without posting", async () => {
    let calls = 0
    globalThis.fetch = async () => { calls++; return response({ ok: false, error: "users_not_found" }) }
    delete process.env.SLACK_BOT_TOKEN
    assert.equal((await sendEmployeeWarningDm("p@example.com", "message")).error, "missing-token")
    process.env.SLACK_BOT_TOKEN = "test-only"
    assert.equal((await sendEmployeeWarningDm(null, "message")).error, "missing-email")
    assert.equal((await sendEmployeeWarningDm("p@example.com", "message")).status, "failed")
    assert.equal(calls, 1)
  })
  it("shows a crashed sending attempt as uncertain without a retry", async () => {
    const id = await third()
    const db = await testDb()
    await db.execute({ sql: "UPDATE employee_late_warning_logs SET status='sending', attempted_at=? WHERE id=?", args: [new Date(Date.now() - 10 * 60000).toISOString(), id] })
    globalThis.fetch = async () => { throw new Error("must not be called") }
    await deliverEmployeeWarning(id)
    assert.equal((await logs())[0].status, "uncertain")
  })
  it("persists a failed audit record when configuration is missing on the third event", async () => {
    const id = await third()
    delete process.env.SLACK_BOT_TOKEN
    globalThis.fetch = async () => { throw new Error("must not be called") }
    await deliverEmployeeWarning(id)
    const [row] = await logs()
    assert.equal(row.status, "failed")
    assert.equal(row.error, "missing-token")
  })
})
