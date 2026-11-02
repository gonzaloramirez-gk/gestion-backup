/**
 * Regresion (verificador independiente) - S6: /health expone el estado de
 * notificaciones sin filtrar valores de secretos.
 */
import { beforeEach, it } from "node:test"
import assert from "node:assert/strict"
import type { Server } from "node:http"
import { request as httpRequest } from "node:http"

import { resetDb, testDb } from "./helpers/db"
import { startIngestServer } from "@/lib/services/ingest-intake"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

it("GET /health: notifications.{enabled,slack,supabase,inWorkWindow} sin valores de secretos", async () => {
  process.env.SUPABASE_URL = "https://supabase.example.invalid"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "SECRET-ROLE-KEY-DO-NOT-LEAK"
  process.env.SLACK_BOT_TOKEN = "xoxb-SECRET-TOKEN-DO-NOT-LEAK"
  delete process.env.NOTIFICATIONS_ENABLED
  let server: Server | undefined
  try {
    const started = await startIngestServer(0)
    server = started.server
    const { status, body } = await new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest(
        { host: "127.0.0.1", port: started.port, path: "/health", method: "GET" },
        (res) => {
          let acc = ""
          res.setEncoding("utf8")
          res.on("data", (chunk) => {
            acc += chunk
          })
          res.on("end", () => resolve({ status: res.statusCode ?? 0, body: acc }))
        },
      )
      req.on("error", reject)
      req.end()
    })
    assert.equal(status, 200)
    const json = JSON.parse(body) as { notifications?: Record<string, unknown> }
    assert.ok(json.notifications, "campo notifications")
    assert.deepEqual(Object.keys(json.notifications!).sort(), ["enabled", "inWorkWindow", "slack", "supabase"])
    assert.equal(json.notifications!.enabled, true)
    assert.equal(json.notifications!.slack, true)
    assert.equal(json.notifications!.supabase, true)
    assert.equal(typeof json.notifications!.inWorkWindow, "boolean")
    assert.ok(!body.includes("SECRET-ROLE-KEY-DO-NOT-LEAK"), "no filtra la service role key")
    assert.ok(!body.includes("xoxb-SECRET-TOKEN-DO-NOT-LEAK"), "no filtra el bot token")
  } finally {
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()))
    delete process.env.SUPABASE_URL
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    delete process.env.SLACK_BOT_TOKEN
  }
})
