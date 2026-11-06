/**
 * Slack notifications for task assignments (lib/services/slack-notifications.ts)
 *
 * Covers: weekday 10:00–17:00 Argentina window, one DM per person with per-person NEW counts,
 * exact Spanish copy (1 vs N pluralization), name resolution (given+family
 * -> display fallback), skip chains (no email, Slack user not found, Slack
 * API failure), full fail-open (network errors never throw), missing token,
 * and the assignTasks wiring (hook fires once per action, skipped triples
 * never notify). Global fetch is stubbed — no real network.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { assignTasks } from "@/lib/services/daily-tasks"
import { buildAssignmentMessage, buildFollowupMessage, notifyAssignedTasks, isNotifyWindow, argHour, argWeekday } from "@/lib/services/slack-notifications"
import { resetDb, testDb } from "./helpers/db"

let db: Client

/** 10:00 ART Wed 2026-08-12 = 13:00 UTC (UTC-3, no DST). */
const TEN_AM_ART = new Date("2026-08-12T13:00:00.000Z")
const NINE_AM_ART = new Date("2026-08-12T12:00:00.000Z")
/** Saturday 2026-08-15 12:00 ART and Wednesday 18:00 ART. */
const SAT_NOON_ART = new Date("2026-08-15T15:00:00.000Z")
const WED_SIX_PM_ART = new Date("2026-08-12T21:00:00.000Z")
/** Friday 2026-08-14 16:30 ART (inside window). */
const FRI_AFTERNOON_ART = new Date("2026-08-14T19:30:00.000Z")

type RecordedCall = { url: string; init: RequestInit }
let calls: RecordedCall[] = []

/**
 * Stubs global fetch with a JSON responder. `handler` decides the response
 * per request (or throws, to simulate network errors). Every request is
 * recorded in `calls`.
 */
function stubFetch(handler: (url: string, init: RequestInit) => unknown): void {
  calls = []
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    const u = String(url)
    const i = (init ?? {}) as RequestInit
    calls.push({ url: u, init: i })
    const payload = await handler(u, i)
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch
}

/** Happy-path Slack: every lookup finds the user, every post succeeds. */
function happySlack(): void {
  stubFetch((url) => {
    if (url.endsWith("/users.lookupByEmail")) return { ok: true, user: { id: "U123" } }
    if (url.endsWith("/chat.postMessage")) return { ok: true }
    return { ok: false, error: "unknown endpoint" }
  })
}

function postBodies(): unknown[] {
  return calls
    .filter((c) => c.url.endsWith("/chat.postMessage"))
    .map((c) => JSON.parse(String(c.init.body)))
}

function lookups(): RecordedCall[] {
  return calls.filter((c) => c.url.endsWith("/users.lookupByEmail"))
}

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
})

async function seedPerson(
  id: string,
  displayName: string,
  email: string | null,
  givenName: string | null = null,
  familyName: string | null = null,
): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email, given_name, family_name) VALUES (?, ?, ?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email, givenName, familyName],
  })
}

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'supervisor', ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function seedBankTask(id: string, title: string, link: string, createdBy: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO task_bank (id, title, link, scope, created_by, created_at, updated_at) VALUES (?, ?, ?, 'shared', ?, ?, ?)",
    args: [id, title, link, createdBy, new Date().toISOString(), new Date().toISOString()],
  })
}

describe("notify window: weekdays 10:00–17:00 Argentina", () => {
  it("argHour / argWeekday / isNotifyWindow resolve Buenos Aires via Intl", () => {
    assert.equal(argHour(TEN_AM_ART), 10)
    assert.equal(argHour(NINE_AM_ART), 9)
    assert.equal(argWeekday(TEN_AM_ART), 3)
    assert.equal(argWeekday(SAT_NOON_ART), 6)
    assert.equal(isNotifyWindow(TEN_AM_ART), true)
    assert.equal(isNotifyWindow(FRI_AFTERNOON_ART), true)
    assert.equal(isNotifyWindow(NINE_AM_ART), false)
    assert.equal(isNotifyWindow(WED_SIX_PM_ART), false)
    assert.equal(isNotifyWindow(SAT_NOON_ART), false)
  })

  it("before 10:00 Argentina → no notification (no fetch)", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: NINE_AM_ART })

    assert.equal(calls.length, 0)
  })

  it("weekend + evening (even on weekdays) → silent", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: SAT_NOON_ART })
    await notifyAssignedTasks({ "juan.perez": 1 }, { now: WED_SIX_PM_ART })

    assert.equal(calls.length, 0)
  })

  it("at/after 10:00 Argentina → notifies", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 2)
  })
})

describe("message delivery", () => {
  it("sends exactly one DM per person with their NEW count", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com", "Juan", "Pérez")
    await seedPerson("maria.gomez", "Maria Gomez", "maria.gomez@grupokelsoft.com", "María", "Gómez")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1, "maria.gomez": 3 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 4) // 2 lookups + 2 posts
    assert.equal(lookups().length, 2)
    const bodies = postBodies()
    assert.equal(bodies.length, 2)
    assert.equal((bodies[0] as { channel: string }).channel, "U123")
    assert.equal((bodies[1] as { channel: string }).channel, "U123")
  })

  it("uses the exact product copy — 1 tarea nueva vs N tareas nuevas", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com", "Juan", "Pérez")
    await seedPerson("maria.gomez", "Maria Gomez", "maria.gomez@grupokelsoft.com", "María", "Gómez")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1, "maria.gomez": 3 }, { now: TEN_AM_ART })

    assert.equal(
      buildAssignmentMessage("Juan Pérez", 1),
      "¡Hola Juan Pérez! 🙌 Tenés 1 tarea nueva asignada en Gestión. La podes ver desde aca: <https://gestion-gk.vercel.app/mis-tareas>",
    )
    assert.equal(
      buildAssignmentMessage("María Gómez", 3),
      "¡Hola María Gómez! 🙌 Tenés 3 tareas nuevas asignadas en Gestión. La podes ver desde aca: <https://gestion-gk.vercel.app/mis-tareas>",
    )
    const texts = postBodies().map((b) => (b as { text: string }).text)
    assert.ok(texts.some((t) => t.includes("¡Hola Juan Pérez! 🙌 Tenés 1 tarea nueva asignada en Gestión.")))
    assert.ok(texts.some((t) => t.includes("¡Hola María Gómez! 🙌 Tenés 3 tareas nuevas asignadas en Gestión.")))
  })

  it("uses APP_URL for the mis-tareas link", () => {
    const previous = process.env.APP_URL
    process.env.APP_URL = "https://example.test/"
    try {
      assert.ok(buildAssignmentMessage("Ana", 1).includes("<https://example.test/mis-tareas>"))
      assert.ok(buildFollowupMessage(1, 0).includes("<https://example.test/mis-tareas>"))
    } finally {
      if (previous === undefined) delete process.env.APP_URL
      else process.env.APP_URL = previous
    }
  })

  it("prefers given_name + family_name, falls back to display_name", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com", "Juan", "Pérez")
    await seedPerson("sin.nombre", "Solo Display", "sin.nombre@grupokelsoft.com")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1, "sin.nombre": 1 }, { now: TEN_AM_ART })

    const texts = postBodies().map((b) => (b as { text: string }).text)
    assert.ok(texts.some((t) => t.includes("¡Hola Juan Pérez!")))
    assert.ok(texts.some((t) => t.includes("¡Hola Solo Display!")))
  })

  it("lookupByEmail uses form-urlencoded body + Bearer token; postMessage uses JSON + mrkdwn", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    const lookup = lookups()[0]
    assert.equal(lookup.init.method, "POST")
    assert.equal((lookup.init.headers as Record<string, string>)["Content-Type"], "application/x-www-form-urlencoded")
    assert.equal((lookup.init.headers as Record<string, string>).Authorization, "Bearer xoxb-test-token")
    assert.equal(String(lookup.init.body), "email=juan.perez%40grupokelsoft.com")

    const post = calls.find((c) => c.url.endsWith("/chat.postMessage"))!
    assert.equal((post.init.headers as Record<string, string>)["Content-Type"], "application/json")
    const body = JSON.parse(String(post.init.body)) as { channel: string; text: string; mrkdwn: boolean }
    assert.equal(body.channel, "U123")
    assert.equal(body.mrkdwn, true)
    assert.ok(body.text.includes("gestion-gk.vercel.app/mis-tareas"))
  })
})

describe("skip chains (fail-open)", () => {
  it("person without google_email → skipped silently, no lookup", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    await seedPerson("maria.gomez", "Maria Gomez", null)
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 1, "maria.gomez": 2 }, { now: TEN_AM_ART })

    // Only juan's lookup+post; maria never reached the network.
    assert.equal(calls.length, 2)
    assert.equal(postBodies().length, 1)
  })

  it("lookupByEmail ok:false → person skipped, no postMessage, no throw", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubFetch(() => ({ ok: false, error: "users_not_found" }))

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 1)
    assert.equal(postBodies().length, 0)
  })

  it("chat.postMessage ok:false → logged, no throw", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubFetch((url) => {
      if (url.endsWith("/users.lookupByEmail")) return { ok: true, user: { id: "U123" } }
      return { ok: false, error: "channel_not_found" }
    })

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 2)
  })

  it("network error during Slack calls → never throws", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubFetch((url) => {
      if (url.endsWith("/chat.postMessage")) throw new Error("ECONNRESET")
      return { ok: true, user: { id: "U123" } }
    })

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 2) // lookup succeeded, post attempted and failed
  })

  it("network error on lookup → never throws, no post", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubFetch(() => {
      throw new Error("fetch failed")
    })

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 1)
    assert.equal(postBodies().length, 0)
  })

  it("unknown person id → skipped, no fetch", async () => {
    happySlack()

    await notifyAssignedTasks({ "ghost.person": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 0)
  })

  it("person with 0 new assignments → no message", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    happySlack()

    await notifyAssignedTasks({ "juan.perez": 0 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 0)
  })

  it("missing SLACK_BOT_TOKEN → silent skip, no fetch", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    happySlack()
    delete process.env.SLACK_BOT_TOKEN

    await notifyAssignedTasks({ "juan.perez": 1 }, { now: TEN_AM_ART })

    assert.equal(calls.length, 0)
  })
})

describe("greeting once per day, then rotating follow-ups", () => {
  it("first notify greets, second+ use variants without greeting", async () => {
    await seedPerson("greet.user", "Greet User", "greet.user@grupokelsoft.com", "Greet", "User")
    happySlack()

    await notifyAssignedTasks({ "greet.user": 1 }, { now: TEN_AM_ART })
    await notifyAssignedTasks({ "greet.user": 2 }, { now: TEN_AM_ART })
    await notifyAssignedTasks({ "greet.user": 1 }, { now: TEN_AM_ART })

    const texts = postBodies().map((b) => (b as { text: string }).text)
    assert.equal(texts.length, 3)
    assert.ok(texts[0].startsWith("¡Hola Greet User! 🙌"))
    assert.ok(!texts[1].includes("¡Hola"))
    assert.ok(!texts[2].includes("¡Hola"))
    assert.ok(texts[1].includes("Se te ha asignado 2 tareas nuevas"))
    assert.ok(texts[2].includes("Se te ha asignado 1 tarea nueva más"))
  })

  it("buildFollowupMessage rotates and pluralizes", async () => {
    const { buildFollowupMessage } = await import("@/lib/services/slack-notifications")
    assert.ok(buildFollowupMessage(1, 0).startsWith("Se te ha asignado una nueva tarea"))
    assert.ok(buildFollowupMessage(3, 1).includes("3 tareas nuevas"))
    assert.equal(buildFollowupMessage(2, 1), buildFollowupMessage(2, 5))
    assert.ok(buildFollowupMessage(1, 99).includes("mis-tareas"))
  })

  it("next day greets again (state is per ART date)", async () => {
    await seedPerson("greet.next", "Greet Next", "greet.next@grupokelsoft.com", "Greet", "Next")
    happySlack()

    await notifyAssignedTasks({ "greet.next": 1 }, { now: TEN_AM_ART })
    await db.execute({
      sql: "UPDATE slack_assign_greeted SET date = '2000-01-01' WHERE person_id = 'greet.next'",
      args: [],
    })
    await notifyAssignedTasks({ "greet.next": 1 }, { now: TEN_AM_ART })

    const texts = postBodies().map((b) => (b as { text: string }).text)
    assert.equal(texts.length, 2)
    assert.ok(texts[0].startsWith("¡Hola Greet Next! 🙌"))
    assert.ok(texts[1].startsWith("¡Hola Greet Next! 🙌"))
  })
})

describe("assignTasks wiring (service hook)", () => {
  it("fires the notification once per action with the accumulated counts", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com", "Juan", "Pérez")
    await seedPerson("maria.gomez", "Maria Gomez", "maria.gomez@grupokelsoft.com")
    await seedBankTask("task-1", "Llamar 10 clientes", "https://x", "user-a")
    await seedBankTask("task-2", "Seguimiento", "https://y", "user-a")
    happySlack()

    // 2 tasks x 2 people = 4 inserts → 2 DMs (2 + 2).
    await assignTasks(
      "user-a",
      { taskIds: ["task-1", "task-2"], personIds: ["juan.perez", "maria.gomez"], assignDate: "2026-08-12" },
      { now: TEN_AM_ART },
    )

    assert.equal(calls.length, 4)
    const texts = postBodies().map((b) => (b as { text: string }).text)
    assert.equal(texts.length, 2)
    assert.ok(texts.some((t) => t.includes("¡Hola Juan Pérez! 🙌 Tenés 2 tareas nuevas asignadas")))
    assert.ok(texts.some((t) => t.includes("¡Hola Maria Gomez! 🙌 Tenés 2 tareas nuevas asignadas")))
  })

  it("re-assigning an existing triple → no new rows, no notification", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    await seedBankTask("task-1", "Llamar 10 clientes", "https://x", "user-a")
    happySlack()

    const first = await assignTasks(
      "user-a",
      { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-08-12" },
      { now: TEN_AM_ART },
    )
    assert.deepEqual(first, { assigned: 1, skipped: 0 })
    assert.equal(calls.length, 2)

    const second = await assignTasks(
      "user-a",
      { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-08-12" },
      { now: TEN_AM_ART },
    )
    assert.deepEqual(second, { assigned: 0, skipped: 1 })
    // ON CONFLICT DO NOTHING skipped the triple → zero new Slack calls.
    assert.equal(calls.length, 2)
  })

  it("assignTasks before 10 AM → silent even with new assignments", async () => {
    await seedUser("user-a", "alice")
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    await seedBankTask("task-1", "Llamar 10 clientes", "https://x", "user-a")
    happySlack()

    const result = await assignTasks(
      "user-a",
      { taskIds: ["task-1"], personIds: ["juan.perez"], assignDate: "2026-08-12" },
      { now: NINE_AM_ART },
    )

    assert.deepEqual(result, { assigned: 1, skipped: 0 })
    assert.equal(calls.length, 0)
  })
})