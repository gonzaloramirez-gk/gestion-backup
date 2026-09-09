/**
 * Guardias — cola VPS-only de sync de Slack (migration 062) + todas las
 * células en config (listAllWeekendCelulas).
 *
 * Covers: unión users.celula + weekend_channels + manuales (ordenada, sin
 * duplicados), request scan idempotente, status pendiente, claim/complete,
 * post con payload, last scan desde polls, y regresión estática de que
 * lib/actions/guardias.ts no llama a Slack (cero fetch desde Vercel).
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import type { Client } from "@libsql/client"

import {
  addManualCandidate,
  claimNextWeekendSyncRequest,
  completeWeekendSyncRequest,
  getLastWeekendScanAt,
  getWeekendSyncStatus,
  listAllWeekendCelulas,
  requestWeekendPost,
  requestWeekendScan,
  upsertWeekendChannel,
} from "@/lib/db/repos/weekend"
import { scanWeekendPolls } from "@/lib/services/slack-weekend-poll"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const FRI_9AM_ART = new Date("2026-09-11T12:00:00.000Z")
const POLL_TEXT =
  "¿Quién puede? Sábado 12 y Domingo 13. Reaccionen: :large_green_circle: ambos :large_orange_circle: domingo :large_yellow_circle: sábado :red_circle: ninguno"

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedPerson(id: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
    args: [id, id, id, new Date().toISOString()],
  })
}

function stubSlackMinimal(): void {
  globalThis.fetch = (async (url: unknown) => {
    const u = new URL(String(url))
    const method = u.pathname.split("/").pop() ?? ""
    if (method === "conversations.history") {
      return new Response(
        JSON.stringify({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (method === "reactions.get") {
      return new Response(
        JSON.stringify({
          ok: true,
          message: {
            ts: "200.5",
            reactions: [{ name: "large_green_circle", users: ["U1"], count: 1 }],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )
    }
    if (method === "users.info") {
      return new Response(JSON.stringify({ ok: true, user: { profile: {} } }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      })
    }
    return new Response(JSON.stringify({ ok: false }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch
}

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
})

describe("listAllWeekendCelulas — todas las células reales", () => {
  it("une users.celula + canales + manuales, sin duplicados y ordenada", async () => {
    await seedUser("u1", "a@x.com", "Celula 5")
    await seedUser("u2", "b@x.com", "Celula 2")
    await seedUser("u3", "c@x.com", null)
    await upsertWeekendChannel("Celula 1", "C1")
    await seedPerson("juan.perez")
    await addManualCandidate("Celula 3", "juan.perez", "both", null)

    const celulas = await listAllWeekendCelulas()

    assert.deepEqual(celulas, ["Celula 1", "Celula 2", "Celula 3", "Celula 5"])
  })

  it("sin nada devuelve lista vacía (no lanza)", async () => {
    assert.deepEqual(await listAllWeekendCelulas(), [])
  })
})

describe("cola weekend_sync_requests — Vercel encola, worker consume", () => {
  it("request scan idempotente + status pendiente", async () => {
    const first = await requestWeekendScan("user-1")
    assert.equal(first.kind, "scan")
    assert.equal(first.status, "pending")

    const second = await requestWeekendScan("user-1")
    assert.equal(second.id, first.id)

    const status = await getWeekendSyncStatus()
    assert.equal(status.pending, true)
    assert.equal(status.pendingCount, 1)
    assert.ok(status.pendingCreatedAt)
  })

  it("claim → complete marca done y limpia el pendiente", async () => {
    await requestWeekendScan("user-1")
    const claimed = await claimNextWeekendSyncRequest()
    assert.ok(claimed)
    assert.equal(claimed?.status, "running")

    // Ya reclamado: no hay otro pendiente.
    assert.equal(await claimNextWeekendSyncRequest(), undefined)

    await completeWeekendSyncRequest(claimed!.id, true, "1/1 canales")
    const status = await getWeekendSyncStatus()
    assert.equal(status.pending, false)
    assert.equal(status.pendingCount, 0)
  })

  it("request post guarda el payload para el worker", async () => {
    const post = await requestWeekendPost(
      { channelId: "C9", text: "hola", saturdayDate: "2026-09-12", sundayDate: "2026-09-13" },
      "user-1",
    )
    assert.equal(post.kind, "post")
    const parsed = JSON.parse(post.payload) as { channelId: string }
    assert.equal(parsed.channelId, "C9")

    const claimed = await claimNextWeekendSyncRequest()
    assert.equal(claimed?.kind, "post")
    await completeWeekendSyncRequest(claimed!.id, true, "publicado 1.0")
  })

  it("flujo completo: pedido → worker escanea con force → last scan visible", async () => {
    await upsertWeekendChannel("Celula 5", "C5")
    stubSlackMinimal()

    assert.equal(await getLastWeekendScanAt(), null)
    await requestWeekendScan("user-1")
    const claimed = await claimNextWeekendSyncRequest()
    assert.ok(claimed)

    const summary = await scanWeekendPolls({ force: true, now: FRI_9AM_ART })
    assert.equal(summary.pollsFound, 1)
    await completeWeekendSyncRequest(claimed!.id, true, `${summary.ok}/${summary.channels}`)

    const last = await getLastWeekendScanAt()
    assert.ok(last)
    const status = await getWeekendSyncStatus()
    assert.equal(status.pending, false)
    assert.equal(status.lastScannedAt, last)
  })
})

describe("regresión: cero llamadas Slack desde actions de Vercel", () => {
  it("lib/actions/guardias.ts no importa ni llama al API de Slack", () => {
    const source = readFileSync(join(process.cwd(), "lib", "actions", "guardias.ts"), "utf8")
    for (const banned of [
      "scanWeekendPolls",
      "postWeekendPollToSlack",
      "conversations.history",
      "reactions.get",
      "users.info",
      "chat.postMessage",
      "slack.com/api",
    ]) {
      assert.ok(!source.includes(banned), `actions no debe contener ${banned}`)
    }
    assert.ok(source.includes("requestWeekendScan"), "el re-escaneo debe encolar")
  })
})
