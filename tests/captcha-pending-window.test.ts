/**
 * Bot de Slack de captchas — aviso de pendientes end-to-end (service + BD).
 *
 * Regresión del incidente 2026-10-09: el aviso salió 17:38 ART porque el
 * chequeo de pendientes nunca consultaba la ventana horaria. Acá se fija que
 * `runCaptchaPendingCheck`:
 *  - fuera de ventana (17:38 lun-vie, 13:30 almuerzo, domingo) NO consulta al
 *    proveedor ni postea;
 *  - dentro de ventana y con la cola sobre el umbral, postea exactamente una
 *    vez, registra el mensaje y persiste el estado edge-trigger;
 *  - si la ventana cierra entre el chequeo y el post (fetch lento), no postea;
 *  - feriado dentro de ventana (2026-10-12): consulta y postea igual — el skip
 *    de feriados quedó sólo para el ranking (pedido del usuario 2026-10-12).
 *
 * BD: temp-file libsql (tests/helpers/db.ts) con migrate() completo; fetch
 * global stubbeado. Timestamps ART = UTC-3 (sin DST), resueltos en module
 * scope con el Date real (mock.timers lo reemplaza recién en los hooks).
 */
import { afterEach, beforeEach, describe, it, mock } from "node:test"
import assert from "node:assert/strict"

import { resetDb, testDb } from "./helpers/db"
import { runCaptchaPendingCheck } from "@/lib/services/captcha-slack-bot"

// 2026-01-05 = lunes; 2026-01-11 = domingo (ms UTC, Date real).
const LUN_1738 = Date.UTC(2026, 0, 5, 20, 38) // lunes 17:38 ART — el incidente
const LUN_1330 = Date.UTC(2026, 0, 5, 16, 30) // franja bloqueada
const DOM_1200 = Date.UTC(2026, 0, 11, 15, 0) // domingo
const LUN_1730 = Date.UTC(2026, 0, 5, 20, 30) // dentro de ventana
const LUN_173550 = Date.UTC(2026, 0, 5, 20, 35, 50) // ventana abierta al arrancar
const LUN_173610 = Date.UTC(2026, 0, 5, 20, 36, 10) // ...y cerrada al postear
const FERIADO_1730 = Date.UTC(2026, 9, 12, 20, 30) // lunes feriado 2026-10-12, 17:30 ART

type Call = { url: string; text: string | null }

let calls: Call[] = []
let pending = 20
let previousSlackToken: string | undefined

function stubFetch(): void {
  calls = []
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    const u = String(url)
    let text: string | null = null
    if (init?.body) {
      try {
        text = (JSON.parse(String(init.body)) as { text?: string }).text ?? null
      } catch {
        text = String(init.body)
      }
    }
    calls.push({ url: u, text })
    const payload = u.includes("/api/turker/status") ? { pending, active: [] } : { ok: true }
    return new Response(JSON.stringify(payload), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    })
  }) as typeof fetch
}

function statusCalls(): Call[] {
  return calls.filter((call) => call.url.includes("/api/turker/status"))
}

function slackPosts(): Call[] {
  return calls.filter((call) => call.url.includes("/chat.postMessage"))
}

beforeEach(async () => {
  mock.timers.enable({ apis: ["Date"], now: new Date("2026-01-05T20:30:00.000Z") })
  await resetDb()
  const db = await testDb()
  previousSlackToken = process.env.SLACK_BOT_TOKEN
  process.env.SLACK_BOT_TOKEN = "xoxb-test-token"
  pending = 20
  await db.execute(
    `INSERT INTO captcha_bot_config (id, channel_id, enabled, pending_threshold, pending_above)
     VALUES ('singleton', 'C-TEST', 1, 10, 0)`,
  )
  await db.execute(
    `INSERT INTO captcha_sync_state (art_date, session_cookie_0, session_cookie_1, updated_at)
     VALUES ('2026-01-05', 'cookie-0', 'cookie-1', '2026-01-05T03:00:00.000Z')`,
  )
  stubFetch()
})

afterEach(() => {
  mock.timers.reset()
  if (previousSlackToken === undefined) delete process.env.SLACK_BOT_TOKEN
  else process.env.SLACK_BOT_TOKEN = previousSlackToken
})

describe("runCaptchaPendingCheck — ventana horaria y feriados", () => {
  it("17:38 lun-vie: no consulta al proveedor ni postea (regresión 2026-10-09)", async () => {
    mock.timers.setTime(LUN_1738)
    await runCaptchaPendingCheck(new Date())
    assert.equal(calls.length, 0, "fuera de ventana no debe haber NINGUNA llamada de red")
  })

  it("13:30 (franja bloqueada) y domingo: tampoco consulta ni postea", async () => {
    mock.timers.setTime(LUN_1330)
    await runCaptchaPendingCheck(new Date())
    mock.timers.setTime(DOM_1200)
    await runCaptchaPendingCheck(new Date())
    assert.equal(calls.length, 0)
  })

  it("17:30 con cola sobre el umbral: postea una vez, registra y persiste pending_above", async () => {
    mock.timers.setTime(LUN_1730)
    await runCaptchaPendingCheck(new Date())
    assert.equal(statusCalls().length, 1, "debe consultar el estado del proveedor")
    assert.equal(slackPosts().length, 1, "debe postear el aviso")
    assert.match(String(slackPosts()[0].text), /20/)
    const db = await testDb()
    const messages = await db.execute("SELECT COUNT(*) AS n FROM captcha_bot_messages WHERE kind = 'pending'")
    assert.equal(Number(messages.rows[0].n), 1, "el mensaje queda en el historial")
    const config = await db.execute("SELECT pending_above FROM captcha_bot_config WHERE id = 'singleton'")
    assert.equal(Number(config.rows[0].pending_above), 1, "el estado edge-trigger queda persistido")
  })

  it("feriado dentro de ventana: avisa igual (el skip de feriados es sólo del ranking)", async () => {
    mock.timers.setTime(FERIADO_1730)
    const db = await testDb()
    await db.execute(
      `INSERT INTO holidays (date, name, type, source)
       VALUES ('2026-10-12', 'Día del Respeto a la Diversidad Cultural', 'trasladable', 'fallback')`,
    )
    await db.execute(
      `INSERT INTO captcha_sync_state (art_date, session_cookie_0, session_cookie_1, updated_at)
       VALUES ('2026-10-12', 'cookie-0', 'cookie-1', '2026-10-12T03:00:00.000Z')`,
    )
    await runCaptchaPendingCheck(new Date())
    assert.equal(statusCalls().length, 1, "en feriado igual consulta el estado del proveedor")
    assert.equal(slackPosts().length, 1, "y postea el aviso de pendientes")
  })

  it("la ventana cierra durante el fetch (17:35:50 → 17:36:10): no postea", async () => {
    mock.timers.setTime(LUN_173550)
    const base = globalThis.fetch
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      const response = await base(url as string, init)
      if (String(url).includes("/api/turker/status")) mock.timers.setTime(LUN_173610)
      return response
    }) as typeof fetch
    await runCaptchaPendingCheck(new Date())
    assert.equal(statusCalls().length, 1, "el chequeo empezó dentro de ventana: consultó")
    assert.equal(slackPosts().length, 0, "la ventana ya cerró al momento del post")
  })
})
