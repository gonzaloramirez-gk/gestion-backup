/**
 * Async ingest queue (migration 079) + worker intake server.
 *
 * Covers: enqueue/claim FIFO, per-planilla lock (same planilla never twice
 * in parallel), complete/fail with retry budget, stale-running reclaim,
 * HTTP edge (401/400/202 + status polling + secret-less health), and the
 * full path enqueue → drain → done via the real ingestSheetPush pipeline.
 *
 * Temp DBs only (tests/helpers/db) — zero writes to prod.
 */
import { after, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"
import type { Server } from "node:http"

import {
  claimNextIngestJob,
  completeIngestJob,
  enqueueIngestJob,
  failIngestJob,
  getIngestJob,
  reclaimStaleIngestJobs,
} from "@/lib/db/repos/ingest-jobs"
import {
  drainIngestQueue,
  resolveIngestPort,
  startIngestServer,
} from "@/lib/services/ingest-intake"
import type { SheetsIngestBody } from "@/lib/services/sheets-ingest"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const SECRET = "test-ingest-secret"

function body(planilla: string, mail = "Juan Perez"): SheetsIngestBody {
  const date = todayISO()
  return {
    planilla,
    filas: [{ mail, inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
  }
}

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.SHEETS_INGEST_SECRET = SECRET
})

describe("ingest_jobs repo — queue semantics", () => {
  it("enqueue → pending, claim → running, second claim empty", async () => {
    const job = await enqueueIngestJob("plan-a", body("plan-a"))
    assert.equal(job.status, "pending")
    assert.equal(job.attempts, 0)

    const claimed = await claimNextIngestJob()
    assert.ok(claimed)
    assert.equal(claimed?.id, job.id)
    assert.equal(claimed?.status, "running")
    assert.equal(claimed?.attempts, 1)

    assert.equal(await claimNextIngestJob(), undefined)

    await completeIngestJob(job.id, true, "1 insertadas, 1 fechas")
    assert.equal((await getIngestJob(job.id))?.status, "done")
  })

  it("FIFO global across planillas", async () => {
    const first = await enqueueIngestJob("plan-a", body("plan-a"))
    const second = await enqueueIngestJob("plan-b", body("plan-b"))
    assert.equal((await claimNextIngestJob())?.id, first.id)
    await completeIngestJob(first.id, true, "ok")
    assert.equal((await claimNextIngestJob())?.id, second.id)
    await completeIngestJob(second.id, true, "ok")
  })

  it("per-planilla lock: same planilla never claimed twice in parallel", async () => {
    const first = await enqueueIngestJob("plan-a", body("plan-a"))
    await enqueueIngestJob("plan-a", body("plan-a"))
    const other = await enqueueIngestJob("plan-b", body("plan-b"))

    assert.equal((await claimNextIngestJob())?.id, first.id)
    // Second job of plan-a is blocked while the first runs; plan-b flows.
    assert.equal((await claimNextIngestJob())?.id, other.id)
    await completeIngestJob(other.id, true, "ok")
    assert.equal(await claimNextIngestJob(), undefined)

    await completeIngestJob(first.id, true, "ok")
    const unblocked = await claimNextIngestJob()
    assert.ok(unblocked)
    assert.equal(unblocked?.planilla, "plan-a")
    await completeIngestJob(unblocked!.id, true, "ok")
  })

  it("fail requeues until the attempts budget, then errors", async () => {
    const job = await enqueueIngestJob("plan-a", body("plan-a"))
    const claimed = await claimNextIngestJob()
    assert.equal(claimed?.id, job.id)

    await failIngestJob(job.id, "boom")
    const requeued = await getIngestJob(job.id)
    assert.equal(requeued?.status, "pending")

    // Exhaust the budget: claim+fail until terminal.
    for (let i = 0; i < 10; i++) {
      const next = await claimNextIngestJob()
      if (!next) break
      if ((await getIngestJob(next.id))?.status === "error") break
      await failIngestJob(next.id, "boom")
      if ((await getIngestJob(next.id))?.status === "error") break
    }
    const terminal = await getIngestJob(job.id)
    assert.equal(terminal?.status, "error")
    assert.ok(terminal?.result?.includes("reintentos agotados"))
    assert.equal(await claimNextIngestJob(), undefined)
  })

  it("stale running jobs are reclaimed to pending", async () => {
    const job = await enqueueIngestJob("plan-a", body("plan-a"))
    await claimNextIngestJob()
    await db.execute({
      sql: "UPDATE ingest_jobs SET started_at = ? WHERE id = ?",
      args: [new Date(Date.now() - 60 * 60 * 1000).toISOString(), job.id],
    })
    assert.equal(await reclaimStaleIngestJobs(), 1)
    assert.equal((await getIngestJob(job.id))?.status, "pending")
    // Fresh running jobs are untouched.
    const fresh = await claimNextIngestJob()
    assert.ok(fresh)
    assert.equal(await reclaimStaleIngestJobs(), 0)
    await completeIngestJob(fresh!.id, true, "ok")
  })

  it("unknown id → undefined", async () => {
    assert.equal(await getIngestJob("missing"), undefined)
  })
})

describe("resolveIngestPort — INGEST_PORT wins over PORT, default 3001", () => {
  it("defaults and precedence", async () => {
    const savedIngest = process.env.INGEST_PORT
    const savedPort = process.env.PORT
    try {
      delete process.env.INGEST_PORT
      delete process.env.PORT
      assert.equal(resolveIngestPort(), 3001)
      process.env.PORT = "4000"
      assert.equal(resolveIngestPort(), 4000)
      process.env.INGEST_PORT = "3005"
      assert.equal(resolveIngestPort(), 3005)
      process.env.INGEST_PORT = "bogus"
      assert.equal(resolveIngestPort(), 3001)
    } finally {
      if (savedIngest === undefined) delete process.env.INGEST_PORT
      else process.env.INGEST_PORT = savedIngest
      if (savedPort === undefined) delete process.env.PORT
      else process.env.PORT = savedPort
    }
  })
})

describe("intake server — HTTP edge + drain", () => {
  let server: Server
  let base: string

  async function start(): Promise<void> {
    const started = await startIngestServer(0)
    server = started.server
    base = `http://127.0.0.1:${started.port}`
  }

  after(async () => {
    await new Promise<void>((resolve) => {
      if (!server) return resolve()
      server.close(() => resolve())
    })
  })

  async function post(path: string, payload: unknown, secret: string | null = SECRET): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = { "content-type": "application/json" }
    if (secret !== null) headers["x-ingest-secret"] = secret
    const response = await fetch(`${base}${path}`, {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    })
    return { status: response.status, json: (await response.json()) as Record<string, unknown> }
  }

  async function get(path: string, secret: string | null = SECRET): Promise<{ status: number; json: Record<string, unknown> }> {
    const headers: Record<string, string> = {}
    if (secret !== null) headers["x-ingest-secret"] = secret
    const response = await fetch(`${base}${path}`, { headers })
    return { status: response.status, json: (await response.json()) as Record<string, unknown> }
  }

  it("health needs no secret", async () => {
    await start()
    const { status, json } = await get("/health", null)
    assert.equal(status, 200)
    assert.equal(json.ok, true)
  })

  it("enqueue requires the secret, validates shape, answers 202", async () => {
    const noAuth = await post("/ingest/sheets", { planilla: "x", filas: [] }, null)
    assert.equal(noAuth.status, 401)

    const wrong = await post("/ingest/sheets", { planilla: "x", filas: [] }, "wrong")
    assert.equal(wrong.status, 403)

    const badShape = await post("/ingest/sheets", { planilla: "", filas: [] })
    assert.equal(badShape.status, 400)
    assert.ok(!JSON.stringify(badShape.json).includes(SECRET))

    const queued = await post("/ingest/sheets", { planilla: "plan-a", filas: [] })
    assert.equal(queued.status, 202)
    assert.equal(queued.json.ok, true)
    assert.ok(typeof queued.json.id === "string")

    const polling = await get(`/ingest/status?id=${queued.json.id as string}`)
    assert.equal(polling.status, 200)
    assert.equal(polling.json.status, "pending")
    // Polling never echoes the payload.
    assert.ok(!("payload" in polling.json))

    const missing = await get("/ingest/status?id=missing")
    assert.equal(missing.status, 404)
    const statusNoAuth = await get(`/ingest/status?id=${queued.json.id as string}`, null)
    assert.equal(statusNoAuth.status, 401)
  })

  it("unknown paths are 404", async () => {
    const response = await fetch(`${base}/nope`)
    assert.equal(response.status, 404)
  })

  it("full path: enqueue → drain → done with real pipeline", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "Async" })

    const queued = await post("/ingest/sheets", body(task.id))
    assert.equal(queued.status, 202)
    const id = queued.json.id as string

    const summary = await drainIngestQueue()
    assert.equal(summary.processed, 1)
    assert.equal(summary.done, 1)

    const polling = await get(`/ingest/status?id=${id}`)
    assert.equal(polling.json.status, "done")
    assert.ok(String(polling.json.result).includes("insertadas"))
  })

  it("drain marks unknown planilla as terminal error without retry storm", async () => {
    const queued = await post("/ingest/sheets", body("planilla-inexistente"))
    assert.equal(queued.status, 202)
    const id = queued.json.id as string

    const summary = await drainIngestQueue()
    assert.equal(summary.processed, 1)
    assert.equal(summary.done, 0)

    const job = await getIngestJob(id)
    assert.equal(job?.status, "error")
    assert.equal(job?.attempts, 1)
  })
})
