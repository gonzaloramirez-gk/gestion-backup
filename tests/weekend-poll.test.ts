/**
 * Guardias de finde — scan de encuestas de disponibilidad de Slack
 * (lib/services/slack-weekend-poll.ts) + weekend/slack-links repos.
 *
 * Covers: poll detection (≥3 of the 4 legend emojis, most recent message
 * wins), emoji → day choice mapping, conflict flag with priority
 * (both > saturday > sunday > none), best-effort ES date parsing (month
 * names, numeric, day-only + weekday sanity), identity chain (users.info
 * email → people.google_email, manual slack_person_links, unlinked NULL),
 * idempotent re-scan (skip + force replace), watermark, canal general único
 * (el scan lee SOLO weekendGeneralChannelId(), con override por env), scan
 * window (mar/mié 9 y 16 + jue 9 y 10 ART; fuera de ventana no hay sync
 * automático, el manual con force siempre corre), last-write-wins per user
 * (replace total, nunca append), fail-open del canal único (never throws),
 * backfill/clear del vínculo manual sobre reacciones guardadas, y las
 * weekend assignment queries (getWorkedLastWeekend). Global fetch is
 * stubbed — no real network.
 */
import { afterEach, beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import {
  buildWeekendPollText,
  isWeekendPollMessage,
  isWeekendScanWindow,
  parseWeekendDates as parseWeekendDatesRaw,
  parseWeekendLegend,
  pollWindowDates,
  scanWeekendPolls,
  WEEKEND_GENERAL_CHANNEL_ID,
  WEEKEND_POLL_DEFAULT_HOURS,
  weekendGeneralChannelId,
} from "@/lib/services/slack-weekend-poll"

/**
 * Contrato histórico de `parseWeekendDates` (sin la lista `days`, que se
 * verifica aparte): las aserciones viejas siguen midiendo las 4 fechas legacy.
 */
function parseWeekendDates(text: string, referenceDate: string) {
  const { days: _days, ...rest } = parseWeekendDatesRaw(text, referenceDate)
  return rest
}
import {
  backfillWeekendReactionPerson,
  clearWeekendReactionPerson,
  deleteWeekendAssignment,
  deleteWeekendPollsExcept,
  getWeekendAssignmentsInRange,
  getWeekendPoll,
  getWorkedLastWeekend,
  getWorkedLastWeekendByDay,
  getWeekendQuota,
  hasWeekendScanSince,
  listWeekendPollChannelCounts,
  listWeekendPolls,
  listWeekendPollsWithReactions,
  replaceWeekendPollReactions,
  upsertWeekendAssignment,
  upsertWeekendPoll,
  upsertWeekendQuota,
} from "@/lib/db/repos/weekend"
import { migrate } from "@/lib/db/migrate"
import {
  deleteSlackPersonLink,
  getSlackPersonLink,
  listSlackPersonLinks,
  upsertSlackPersonLink,
} from "@/lib/db/repos/slack-person-links"
import { resetDb, testDb } from "./helpers/db"

let db: Client

/** Canal de prueba: el scan lee SOLO el canal general (override por env). */
const TEST_CHANNEL = "CGEN"

/**
 * Ventana nueva: mar/mié 9 y 16 ART, jue 9 y 10 ART (decisión jueves). El
 * jueves 2026-09-10 es el día de decisión; el viernes 2026-09-11 queda fuera.
 */
const MON_930_ART = new Date("2026-09-07T12:30:00.000Z")
const TUE_9AM_ART = new Date("2026-09-08T12:00:00.000Z")
const TUE_4PM_ART = new Date("2026-09-08T19:00:00.000Z")
const WED_9AM_ART = new Date("2026-09-09T12:00:00.000Z")
const WED_430PM_ART = new Date("2026-09-09T19:30:00.000Z")
const WED_930_ART = new Date("2026-09-09T12:30:00.000Z")
const WED_MIDNIGHT_ART = new Date("2026-09-09T03:00:00.000Z")
const THU_9AM_ART = new Date("2026-09-10T12:00:00.000Z")
const THU_930_ART = new Date("2026-09-10T12:30:00.000Z")
const THU_10AM_ART = new Date("2026-09-10T13:00:00.000Z")
const THU_11AM_ART = new Date("2026-09-10T14:00:00.000Z")
const FRI_9AM_ART = new Date("2026-09-11T12:00:00.000Z")
const SAT_NOON_ART = new Date("2026-09-12T15:00:00.000Z")
const SUN_NOON_ART = new Date("2026-09-13T15:00:00.000Z")

/** Lookback de 14 días: (2026-09-10 − 14 = 2026-08-27) 00:00 ART = 03:00 UTC. */
const EXPECTED_OLDEST = String(Math.floor(Date.UTC(2026, 7, 27, 3, 0, 0) / 1000))

const LEGEND =
  ":large_green_circle: Sábado y Domingo :large_orange_circle: Domingo solamente :large_yellow_circle: Sábado solamente :large_red_circle: Ningún día"

/** Poll realista: fechas pegadas a las palabras + legend completo. */
const POLL_TEXT = `¿Quién puede trabajar el finde? Sábado 12 y Domingo 13. Reaccionen: ${LEGEND}`

type RecordedCall = { url: string; init: RequestInit }
let calls: RecordedCall[] = []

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

type SlackStub = {
  /** channelId, oldest epoch → conversations.history payload */
  history?: (channel: string, oldest: string) => unknown
  /** channelId, ts → reactions.get payload */
  reactions?: (channel: string, ts: string) => unknown
  /** slack user id → users.info payload */
  users?: (userId: string) => unknown
  /** method names whose fetch should THROW (network failure) */
  fail?: string[]
}

function stubSlack(stub: SlackStub): void {
  stubFetch((url) => {
    const u = new URL(url)
    const method = u.pathname.split("/").pop() ?? ""
    if (stub.fail?.includes(method)) throw new Error(`network ${method}`)
    if (method === "conversations.history") {
      return (
        stub.history?.(u.searchParams.get("channel") ?? "", u.searchParams.get("oldest") ?? "") ?? {
          ok: false,
          error: "no_history_stub",
        }
      )
    }
    if (method === "reactions.get") {
      return (
        stub.reactions?.(u.searchParams.get("channel") ?? "", u.searchParams.get("timestamp") ?? "") ?? {
          ok: false,
          error: "no_reactions_stub",
        }
      )
    }
    if (method === "users.info") {
      return (
        stub.users?.(u.searchParams.get("user") ?? "") ?? { ok: false, error: "users_not_found" }
      )
    }
    return { ok: false, error: "unknown_endpoint" }
  })
}

function callsOf(method: string): RecordedCall[] {
  return calls.filter((c) => c.url.includes(`/${method}`))
}

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

/** Reacciones estándar: U1 (green+yellow), U2 (orange), U3 (green). */
const STANDARD_REACTIONS = {
  ok: true,
  message: {
    ts: "200.5",
    reactions: [
      { name: "large_green_circle", users: ["U1", "U3"], count: 2 },
      { name: "large_yellow_circle", users: ["U1"], count: 1 },
      { name: "large_orange_circle", users: ["U2"], count: 1 },
    ],
  },
}

/** users.info estándar: U1 con email de Juan, U2 sin email, U3 falla. */
const STANDARD_USERS = (userId: string): unknown => {
  if (userId === "U1") {
    return { ok: true, user: { id: "U1", profile: { email: "JUAN.PEREZ@grupokelsoft.com" } } }
  }
  if (userId === "U2") return { ok: true, user: { id: "U2", profile: {} } }
  return { ok: false, error: "users_not_found" }
}

/** Reacciones categorizadas planas (pollId ignorado) para asserts. */
async function flatReactions(): Promise<Array<{ slackUserId: string; personId: string | null; dayChoice: string; conflict: number }>> {
  const entries = await listWeekendPollsWithReactions(50)
  return entries.flatMap((entry) =>
    entry.reactions.map((r) => ({
      slackUserId: r.slackUserId,
      personId: r.personId,
      dayChoice: r.dayChoice,
      conflict: r.conflict,
    })),
  )
}

const previousChannelEnv = process.env.SLACK_WEEKEND_CHANNEL_ID

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
  process.env.SLACK_WEEKEND_CHANNEL_ID = TEST_CHANNEL
})

afterEach(() => {
  if (previousChannelEnv === undefined) delete process.env.SLACK_WEEKEND_CHANNEL_ID
  else process.env.SLACK_WEEKEND_CHANNEL_ID = previousChannelEnv
})

describe("canal general único", () => {
  it("weekendGeneralChannelId: override por env y default de producción", () => {
    assert.equal(weekendGeneralChannelId(), TEST_CHANNEL)
    delete process.env.SLACK_WEEKEND_CHANNEL_ID
    assert.equal(weekendGeneralChannelId(), WEEKEND_GENERAL_CHANNEL_ID)
  })

  it("lee el canal general aunque no haya configuración de canales", async () => {
    let seenChannel = ""
    stubSlack({
      history: (channel) => {
        seenChannel = channel
        return { ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }
      },
      reactions: () => ({ ok: true, message: { ts: "200.5", reactions: [] } }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(seenChannel, TEST_CHANNEL)
    assert.equal(summary.channels, 1)
    assert.equal(summary.pollsFound, 1)
  })
})

describe("poll detection", () => {
  it("finds the most recent legend message, stores raw text + parsed dates + reactions", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    await seedPerson("maria.gomez", "Maria Gomez", null)
    await upsertSlackPersonLink("U2", "maria.gomez", null)
    let seenOldest = ""
    let seenChannel = ""
    stubSlack({
      history: (channel, oldest) => {
        seenChannel = channel
        seenOldest = oldest
        return {
          ok: true,
          messages: [
            { ts: "100.1", text: "charla random :large_green_circle:" }, // 1 emoji → no
            { ts: "200.5", text: POLL_TEXT },
          ],
        }
      },
      reactions: () => STANDARD_REACTIONS,
      users: STANDARD_USERS,
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(seenChannel, TEST_CHANNEL)
    assert.equal(seenOldest, EXPECTED_OLDEST)
    assert.deepEqual(summary, { channels: 1, ok: 1, failed: 0, pollsFound: 1, reactionsStored: 3 })
    const [entry] = await listWeekendPollsWithReactions()
    assert.equal(entry.poll.channelId, TEST_CHANNEL)
    assert.equal(entry.poll.messageTs, "200.5")
    assert.equal(entry.poll.saturdayDate, "2026-09-12")
    assert.equal(entry.poll.sundayDate, "2026-09-13")
    assert.ok(entry.poll.rawText.includes("large_green_circle"))
    const byUser = Object.fromEntries(entry.reactions.map((r) => [r.slackUserId, r]))
    assert.equal(byUser.U1.dayChoice, "both")
    assert.equal(byUser.U1.conflict, 1)
    assert.equal(byUser.U1.personId, "juan.perez")
    assert.equal(byUser.U2.dayChoice, "sunday")
    assert.equal(byUser.U2.conflict, 0)
    assert.equal(byUser.U2.personId, "maria.gomez")
    assert.equal(byUser.U3.dayChoice, "both")
    assert.equal(byUser.U3.personId, null)
  })

  it("needs at least 3 of the 4 legend emojis", async () => {
    stubSlack({
      history: () => ({
        ok: true,
        messages: [{ ts: "200.5", text: "hoy hay dos círculos: :large_green_circle: y :large_orange_circle:" }],
      }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.deepEqual(summary, { channels: 1, ok: 1, failed: 0, pollsFound: 0, reactionsStored: 0 })
    assert.equal((await listWeekendPolls()).length, 0)
    assert.equal(callsOf("reactions.get").length, 0)
  })

  it("exactly 3 emojis → detected; legend without dates → null dates", async () => {
    stubSlack({
      history: () => ({
        ok: true,
        messages: [
          {
            ts: "200.5",
            text: "Definí el finde: :large_green_circle: ambos, :large_orange_circle: domingo, :large_yellow_circle: sábado.",
          },
        ],
      }),
      reactions: () => ({ ok: true, message: { ts: "200.5", reactions: [] } }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(summary.pollsFound, 1)
    const [entry] = await listWeekendPollsWithReactions()
    assert.equal(entry.poll.saturdayDate, null)
    assert.equal(entry.poll.sundayDate, null)
    assert.equal(entry.reactions.length, 0)
  })

  it("two matching messages → keeps the most recent by ts", async () => {
    stubSlack({
      history: () => ({
        ok: true,
        messages: [
          { ts: "200.5", text: POLL_TEXT },
          { ts: "300.5", text: `Actualizo: Sábado 19 y Domingo 20. Reaccionen: ${LEGEND}` },
        ],
      }),
      reactions: (_c, ts) => ({ ok: true, message: { ts, reactions: [] } }),
    })

    await scanWeekendPolls({ now: THU_9AM_ART })

    const [poll] = await listWeekendPolls()
    assert.equal(poll.messageTs, "300.5")
    assert.equal(poll.saturdayDate, "2026-09-19")
    assert.equal(poll.sundayDate, "2026-09-20")
  })

  it("isWeekendPollMessage: 2 emojis no, 3+ sí", () => {
    const one = ":large_green_circle:"
    const two = `${one} :large_orange_circle:`
    const three = `${two} :large_yellow_circle:`
    assert.equal(isWeekendPollMessage(one), false)
    assert.equal(isWeekendPollMessage(two), false)
    assert.equal(isWeekendPollMessage(three), true)
    assert.equal(isWeekendPollMessage(`${three} :large_red_circle:`), true)
  })
})

describe("choice mapping + conflicts", () => {
  it("maps each emoji to its day choice (pure red is excluded)", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_green_circle", users: ["UA"], count: 1 },
            { name: "large_yellow_circle", users: ["UB"], count: 1 },
            { name: "large_orange_circle", users: ["UC"], count: 1 },
            { name: "large_red_circle", users: ["UD"], count: 1 },
          ],
        },
      }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    // Rojo puro no se persiste: no trabaja y no interesa.
    assert.equal(summary.reactionsStored, 3)
    const byUser = Object.fromEntries((await flatReactions()).map((r) => [r.slackUserId, r]))
    assert.equal(byUser.UA.dayChoice, "both")
    assert.equal(byUser.UB.dayChoice, "saturday")
    assert.equal(byUser.UC.dayChoice, "sunday")
    assert.equal(byUser.UD, undefined)
    for (const reaction of Object.values(byUser)) assert.equal(reaction.conflict, 0)
  })

  it("multiple choices → highest priority (both>saturday>sunday>none) + conflict=1", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_green_circle", users: ["UA", "UD"], count: 2 },
            { name: "large_yellow_circle", users: ["UB", "UD"], count: 2 },
            { name: "large_orange_circle", users: ["UB", "UC"], count: 2 },
            { name: "large_red_circle", users: ["UA", "UC"], count: 2 },
          ],
        },
      }),
    })

    await scanWeekendPolls({ now: THU_9AM_ART })

    const byUser = Object.fromEntries((await flatReactions()).map((r) => [r.slackUserId, r]))
    assert.equal(byUser.UA.dayChoice, "both") // green + red
    assert.equal(byUser.UB.dayChoice, "saturday") // yellow + orange
    assert.equal(byUser.UC.dayChoice, "sunday") // orange + red
    assert.equal(byUser.UD.dayChoice, "both") // green + yellow
    for (const reaction of Object.values(byUser)) assert.equal(reaction.conflict, 1)
  })

  it("reactions outside the legend (thumbsup) are ignored", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "thumbsup", users: ["UA", "UB"], count: 2 }] },
      }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(summary.pollsFound, 1)
    assert.equal(summary.reactionsStored, 0)
    assert.equal((await flatReactions()).length, 0)
  })
})

describe("identity chain", () => {
  it("users.info email → people.google_email (case-insensitive)", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["U1"], count: 1 }] },
      }),
      users: (u) => (u === "U1" ? { ok: true, user: { profile: { email: "JUAN.PEREZ@GRUPOKELSOFT.COM" } } } : { ok: false }),
    })

    await scanWeekendPolls({ now: THU_9AM_ART })

    const [reaction] = await flatReactions()
    assert.equal(reaction.personId, "juan.perez")
  })

  it("no email match → manual slack_person_links fallback", async () => {
    await seedPerson("maria.gomez", "Maria Gomez", null)
    await upsertSlackPersonLink("U9", "maria.gomez", "pm-user")
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["U9"], count: 1 }] },
      }),
      users: () => ({ ok: true, user: { profile: { email: "desconocido@otro.com" } } }),
    })

    await scanWeekendPolls({ now: THU_9AM_ART })

    const [reaction] = await flatReactions()
    assert.equal(reaction.personId, "maria.gomez")
  })

  it("no email, no link → person_id NULL", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["UX"], count: 1 }] },
      }),
    })

    await scanWeekendPolls({ now: THU_9AM_ART })

    const [reaction] = await flatReactions()
    assert.equal(reaction.personId, null)
  })

  it("special alias: matcheador1@grupokelsoft.com → elias.espinola (with or without link)", async () => {
    await seedPerson("elias.espinola", "Elias Espinola", "elias.espinola@grupokelsoft.com")
    const history = (): unknown => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] })
    const reactions = (): unknown => ({
      ok: true,
      message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["Umatcheador1"], count: 1 }] },
    })
    // Mayúsculas a propósito: el alias matchea en minúsculas.
    const users = (u: string): unknown =>
      u === "Umatcheador1"
        ? { ok: true, user: { profile: { email: "MATCHEADOR1@Grupokelsoft.com" } } }
        : { ok: false, error: "users_not_found" }

    // Sin vínculo manual: el alias permanente resuelve igual.
    stubSlack({ history, reactions, users })
    await scanWeekendPolls({ now: THU_9AM_ART })
    let [reaction] = await flatReactions()
    assert.equal(reaction.personId, "elias.espinola")

    // Con vínculo manual: el vínculo manda (mismo resultado).
    await upsertSlackPersonLink("Umatcheador1", "elias.espinola", "pm-user")
    stubSlack({ history, reactions, users })
    await scanWeekendPolls({ now: THU_10AM_ART, force: true })
    ;[reaction] = await flatReactions()
    assert.equal(reaction.personId, "elias.espinola")
  })

  it("special alias: matcheador2@grupokelsoft.com → fabricio.sanabria (with or without link)", async () => {
    await seedPerson("fabricio.sanabria", "Fabricio Sanabria", "fabricio.sanabria@grupokelsoft.com")
    const history = (): unknown => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] })
    const reactions = (): unknown => ({
      ok: true,
      message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["U09UYPF8ULB"], count: 1 }] },
    })
    // Mayúsculas a propósito: el alias matchea en minúsculas.
    const users = (u: string): unknown =>
      u === "U09UYPF8ULB"
        ? { ok: true, user: { profile: { email: "MATCHEADOR2@Grupokelsoft.com" } } }
        : { ok: false, error: "users_not_found" }

    // Sin vínculo manual: el alias permanente resuelve igual.
    stubSlack({ history, reactions, users })
    await scanWeekendPolls({ now: THU_9AM_ART })
    let [reaction] = await flatReactions()
    assert.equal(reaction.personId, "fabricio.sanabria")

    // Con vínculo manual: el vínculo manda (mismo resultado).
    await upsertSlackPersonLink("U09UYPF8ULB", "fabricio.sanabria", "pm-user")
    stubSlack({ history, reactions, users })
    await scanWeekendPolls({ now: THU_10AM_ART, force: true })
    ;[reaction] = await flatReactions()
    assert.equal(reaction.personId, "fabricio.sanabria")
  })

  it("users.info is cached per scan: una llamada por usuario", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_green_circle", users: ["U1"], count: 1 },
            { name: "large_yellow_circle", users: ["U1"], count: 1 },
          ],
        },
      }),
      users: STANDARD_USERS,
    })

    await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(callsOf("users.info").length, 1)
    const reactions = await flatReactions()
    assert.equal(reactions.length, 1)
    assert.equal(reactions[0].personId, "juan.perez")
  })
})

describe("date parsing (ES, best-effort)", () => {
  const REF = "2026-09-11" // viernes de la encuesta

  it("day-only: 'Sábado 12 y Domingo 13' → 2026-09-12 / 2026-09-13", () => {
    assert.deepEqual(parseWeekendDates("¿Quién puede? Sábado 12 y Domingo 13", REF), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: null,
      extraDay: null,
    })
  })

  it("month names with accents: 'SÁBADO 12 DE SEPTIEMBRE, domingo 13 de septiembre'", () => {
    assert.deepEqual(parseWeekendDates("SÁBADO 12 DE SEPTIEMBRE, domingo 13 de septiembre", REF), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: null,
      extraDay: null,
    })
  })

  it("numeric: 'sabado 12/09 y domingo 13/09'", () => {
    assert.deepEqual(parseWeekendDates("sabado 12/09 y domingo 13/09", REF), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: null,
      extraDay: null,
    })
  })

  it("cross-month with explicit month: 'sábado 3 de octubre' → 2026-10-03", () => {
    assert.deepEqual(parseWeekendDates("el finde que viene: sábado 3 de octubre", REF), {
      saturdayDate: "2026-10-03",
      sundayDate: null,
      extraDate: null,
      extraDay: null,
    })
  })

  it("no dates in text → null/null", () => {
    assert.deepEqual(parseWeekendDates(`Reaccionen según el legend: ${LEGEND}`, REF), {
      saturdayDate: null,
      sundayDate: null,
      extraDate: null,
      extraDay: null,
    })
  })

  it("weekday sanity: 'sábado 30' (miércoles real) → null", () => {
    assert.deepEqual(parseWeekendDates("sábado 30", REF), {
      saturdayDate: null,
      sundayDate: null,
      extraDate: null,
      extraDay: null,
    })
  })

  it("reconoce viernes y lunes (día extra por feriado)", () => {
    assert.deepEqual(parseWeekendDates("Viernes 11, Sábado 12 y Domingo 13", REF), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: "2026-09-11",
      extraDay: "friday",
    })
    assert.deepEqual(parseWeekendDates("Sábado 12, Domingo 13 y Lunes 14", REF), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: "2026-09-14",
      extraDay: "monday",
    })
  })

  it("weekday sanity del día extra: 'lunes 15' (martes real) no parsea", () => {
    const parsed = parseWeekendDates("Sábado 12, Domingo 13 y Lunes 15", REF)
    assert.equal(parsed.saturdayDate, "2026-09-12")
    assert.equal(parsed.sundayDate, "2026-09-13")
    assert.equal(parsed.extraDay, null)
    assert.equal(parsed.extraDate, null)
  })
})

describe("idempotency + watermark", () => {
  async function setupScan(): Promise<void> {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => STANDARD_REACTIONS,
      users: STANDARD_USERS,
    })
  }

  it("re-scan without force: skips the stored poll (no extra reactions.get)", async () => {
    await setupScan()
    await scanWeekendPolls({ now: THU_9AM_ART })
    const firstCalls = callsOf("reactions.get").length
    assert.equal(firstCalls, 1)

    const second = await scanWeekendPolls({ now: THU_10AM_ART })

    assert.deepEqual(second, { channels: 1, ok: 1, failed: 0, pollsFound: 0, reactionsStored: 0 })
    assert.equal(callsOf("reactions.get").length, firstCalls)
    assert.equal((await flatReactions()).length, 3)
  })

  it("force re-scan replaces reactions (no duplicates, old rows gone)", async () => {
    await setupScan()
    await scanWeekendPolls({ now: THU_9AM_ART })
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_yellow_circle", users: ["U1"], count: 1 }] },
      }),
      users: STANDARD_USERS,
    })

    const summary = await scanWeekendPolls({ now: FRI_9AM_ART, force: true })

    assert.equal(summary.pollsFound, 1)
    assert.equal(summary.reactionsStored, 1)
    const reactions = await flatReactions()
    assert.equal(reactions.length, 1)
    assert.equal(reactions[0].slackUserId, "U1")
    assert.equal(reactions[0].dayChoice, "saturday")
    assert.equal(reactions[0].conflict, 0)
  })

  it("watermark: hasWeekendScanSince flips after the scan", async () => {
    await setupScan()
    assert.equal(await hasWeekendScanSince("2026-01-01T00:00:00.000Z"), false)
    await scanWeekendPolls({ now: THU_9AM_ART })
    const [poll] = await listWeekendPolls()
    assert.equal(await hasWeekendScanSince(poll.scannedAt), true)
    assert.equal(await hasWeekendScanSince("2999-01-01T00:00:00.000Z"), false)
  })
})

describe("scan window (mar/mié 9 y 16, jue 9 y 10 ART)", () => {
  it("martes y miércoles 9 y 16 sí", () => {
    assert.equal(isWeekendScanWindow(TUE_9AM_ART), true)
    assert.equal(isWeekendScanWindow(TUE_4PM_ART), true)
    assert.equal(isWeekendScanWindow(WED_9AM_ART), true)
    assert.equal(isWeekendScanWindow(WED_430PM_ART), true)
    assert.equal(isWeekendScanWindow(WED_930_ART), true)
  })

  it("jueves 9 y 10 sí; 11 en adelante no", () => {
    assert.equal(isWeekendScanWindow(THU_9AM_ART), true)
    assert.equal(isWeekendScanWindow(THU_930_ART), true)
    assert.equal(isWeekendScanWindow(THU_10AM_ART), true)
    assert.equal(isWeekendScanWindow(THU_11AM_ART), false)
  })

  it("lunes, viernes, sábado, domingo y madrugadas no", () => {
    assert.equal(isWeekendScanWindow(MON_930_ART), false)
    assert.equal(isWeekendScanWindow(FRI_9AM_ART), false)
    assert.equal(isWeekendScanWindow(SAT_NOON_ART), false)
    assert.equal(isWeekendScanWindow(SUN_NOON_ART), false)
    assert.equal(isWeekendScanWindow(WED_MIDNIGHT_ART), false)
  })

  it("fuera de ventana no hay sync automático (sin llamadas a Slack)", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => STANDARD_REACTIONS,
      users: STANDARD_USERS,
    })

    const summary = await scanWeekendPolls({ now: FRI_9AM_ART })

    assert.deepEqual(summary, { channels: 0, ok: 0, failed: 0, pollsFound: 0, reactionsStored: 0 })
    assert.equal(callsOf("conversations.history").length, 0)
    assert.equal((await listWeekendPolls()).length, 0)
  })

  it("re-escaneo manual (force) corre siempre, incluso fuera de ventana", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => STANDARD_REACTIONS,
      users: STANDARD_USERS,
    })

    const summary = await scanWeekendPolls({ now: FRI_9AM_ART, force: true })

    assert.equal(summary.channels, 1)
    assert.equal(summary.pollsFound, 1)
    assert.equal(summary.reactionsStored, 3)
    assert.equal(callsOf("conversations.history").length, 1)
  })
})

describe("last-write-wins per user (replace, nunca append)", () => {
  it("cambio de decisión sábado → ambos: la última sobrescribe en uno solo", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_yellow_circle", users: ["UX"], count: 1 }] },
      }),
    })

    const first = await scanWeekendPolls({ now: WED_930_ART })
    assert.equal(first.reactionsStored, 1)
    let byUser = Object.fromEntries((await flatReactions()).map((r) => [r.slackUserId, r]))
    assert.equal(byUser.UX.dayChoice, "saturday")

    // El jueves el usuario cambia a ambos (verde): el rescan reemplaza.
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["UX"], count: 1 }] },
      }),
    })
    const second = await scanWeekendPolls({ now: THU_930_ART, force: true })

    assert.equal(second.reactionsStored, 1)
    const reactions = await flatReactions()
    assert.equal(reactions.length, 1)
    byUser = Object.fromEntries(reactions.map((r) => [r.slackUserId, r]))
    assert.equal(byUser.UX.dayChoice, "both")
  })

  it("sábado + domingo juntos resuelven por prioridad sin duplicar usuario", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_yellow_circle", users: ["UX"], count: 1 },
            { name: "large_orange_circle", users: ["UX"], count: 1 },
          ],
        },
      }),
    })

    await scanWeekendPolls({ now: WED_930_ART, force: true })

    const reactions = await flatReactions()
    assert.equal(reactions.length, 1)
    assert.equal(reactions[0].slackUserId, "UX")
    assert.equal(reactions[0].dayChoice, "saturday")
    assert.equal(reactions[0].conflict, 1)
  })
})

describe("fail-open (canal general único)", () => {
  it("history ok:false → failed y nada guardado", async () => {
    stubSlack({ history: () => ({ ok: false, error: "channel_not_found" }) })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(summary.channels, 1)
    assert.equal(summary.failed, 1)
    assert.equal(summary.ok, 0)
    assert.equal((await listWeekendPolls()).length, 0)
  })

  it("network error everywhere → nunca lanza", async () => {
    stubSlack({ fail: ["conversations.history", "reactions.get", "users.info"] })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(summary.failed, 1)
    assert.equal(summary.ok, 0)
    assert.equal((await listWeekendPolls()).length, 0)
  })

  it("reactions.get ok:false → failed, poll NOT stored (retryable)", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({ ok: false, error: "ratelimited" }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(summary.failed, 1)
    assert.equal(summary.pollsFound, 0)
    assert.equal((await listWeekendPolls()).length, 0)
  })

  it("missing SLACK_BOT_TOKEN → silent skip, no fetch", async () => {
    delete process.env.SLACK_BOT_TOKEN
    calls = [] // sin stub: el contador arranca en cero (no hereda el test anterior)

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    assert.equal(summary.channels, 0)
    assert.equal(calls.length, 0)
  })
})

describe("vínculo manual: backfill y reversión de reacciones", () => {
  it("backfill reemplaza el person_id NULL del slack_user_id", async () => {
    await seedPerson("maria.gomez", "Maria Gomez", null)
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["UX"], count: 1 }] },
      }),
    })
    await scanWeekendPolls({ now: THU_9AM_ART })
    assert.equal((await flatReactions())[0].personId, null)

    const changed = await backfillWeekendReactionPerson("UX", "maria.gomez")

    assert.equal(changed, 1)
    assert.equal((await flatReactions())[0].personId, "maria.gomez")
  })

  it("backfill no toca filas ya resueltas ni de otro slack_user_id", async () => {
    await seedPerson("juan.perez", "Juan Perez", "juan.perez@grupokelsoft.com")
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["U1", "UX"], count: 2 }] },
      }),
      users: (userId) =>
        userId === "U1"
          ? { ok: true, user: { profile: { email: "juan.perez@grupokelsoft.com" } } }
          : { ok: true, user: { profile: {} } },
    })
    await scanWeekendPolls({ now: THU_9AM_ART })

    // U1 ya está resuelta por email: el backfill no la pisa.
    const changed = await backfillWeekendReactionPerson("U1", "maria.gomez")

    assert.equal(changed, 0)
    const byUser = Object.fromEntries((await flatReactions()).map((r) => [r.slackUserId, r]))
    assert.equal(byUser.U1.personId, "juan.perez")
    assert.equal(byUser.UX.personId, null)
  })

  it("clear revierte solo el personId indicado (no toca otro vínculo)", async () => {
    await seedPerson("maria.gomez", "Maria Gomez", null)
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: { ts: "200.5", reactions: [{ name: "large_green_circle", users: ["UX"], count: 1 }] },
      }),
    })
    await scanWeekendPolls({ now: THU_9AM_ART })
    await backfillWeekendReactionPerson("UX", "maria.gomez")

    assert.equal(await clearWeekendReactionPerson("UX", "otro.person"), 0)
    assert.equal((await flatReactions())[0].personId, "maria.gomez")

    assert.equal(await clearWeekendReactionPerson("UX", "maria.gomez"), 1)
    assert.equal((await flatReactions())[0].personId, null)
  })
})

describe("weekend assignments + getWorkedLastWeekend", () => {
  it("previous Sat+Sun only (reference Monday/Friday/Saturday)", async () => {
    await seedPerson("p1", "P One", null)
    await seedPerson("p2", "P Two", null)
    await seedPerson("p3", "P Three", null)
    await seedPerson("p4", "P Four", null)
    await upsertWeekendAssignment("2026-09-05", "p1", null) // sábado
    await upsertWeekendAssignment("2026-09-06", "p2", null) // domingo
    await upsertWeekendAssignment("2026-08-30", "p3", null) // domingo de la semana ANTERIOR
    await upsertWeekendAssignment("2026-09-12", "p4", null) // sábado SIGUIENTE

    assert.deepEqual([...(await getWorkedLastWeekend("2026-09-07"))].sort(), ["p1", "p2"]) // lunes
    assert.deepEqual([...(await getWorkedLastWeekend("2026-09-14"))].sort(), ["p4"]) // lunes siguiente
    assert.deepEqual([...(await getWorkedLastWeekend("2026-09-11"))].sort(), ["p1", "p2"]) // viernes de la encuesta
    assert.deepEqual([...(await getWorkedLastWeekend("2026-09-12"))].sort(), ["p1", "p2"]) // sábado (finde previo)
    assert.equal((await getWorkedLastWeekend("garbage")).size, 0)
  })

  it("getWorkedLastWeekendByDay splits Saturday vs Sunday (saturday-only, sunday-only, both, none)", async () => {
    await seedPerson("p-sat", "P Sat", null)
    await seedPerson("p-sun", "P Sun", null)
    await seedPerson("p-both", "P Both", null)
    await seedPerson("p-none", "P None", null)
    await upsertWeekendAssignment("2026-09-05", "p-sat", null) // sábado previo
    await upsertWeekendAssignment("2026-09-06", "p-sun", null) // domingo previo
    await upsertWeekendAssignment("2026-09-05", "p-both", null)
    await upsertWeekendAssignment("2026-09-06", "p-both", null)
    await upsertWeekendAssignment("2026-09-12", "p-none", null) // finde siguiente: no cuenta

    const byDay = await getWorkedLastWeekendByDay("2026-09-07") // lunes

    assert.deepEqual([...byDay.saturday].sort(), ["p-both", "p-sat"])
    assert.deepEqual([...byDay.sunday].sort(), ["p-both", "p-sun"])
    // La unión conserva el comportamiento histórico de getWorkedLastWeekend.
    assert.deepEqual([...(await getWorkedLastWeekend("2026-09-07"))].sort(), [
      "p-both",
      "p-sat",
      "p-sun",
    ])
    assert.equal(byDay.saturday.has("p-none"), false)
    assert.equal(byDay.sunday.has("p-none"), false)
    const invalid = await getWorkedLastWeekendByDay("garbage")
    assert.equal(invalid.saturday.size, 0)
    assert.equal(invalid.sunday.size, 0)
  })

  it("assignments: upsert idempotent por (date, person) + delete + range", async () => {
    await seedPerson("p1", "P One", null)
    await seedPerson("p2", "P Two", null)
    await upsertWeekendAssignment("2026-09-05", "p1", "sup-1")
    await upsertWeekendAssignment("2026-09-05", "p1", "sup-2") // no duplica
    await upsertWeekendAssignment("2026-09-05", "p2", null)

    const rows = await getWeekendAssignmentsInRange("2026-09-05", "2026-09-05")
    assert.equal(rows.length, 2)
    await deleteWeekendAssignment("2026-09-05", "p1")
    const after = await getWeekendAssignmentsInRange("2026-09-05", "2026-09-05")
    assert.equal(after.length, 1)
    assert.equal(after[0].personId, "p2")
  })
})

describe("quotas and slack links", () => {
  it("quota upsert/get/delete", async () => {
    assert.equal(await getWeekendQuota("2026-09-12"), undefined)
    await upsertWeekendQuota("2026-09-12", 2)
    assert.equal(await getWeekendQuota("2026-09-12"), 2)
    await upsertWeekendQuota("2026-09-12", 3)
    assert.equal(await getWeekendQuota("2026-09-12"), 3)
  })

  it("slack_person_links upsert/get/delete/list", async () => {
    await seedPerson("p1", "P One", null)
    await seedPerson("p2", "P Two", null)
    await upsertSlackPersonLink("U1", "p1", "pm")
    await upsertSlackPersonLink("U1", "p2", "pm") // reasigna
    const link = await getSlackPersonLink("U1")
    assert.equal(link?.personId, "p2")
    assert.equal(link?.createdBy, "pm")
    assert.equal((await listSlackPersonLinks()).length, 1)
    await deleteSlackPersonLink("U1")
    assert.equal(await getSlackPersonLink("U1"), undefined)
  })
})

describe("weekend poll template (Guardias fin de semana)", () => {
  it("builds the official text with dynamic dates, default hours and the 4-emoji legend", () => {
    const text = buildWeekendPollText("2026-09-12", "2026-09-13")

    assert.ok(text.includes("<!channel>"))
    assert.ok(text.includes("Les dejo la encuesta"))
    assert.ok(text.includes("sábado 12 y domingo 13 de Septiembre"))
    assert.ok(text.includes(WEEKEND_POLL_DEFAULT_HOURS))
    assert.ok(text.includes("Mercado Libre"))
    assert.ok(text.includes("SPE Monitor"))
    assert.ok(text.includes("M6"))
    assert.ok(text.includes("1688"))
    assert.ok(text.includes("Shopee"))
    assert.ok(text.includes("Proxy/Temu"))
    assert.ok(text.includes("horas extraordinarias"))
    assert.ok(text.includes("LCT 20.744"))
    assert.ok(text.includes(":large_green_circle: Sábado y Domingo"))
    assert.ok(text.includes(":large_orange_circle: Domingo solamente"))
    assert.ok(text.includes(":large_yellow_circle: Sábado solamente"))
    assert.ok(text.includes(":red_circle: Ningún día disponible"))
    assert.equal(isWeekendPollMessage(text), true)
    assert.deepEqual(parseWeekendDates(text, "2026-09-11"), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: null,
      extraDay: null,
    })
  })

  it("custom hours replace the default in both places", () => {
    const text = buildWeekendPollText("2026-09-12", "2026-09-13", { hours: "10 a 14hs" })

    assert.ok(text.includes("10 a 14hs"))
    assert.ok(!text.includes(WEEKEND_POLL_DEFAULT_HOURS))
    assert.equal(isWeekendPollMessage(text), true)
  })

  it("viernes feriado: dateLine y leyenda Viernes/Sábado/Domingo (≥3 emojis)", () => {
    const text = buildWeekendPollText("2026-09-12", "2026-09-13", { extraDay: "friday" })

    assert.ok(text.includes("viernes 11"))
    assert.ok(text.includes("sábado 12"))
    assert.ok(text.includes("domingo 13"))
    assert.ok(text.includes(":large_green_circle: Viernes, Sábado y Domingo"))
    assert.ok(text.includes(":large_yellow_circle: Viernes y Sábado"))
    assert.ok(text.includes("los tres días"))
    assert.equal(isWeekendPollMessage(text), true)
    assert.deepEqual(parseWeekendDates(text, "2026-09-11"), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: "2026-09-11",
      extraDay: "friday",
    })
  })

  it("lunes feriado: dateLine y leyenda Sábado/Domingo/Lunes (≥3 emojis)", () => {
    const text = buildWeekendPollText("2026-09-12", "2026-09-13", { extraDay: "monday" })

    assert.ok(text.includes("domingo 13"))
    assert.ok(text.includes("lunes 14"))
    assert.ok(text.includes(":large_green_circle: Sábado, Domingo y Lunes"))
    assert.ok(text.includes(":large_orange_circle: Domingo y Lunes"))
    assert.ok(text.includes("los tres días"))
    assert.equal(isWeekendPollMessage(text), true)
    assert.deepEqual(parseWeekendDates(text, "2026-09-11"), {
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: "2026-09-14",
      extraDay: "monday",
    })
  })

  it("parses 'sábado 12 y domingo 13 de Septiembre'", () => {
    assert.deepEqual(
      parseWeekendDates("Este sábado 12 y domingo 13 de Septiembre necesitamos cubrir", "2026-09-11"),
      {
        saturdayDate: "2026-09-12",
        sundayDate: "2026-09-13",
        extraDate: null,
        extraDay: null,
      },
    )
  })

  it("scan with template text: pure red excluded, red+day stays as conflict", async () => {
    const template = buildWeekendPollText("2026-09-12", "2026-09-13")
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: template }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_green_circle", users: ["UA"], count: 1 },
            { name: "large_yellow_circle", users: ["UB"], count: 1 },
            { name: "large_orange_circle", users: ["UC"], count: 1 },
            { name: "red_circle", users: ["UD", "UA"], count: 2 },
          ],
        },
      }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    const byUser = Object.fromEntries((await flatReactions()).map((r) => [r.slackUserId, r]))
    assert.equal(byUser.UA.dayChoice, "both") // green + red → vale el día con conflict
    assert.equal(byUser.UA.conflict, 1)
    assert.equal(byUser.UB.dayChoice, "saturday")
    assert.equal(byUser.UB.conflict, 0)
    assert.equal(byUser.UC.dayChoice, "sunday")
    assert.equal(byUser.UC.conflict, 0)
    // UD solo rojo → excluido, no se persiste ni se muestra.
    assert.equal(byUser.UD, undefined)
    assert.equal(summary.reactionsStored, 3)
    const [entry] = await listWeekendPollsWithReactions()
    assert.equal(entry.poll.saturdayDate, "2026-09-12")
    assert.equal(entry.poll.sundayDate, "2026-09-13")
  })

  it("legacy :large_red_circle: pure is excluded, legacy red+day stays as conflict", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_red_circle", users: ["UX"], count: 1 },
            { name: "large_green_circle", users: ["UY"], count: 1 },
            { name: "large_red_circle", users: ["UY"], count: 1 },
          ],
        },
      }),
    })

    const summary = await scanWeekendPolls({ now: THU_9AM_ART })

    const byUser = Object.fromEntries((await flatReactions()).map((r) => [r.slackUserId, r]))
    // UX solo rojo histórico → excluido.
    assert.equal(byUser.UX, undefined)
    // UY rojo histórico + verde → vale ambos con conflict, visible con Revisar.
    assert.equal(byUser.UY.dayChoice, "both")
    assert.equal(byUser.UY.conflict, 1)
    assert.equal(summary.reactionsStored, 1)
  })

  it("force rescan drops stored pure-red rows (cleanup)", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "200.5", text: POLL_TEXT }] }),
      reactions: () => ({
        ok: true,
        message: {
          ts: "200.5",
          reactions: [
            { name: "large_green_circle", users: ["UA"], count: 1 },
            { name: "large_red_circle", users: ["UD"], count: 1 },
          ],
        },
      }),
    })

    const first = await scanWeekendPolls({ now: THU_9AM_ART })

    // Solo el día se guarda; el rojo puro nunca llega a BD.
    assert.equal(first.reactionsStored, 1)
    assert.deepEqual(
      (await flatReactions()).map((r) => r.slackUserId),
      ["UA"],
    )

    // Re-scan con force reemplaza y sigue sin guardar none.
    const second = await scanWeekendPolls({ now: FRI_9AM_ART, force: true })
    assert.equal(second.reactionsStored, 1)
    assert.deepEqual(
      (await flatReactions()).map((r) => r.slackUserId),
      ["UA"],
    )
  })
})

describe("filtro por canal + limpieza de polls de otros canales", () => {
  /** Guarda una encuesta con una reacción por cada slack_user_id indicado. */
  async function seedPoll(
    channelId: string,
    messageTs: string,
    slackUsers: string[],
  ): Promise<string> {
    const pollId = await upsertWeekendPoll({
      channelId,
      messageTs,
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      rawText: `encuesta de ${channelId}`,
    })
    await replaceWeekendPollReactions(
      pollId,
      slackUsers.map((slackUserId) => ({
        slackUserId,
        personId: null,
        dayChoice: "both" as const,
        conflict: 0,
      })),
    )
    return pollId
  }

  it("listWeekendPollsWithReactions con canal: solo el canal indicado; sin filtro: todos", async () => {
    await seedPoll(TEST_CHANNEL, "100.1", ["U1"])
    await seedPoll("CANAL-VIEJO", "200.2", ["U2", "U3"])

    const filtered = await listWeekendPollsWithReactions(50, TEST_CHANNEL)
    assert.equal(filtered.length, 1)
    assert.equal(filtered[0].poll.channelId, TEST_CHANNEL)
    assert.deepEqual(
      filtered[0].reactions.map((r) => r.slackUserId),
      ["U1"],
    )

    // Contrato viejo sin filtro: se mantienen los dos canales.
    assert.equal((await listWeekendPollsWithReactions(50)).length, 2)
  })

  it("listWeekendPollChannelCounts: un item por canal con polls y reacciones, ordenado DESC", async () => {
    await seedPoll(TEST_CHANNEL, "100.1", ["U1", "U2"])
    await seedPoll(TEST_CHANNEL, "101.1", ["U3"])
    await seedPoll("CANAL-VIEJO", "200.2", ["U9"])

    const counts = await listWeekendPollChannelCounts()
    assert.equal(counts[0].channelId, TEST_CHANNEL)
    assert.equal(counts[0].polls, 2)
    assert.equal(counts[0].reactions, 3)
    const old = counts.find((c) => c.channelId === "CANAL-VIEJO")
    assert.deepEqual(old, { channelId: "CANAL-VIEJO", polls: 1, reactions: 1 })
  })

  it("deleteWeekendPollsExcept: borra otros canales + sus reacciones y es idempotente", async () => {
    const keptPollId = await seedPoll(TEST_CHANNEL, "100.1", ["U1", "U2"])
    await seedPoll("CANAL-VIEJO-A", "200.2", ["U9"])
    await seedPoll("CANAL-VIEJO-B", "300.3", ["U8", "U7"])

    const deleted = await deleteWeekendPollsExcept(TEST_CHANNEL)
    assert.deepEqual(deleted, { polls: 2, reactions: 3 })

    // Solo queda el canal objetivo, con su poll y sus reacciones intactas.
    const remaining = await listWeekendPollsWithReactions(50)
    assert.equal(remaining.length, 1)
    assert.equal(remaining[0].poll.id, keptPollId)
    assert.equal(remaining[0].poll.channelId, TEST_CHANNEL)
    assert.equal(remaining[0].reactions.length, 2)

    // Borrado REAL de las reacciones de los otros canales (FK sin cascade).
    const result = await db.execute("SELECT COUNT(*) AS n FROM weekend_poll_reactions")
    assert.equal(Number((result.rows[0] as unknown as { n: number }).n), 2)

    // Idempotente + channelId vacío no borra nada.
    assert.deepEqual(await deleteWeekendPollsExcept(TEST_CHANNEL), { polls: 0, reactions: 0 })
    assert.deepEqual(await deleteWeekendPollsExcept("   "), { polls: 0, reactions: 0 })
    assert.equal((await listWeekendPollsWithReactions(50)).length, 1)
  })
})

describe("migración 093 — tercera fecha del poll + day_choice ampliado", () => {
  it("roundtrip de extra_date y acepta day_choice friday/monday sin romper filas viejas", async () => {
    const pollId = await upsertWeekendPoll({
      channelId: "C093",
      messageTs: "1.1",
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      extraDate: "2026-09-14",
      rawText: "Sábado 12, Domingo 13 y Lunes 14",
    })

    const poll = await getWeekendPoll("C093", "1.1")
    assert.equal(poll?.saturdayDate, "2026-09-12")
    assert.equal(poll?.extraDate, "2026-09-14")

    // La columna es nullable: un poll normal guarda extra_date NULL.
    await upsertWeekendPoll({
      channelId: "C093",
      messageTs: "2.2",
      saturdayDate: "2026-09-12",
      sundayDate: "2026-09-13",
      rawText: "finde normal",
    })
    assert.equal((await getWeekendPoll("C093", "2.2"))?.extraDate, null)

    // CHECK ampliado: friday/monday conviven con los valores legacy.
    await replaceWeekendPollReactions(pollId, [
      { slackUserId: "U1", personId: null, dayChoice: "monday", conflict: 0 },
      { slackUserId: "U2", personId: null, dayChoice: "friday", conflict: 0 },
      { slackUserId: "U3", personId: null, dayChoice: "both", conflict: 0 },
    ])
    const reactions = (await listWeekendPollsWithReactions(50)).flatMap((entry) => entry.reactions)
    assert.deepEqual(
      reactions.map((reaction) => reaction.dayChoice).sort(),
      ["both", "friday", "monday"],
    )
  })

  it("migrate() dos veces es no-op (schema_migrations sin duplicados)", async () => {
    await migrate(db)
    const result = await db.execute(
      "SELECT version, COUNT(*) AS n FROM schema_migrations GROUP BY version HAVING n > 1",
    )
    assert.equal(result.rows.length, 0)
  })
})


describe("holiday per-day legend regression", () => {
  const text = `Buenas! @canal
Les dejo la encuesta para conocer su disponibilidad  respecto a una solicitud de Mercado Libre que se realizarán tareas extraordinarias. Esta encuesta es para saber su disponibilidad, en caso de que participen les estará llegando un mail de Recursos Humanos, el equipo de trabajo es reducido y es por eso que no siempre quedarán todos los que puedan.

Este sábado 10, domingo 11 y Lunes 12 de Octubre.
Horario 9 a 13 hs - Se debe cumplir este horario y conectarse a tiempo, saludando en el canal de slack y comenzar con las tareas prontamente al ser enviadas; El cierre del día va a ser indicado por el supervisor de turno.

Para realizar las actividades será necesario contar con los accesos y configuraciones correspondientes, y las tareas dependen de las prioridades indicadas por MeLi.
Las horas trabajadas fuera de la jornada habitual se liquidarán como horas extraordinarias aplicando los recargos previstos por la Ley de Contrato de Trabajo 20.744.

Por favor, reaccionen a los días en los que tengan disponibilidad. Si pueden participar más de un día, seleccionen todos los días correspondientes.
Aclaración: marcar disponibilidad para los tres días no significa necesariamente quedar seleccionado para los tres. Esto dependerá de la cantidad de personas necesarias para cada jornada.

 :large_green_circle: Sábado
 :large_orange_circle: Domingo
 :large_yellow_circle: Lunes
 :red_circle: Ningún día disponible
`
  it("preserves exact day unions, real conflicts and force rescan", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "999.0", text }] }),
      reactions: () => ({ ok: true, message: { reactions: [
        { name: "large_green_circle", users: ["SAT", "ALL", "SATMON"] },
        { name: "large_orange_circle", users: ["SUN", "ALL", "SUNMON"] },
        { name: "large_yellow_circle", users: ["MON", "ALL", "SATMON", "SUNMON", "CONFLICT"] },
        { name: "red_circle", users: ["NONE", "CONFLICT"] },
      ] } }),
    })
    const now = new Date("2026-10-07T12:00:00Z")
    for (let scan = 0; scan < 2; scan++) {
      const summary = await scanWeekendPolls({ force: true, now })
      assert.equal(summary.failed, 0)
      assert.equal(summary.reactionsStored, 7)
      const [{ poll, reactions }] = await listWeekendPollsWithReactions()
      assert.equal(poll.extraDate, "2026-10-12")
      assert.equal(poll.saturdayDate, "2026-10-10")
      assert.equal(poll.sundayDate, "2026-10-11")
      const byUser = new Map(reactions.map(row => [row.slackUserId, row]))
      assert.equal(byUser.get("MON")?.dayChoice, "monday")
      assert.deepEqual(byUser.get("ALL")?.availableDays, ["saturday", "sunday", "monday"])
      assert.deepEqual(byUser.get("SATMON")?.availableDays, ["saturday", "monday"])
      assert.deepEqual(byUser.get("SUNMON")?.availableDays, ["sunday", "monday"])
      assert.equal(byUser.get("ALL")?.conflict, 0)
      assert.equal(byUser.get("SATMON")?.conflict, 0)
      assert.equal(byUser.get("CONFLICT")?.conflict, 1)
      assert.equal(byUser.has("NONE"), false)
    }
  })
  for (const extraDay of ["monday", "friday"] as const) {
    it(`preserves official ${extraDay} grouped legend`, async () => {
      const official = buildWeekendPollText("2026-10-10", "2026-10-11", { extraDay })
      stubSlack({ history: () => ({ ok: true, messages: [{ ts: "999", text: official }] }),
        reactions: () => ({ ok: true, message: { reactions: [{ name: "large_green_circle", users: ["ALL"] }] } }) })
      await scanWeekendPolls({ force: true, now: new Date("2026-10-07T12:00:00Z") })
      const [{ reactions }] = await listWeekendPollsWithReactions()
      assert.deepEqual(reactions[0].availableDays, extraDay === "monday" ? ["saturday", "sunday", "monday"] : ["friday", "saturday", "sunday"])
      assert.equal(reactions[0].conflict, 0)
    })
  }
})

// ---------------------------------------------------------------------------
// Encuesta multi-día (2026-11-04): sáb 7, dom 8, lun 9 y mar 10 de noviembre
// ---------------------------------------------------------------------------

const MULTI_DAY_TEXT = [
  "Buenas! <!channel>",
  "Este Sabado 7, Domingo 8, lunes 9 y Martes 10 de Noviembre.",
  "Horario 9 a 13 hs",
  ":large_yellow_circle: Sábado",
  ":large_orange_circle: Domingo",
  ":large_blue_circle: Lunes",
  ":white_circle: Martes",
  ":red_circle: Ningún día disponible",
].join("\n")

describe("encuesta multi-día: lista de fechas y emojis por día", () => {
  it("parsea las cuatro fechas (sáb 7 → mar 10) como lista", () => {
    const parsed = parseWeekendDatesRaw(MULTI_DAY_TEXT, "2026-11-04")
    assert.equal(parsed.saturdayDate, "2026-11-07")
    assert.equal(parsed.sundayDate, "2026-11-08")
    assert.deepEqual(parsed.days, ["2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"])
  })

  it("el legend mapea amarillo/naranja/azul/blanco a sábado/domingo/lunes/martes", () => {
    const legend = parseWeekendLegend(MULTI_DAY_TEXT)
    assert.deepEqual(legend.large_yellow_circle, ["saturday"])
    assert.deepEqual(legend.large_orange_circle, ["sunday"])
    assert.deepEqual(legend.large_blue_circle, ["monday"])
    assert.deepEqual(legend.white_circle, ["tuesday"])
  })
})
describe("pollWindowDates: días de la ventana desde un poll guardado", () => {
  const poll = {
    saturdayDate: "2026-11-07",
    sundayDate: "2026-11-08",
    extraDate: null as string | null,
    rawText: MULTI_DAY_TEXT,
    scannedAt: "2026-11-04T12:00:00.000Z",
  }

  it("usa days_json cuando está", () => {
    assert.deepEqual(pollWindowDates({ ...poll, days: ["2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"] }), [
      "2026-11-07",
      "2026-11-08",
      "2026-11-09",
      "2026-11-10",
    ])
  })

  it("sin days_json deriva del TEXTO (worker viejo) y agrega el martes", () => {
    assert.deepEqual(pollWindowDates({ ...poll, days: [] }), [
      "2026-11-07",
      "2026-11-08",
      "2026-11-09",
      "2026-11-10",
    ])
  })

  it("sin días parseables cae a extraDate", () => {
    assert.equal(
      pollWindowDates({ ...poll, days: null, rawText: "sin fechas", extraDate: "2026-11-09" }),
      "2026-11-09",
    )
  })
})
// ---------------------------------------------------------------------------
// Scan end-to-end de la encuesta multi-día real (2026-11-04)
// ---------------------------------------------------------------------------

describe("scan multi-día: sáb 7, dom 8, lun 9, mar 10", () => {
  const text = `Buenas! <!channel>
Este Sabado 7, Domingo 8, lunes 9 y Martes 10 de Noviembre.
Horario 9 a 13 hs
:large_yellow_circle: Sábado
:large_orange_circle: Domingo
:large_blue_circle: Lunes
:white_circle: Martes
:red_circle: Ningún día disponible`

  it("guarda la lista de días y la disponibilidad de martes", async () => {
    stubSlack({
      history: () => ({ ok: true, messages: [{ ts: "777.0", text }] }),
      reactions: () => ({ ok: true, message: { reactions: [
        { name: "large_yellow_circle", users: ["SAT"] },
        { name: "large_orange_circle", users: ["SUN"] },
        { name: "large_blue_circle", users: ["MON"] },
        { name: "white_circle", users: ["TUE", "MON"] },
        { name: "red_circle", users: ["NONE"] },
      ] } }),
    })
    const summary = await scanWeekendPolls({ force: true, now: new Date("2026-11-04T12:00:00Z") })
    assert.equal(summary.failed, 0)
    const [{ poll, reactions }] = await listWeekendPollsWithReactions()
    assert.equal(poll.saturdayDate, "2026-11-07")
    assert.equal(poll.sundayDate, "2026-11-08")
    assert.deepEqual(poll.days, ["2026-11-07", "2026-11-08", "2026-11-09", "2026-11-10"])
    const byUser = new Map(reactions.map(row => [row.slackUserId, row]))
    assert.deepEqual(byUser.get("TUE")?.availableDays, ["tuesday"])
    assert.equal(byUser.get("TUE")?.dayChoice, "tuesday")
    assert.deepEqual(byUser.get("MON")?.availableDays, ["monday", "tuesday"])
    assert.equal(byUser.get("SAT")?.dayChoice, "saturday")
    assert.equal(byUser.get("NONE"), undefined, "rojo solo no se persiste")
  })
})