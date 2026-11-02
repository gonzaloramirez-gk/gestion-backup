import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"

import { resetDb, testDb } from "./helpers/db"
import {
  DAILY_GUARDIA_CHANNEL_ID,
  buildDailyGuardiaText,
  businessDayIndexSinceAnchor,
  extractFunFactText,
  isDailyGuardiaDue,
  resolveDailyGuardia,
  runDailyGuardiaForDate,
} from "@/lib/services/daily-guardia"
import { getDailyGuardiaPost, listDailyGuardiaPosts } from "@/lib/db/repos/daily-guardia"

type RecordedCall = { url: string; init: RequestInit }

let calls: RecordedCall[] = []
let previousSlackToken: string | undefined
let previousFunFactKey: string | undefined

function stubFetch(handler: (url: string) => unknown): void {
  calls = []
  globalThis.fetch = (async (url: unknown, init?: unknown) => {
    const u = String(url)
    calls.push({ url: u, init: (init ?? {}) as RequestInit })
    const payload = await handler(u)
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch
}

function chatPosts(): RecordedCall[] {
  return calls.filter((call) => call.url.includes("/chat.postMessage"))
}

beforeEach(async () => {
  await resetDb()
  await testDb()
  previousSlackToken = process.env.SLACK_BOT_TOKEN
  previousFunFactKey = process.env.FUN_FACT_API_KEY
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
  process.env.FUN_FACT_API_KEY = "rapid-test-key"
})

afterEach(() => {
  if (previousSlackToken === undefined) delete process.env.SLACK_BOT_TOKEN
  else process.env.SLACK_BOT_TOKEN = previousSlackToken
  if (previousFunFactKey === undefined) delete process.env.FUN_FACT_API_KEY
  else process.env.FUN_FACT_API_KEY = previousFunFactKey
})

describe("rotación del parte diario", () => {
  it("usa el ancla 2026-09-10 y rota supers cada 3 días hábiles e Ignaweb cada 2", () => {
    assert.equal(businessDayIndexSinceAnchor("2026-09-10", "2026-09-10"), 0)
    assert.equal(businessDayIndexSinceAnchor("2026-09-10", "2026-09-11"), 1)
    assert.equal(businessDayIndexSinceAnchor("2026-09-10", "2026-09-14"), 2)
    assert.equal(businessDayIndexSinceAnchor("2026-09-10", "2026-09-15"), 3)

    assert.deepEqual(resolveDailyGuardia("2026-09-10")?.supersLabel, "Iara Aguilar y Diego Ortino")
    assert.deepEqual(resolveDailyGuardia("2026-09-10")?.ignawebLabel, "Celula 1, Celula 2, Celula 3")
    assert.deepEqual(resolveDailyGuardia("2026-09-11")?.supersLabel, "Gonzalo Ramirez y Eliana Loza")
    assert.deepEqual(resolveDailyGuardia("2026-09-11")?.ignawebLabel, "Celula 4, Celula 5, Celula 6, Celula 7")
    assert.deepEqual(resolveDailyGuardia("2026-09-14")?.ignawebLabel, "Celula 1, Celula 2, Celula 3")
    assert.deepEqual(resolveDailyGuardia("2026-09-15")?.ignawebLabel, "Celula 4, Celula 5, Celula 6, Celula 7")
    assert.deepEqual(
      resolveDailyGuardia("2026-09-14")?.supersLabel,
      "Antonella Rosi, Sofia Lobello y Martin Costa",
    )
    assert.deepEqual(resolveDailyGuardia("2026-09-15")?.supersLabel, "Iara Aguilar y Diego Ortino")
  })

  it("sábado y domingo no generan parte ni avanzan la rotación", () => {
    assert.equal(resolveDailyGuardia("2026-09-12"), null)
    assert.equal(resolveDailyGuardia("2026-09-13"), null)
    assert.equal(businessDayIndexSinceAnchor("2026-09-10", "2026-09-14"), 2)
  })

  it("feriado 2026-10-12 no publica y el 14/10 repite lo del 13/10", () => {
    const holidays = new Set(["2026-10-12"])
    assert.equal(resolveDailyGuardia("2026-10-12", holidays), null)
    assert.deepEqual(
      resolveDailyGuardia("2026-10-14", holidays)?.supersLabel,
      "Antonella Rosi, Sofia Lobello y Martin Costa",
    )
    assert.deepEqual(
      resolveDailyGuardia("2026-10-14", holidays)?.ignawebLabel,
      "Celula 4, Celula 5, Celula 6, Celula 7",
    )
    assert.deepEqual(
      resolveDailyGuardia("2026-10-15", holidays)?.supersLabel,
      "Iara Aguilar y Diego Ortino",
    )
  })

  it("feriado corre el contador un día hábil", async () => {
    stubFetch((url) => {
      if (url.includes("world-fun-facts-all-languages-support.p.rapidapi.com")) {
        return { fact: "Dato." }
      }
      if (url.includes("/chat.postMessage")) return { ok: true, ts: "1.1" }
      if (url.includes("/v1/feriados/")) return [{ fecha: "2026-10-12", tipo: "trasladable", nombre: "Diversidad" }]
      return { ok: false, error: "unknown" }
    })
    const result = await runDailyGuardiaForDate("2026-10-12")
    assert.equal(result.status, "skipped")
    if (!result.ran) assert.equal(result.reason, "holiday")
  })
})

describe("ventana del worker", () => {
  it("solo días hábiles desde las 08:59 ART y una vez por día", () => {
    // Viernes 11/09 08:58 ART = 11:58Z.
    assert.equal(isDailyGuardiaDue(new Date("2026-09-11T11:58:00.000Z"), null).due, false)
    // Viernes 11/09 08:59 ART = 11:59Z.
    assert.equal(isDailyGuardiaDue(new Date("2026-09-11T11:59:00.000Z"), null).due, true)
    assert.equal(isDailyGuardiaDue(new Date("2026-09-11T12:05:00.000Z"), "2026-09-11").due, false)
    // Sábado 12/09 10:00 ART = 13:00Z.
    assert.equal(isDailyGuardiaDue(new Date("2026-09-12T13:00:00.000Z"), null).due, false)
  })
})

describe("texto del parte", () => {
  it("arma las tres líneas exactas con y sin dato curioso", () => {
    assert.equal(
      buildDailyGuardiaText({
        supersLabel: "Iara Aguilar y Diego Ortino",
        ignawebLabel: "Celula 4, Celula 5",
        funFact: "Dato de prueba.",
      }),
      "Hoy de guardia: Iara Aguilar y Diego Ortino\nIgnaweb: Celula 4, Celula 5\nDato random del dia: Dato de prueba.",
    )
    assert.equal(
      buildDailyGuardiaText({
        supersLabel: "Iara Aguilar y Diego Ortino",
        ignawebLabel: "Celula 4, Celula 5",
        funFact: null,
      }),
      "Hoy de guardia: Iara Aguilar y Diego Ortino\nIgnaweb: Celula 4, Celula 5\nDato random del dia: (sin dato por hoy)",
    )
  })

  it("tolera distintas formas del payload del dato curioso", () => {
    assert.equal(extractFunFactText({ fact: "  Uno  " }), "Uno")
    assert.equal(extractFunFactText({ data: { text: "Dos" } }), "Dos")
    assert.equal(extractFunFactText({ facts: ["Tres"] }), "Tres")
    assert.equal(extractFunFactText({ ok: true }), null)
  })
})

describe("corrida completa del worker", () => {
  it("publica una vez, guarda el parte y no duplica en el reintento", async () => {
    stubFetch((url) => {
      if (url.includes("world-fun-facts-all-languages-support.p.rapidapi.com")) {
        return { fact: "Dato guardado." }
      }
      if (url.includes("/chat.postMessage")) return { ok: true, ts: "1757497200.000100" }
      return { ok: false, error: "unknown_endpoint" }
    })

    const first = await runDailyGuardiaForDate("2026-09-10")
    assert.deepEqual(first, {
      ran: true,
      date: "2026-09-10",
      status: "posted",
      ts: "1757497200.000100",
    })
    const post = await getDailyGuardiaPost("2026-09-10")
    assert.equal(post?.status, "posted")
    assert.equal(post?.slackChannelId, DAILY_GUARDIA_CHANNEL_ID)
    assert.equal(post?.slackTs, "1757497200.000100")
    assert.equal(
      post?.renderedText,
      "Hoy de guardia: Iara Aguilar y Diego Ortino\nIgnaweb: Celula 1, Celula 2, Celula 3\nDato random del dia: Dato guardado.",
    )
    assert.ok(post?.funFactId)

    const second = await runDailyGuardiaForDate("2026-09-10")
    assert.equal(second.status, "already-posted")
    assert.equal(chatPosts().length, 1)
    assert.equal((await listDailyGuardiaPosts()).length, 1)
  })

  it("si la api del dato falla, el primer run no postea y el segundo sale sin dato", async () => {
    stubFetch((url) => {
      if (url.includes("world-fun-facts-all-languages-support.p.rapidapi.com")) {
        throw new Error("rapid ECONNRESET")
      }
      return { ok: true, ts: "1757497200.000200" }
    })

    const first = await runDailyGuardiaForDate("2026-09-11")
    assert.equal(first.status, "retry")
    assert.equal(chatPosts().length, 0)
    const pending = await getDailyGuardiaPost("2026-09-11")
    assert.equal(pending?.status, "pending")

    const second = await runDailyGuardiaForDate("2026-09-11")
    assert.equal(second.status, "posted")
    assert.equal(chatPosts().length, 1)
    const post = await getDailyGuardiaPost("2026-09-11")
    assert.equal(post?.funFactId, null)
    assert.match(post?.renderedText ?? "", /sin dato por hoy/)

    const third = await runDailyGuardiaForDate("2026-09-11")
    assert.equal(third.status, "already-posted")
    assert.equal(chatPosts().length, 1)
  })

  it("sin FUN_FACT_API_KEY sale directo en un solo run, sin tocar la api", async () => {
    delete process.env.FUN_FACT_API_KEY
    stubFetch((url) => {
      if (url.includes("world-fun-facts-all-languages-support.p.rapidapi.com")) {
        throw new Error("no debe llamar a la api sin key")
      }
      if (url.includes("/chat.postMessage")) return { ok: true, ts: "1757497200.000300" }
      return { ok: false, error: "unknown_endpoint" }
    })

    const result = await runDailyGuardiaForDate("2026-09-15")
    assert.equal(result.status, "posted")
    assert.equal(chatPosts().length, 1)
    const post = await getDailyGuardiaPost("2026-09-15")
    assert.match(post?.renderedText ?? "", /sin dato por hoy/)
  })

  it("si Slack falla, deja error y no marca el día como publicado", async () => {
    stubFetch((url) => {
      if (url.includes("world-fun-facts-all-languages-support.p.rapidapi.com")) {
        return { fact: "Dato guardado." }
      }
      return { ok: false, error: "channel_not_found" }
    })

    const result = await runDailyGuardiaForDate("2026-09-14")
    assert.equal(result.status, "error")
    const post = await getDailyGuardiaPost("2026-09-14")
    assert.equal(post?.status, "error")
    assert.equal(post?.slackTs, null)
    assert.match(post?.error ?? "", /channel_not_found/)
  })
})
