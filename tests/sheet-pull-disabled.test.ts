/**
 * Pull CSV desactivable por tarea (push-only M6, sin migración).
 *
 * - syncAllTaskSheets saltea la tarea listada (ok:true + skipped:true, log
 *   "pull deshabilitado (push)"), las demás sincronizan normal.
 * - La ruta fallback GET /api/cron/sync hereda el mismo skip (fuente única:
 *   isSheetPullDisabled en lib/services/task-sheets).
 * - El sync manual (syncTaskSheet directo) SIGUE trayendo la planilla aunque
 *   la tarea esté listada (acción explícita = backfill).
 *
 * Solo DBs temporales (tests/helpers/db) — cero writes a prod.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { isSheetPullDisabled, syncAllTaskSheets, syncTaskSheet } from "@/lib/services/task-sheets"
import { GET } from "@/app/api/cron/sync/route"
import { isWorkTime } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"
import { todayISO } from "@/lib/domain/date"

let db: Client

const IDS_KEY = "SHEET_PULL_DISABLED_IDS"
const TITLES_KEY = "SHEET_PULL_DISABLED_TITLES"

let savedIds: string | undefined
let savedTitles: string | undefined
let originalFetch: typeof fetch
let originalLog: typeof console.log

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  savedIds = process.env[IDS_KEY]
  savedTitles = process.env[TITLES_KEY]
  delete process.env[IDS_KEY]
  delete process.env[TITLES_KEY]
  originalFetch = globalThis.fetch
  originalLog = console.log
})

function restoreEnv(): void {
  if (savedIds === undefined) delete process.env[IDS_KEY]
  else process.env[IDS_KEY] = savedIds
  if (savedTitles === undefined) delete process.env[TITLES_KEY]
  else process.env[TITLES_KEY] = savedTitles
  globalThis.fetch = originalFetch
  console.log = originalLog
}

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

function csvFixture(user = "Juan Perez"): string {
  const date = todayISO()
  return ["USER,TASK_STATUS,FECHA,FINAL_RESULT", `${user},done,${date},Hard_match`].join("\n")
}

describe("isSheetPullDisabled — fuente única", () => {
  it("false sin env; true por id o por título exacto (coma-separado, con espacios)", () => {
    try {
      assert.equal(isSheetPullDisabled({ id: "abc", title: "M6" }), false)

      process.env[IDS_KEY] = ` xxx , abc `
      assert.equal(isSheetPullDisabled({ id: "abc", title: "Otra" }), true)
      assert.equal(isSheetPullDisabled({ id: "otra", title: "Otra" }), false)

      delete process.env[IDS_KEY]
      process.env[TITLES_KEY] = "Otra, M6"
      assert.equal(isSheetPullDisabled({ id: "cualquiera", title: "M6" }), true)
      assert.equal(isSheetPullDisabled({ id: "cualquiera", title: "m6" }), false)
    } finally {
      restoreEnv()
    }
  })
})

describe("syncAllTaskSheets — pull desactivable solo para la listada", () => {
  it("tarea listada → skipped (no failed) + log; las otras 2 sincronizan", async () => {
    const logs: string[] = []
    console.log = ((...args: unknown[]) => {
      logs.push(args.map(String).join(" "))
    }) as typeof console.log
    try {
      await seedUser("user-a", "sup-a")
      await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
      const m6 = await insertTask("user-a", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-id/edit?gid=0" })
      const t2 = await insertTask("user-a", { title: "Otra 1", sheetUrl: "https://docs.google.com/spreadsheets/d/otra-1/edit?gid=0" })
      const t3 = await insertTask("user-a", { title: "Otra 2", sheetUrl: "https://docs.google.com/spreadsheets/d/otra-2/edit?gid=0" })
      process.env[IDS_KEY] = m6.id

      let fetchCalls = 0
      const csv = csvFixture()
      globalThis.fetch = (async () => {
        fetchCalls += 1
        return new Response(csv, { status: 200 })
      }) as typeof fetch

      const results = await syncAllTaskSheets()
      const byId = new Map(results.map((r) => [r.taskId, r]))

      assert.equal(byId.get(m6.id)?.ok, true)
      assert.equal(byId.get(m6.id)?.skipped, true)
      assert.equal(byId.get(t2.id)?.ok, true)
      assert.equal(byId.get(t2.id)?.skipped, undefined)
      assert.equal(byId.get(t3.id)?.ok, true)
      assert.equal(byId.get(t3.id)?.skipped, undefined)
      // Solo las 2 no listadas bajaron CSV; la listada ni hizo fetch.
      assert.equal(fetchCalls, 2)
      assert.ok(logs.some((line) => line.includes("pull deshabilitado (push)") && line.includes(m6.id)))
      assert.equal(results.filter((r) => !r.ok).length, 0)
    } finally {
      restoreEnv()
    }
  })

  it("fallback por título exacto también saltea", async () => {
    try {
      await seedUser("user-a", "sup-a")
      await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
      const m6 = await insertTask("user-a", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-id/edit?gid=0" })
      process.env[TITLES_KEY] = "M6"
      globalThis.fetch = (async () => new Response(csvFixture(), { status: 200 })) as typeof fetch

      const results = await syncAllTaskSheets()
      assert.equal(results.find((r) => r.taskId === m6.id)?.skipped, true)
    } finally {
      restoreEnv()
    }
  })
})

describe("cron fallback GET /api/cron/sync — mismo skip", () => {
  it("hereda el skip de syncAllTaskSheets (o gate horario cuando está fuera de ventana)", async () => {
    try {
      await seedUser("user-a", "sup-a")
      await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
      const m6 = await insertTask("user-a", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-id/edit?gid=0" })
      process.env[IDS_KEY] = m6.id
      globalThis.fetch = (async () => new Response(csvFixture(), { status: 200 })) as typeof fetch

      const response = await GET(new Request("http://localhost/api/cron/sync"))
      const json = (await response.json()) as Record<string, unknown>
      assert.equal(json.ok, true)
      if (!isWorkTime(new Date())) {
        assert.equal(json.skipped, true)
        return
      }
      const results = json.results as Array<{ taskId: string; ok: boolean; skipped?: boolean }>
      assert.equal(json.failed, 0)
      assert.equal(json.skipped, 1)
      assert.equal(results.find((r) => r.taskId === m6.id)?.skipped, true)
    } finally {
      restoreEnv()
    }
  })
})

describe("sync manual — la listada SIGUE trayendo planilla (backfill explícito)", () => {
  it("syncTaskSheet directo ignora SHEET_PULL_DISABLED_IDS", async () => {
    try {
      await seedUser("user-a", "sup-a")
      await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
      const m6 = await insertTask("user-a", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-id/edit?gid=0" })
      process.env[IDS_KEY] = m6.id
      globalThis.fetch = (async () => new Response(csvFixture(), { status: 200 })) as typeof fetch

      const summary = await syncTaskSheet(m6.id)
      assert.equal(summary.countedRows, 1)
      assert.equal(summary.skipped, undefined)
    } finally {
      restoreEnv()
    }
  })
})
