/**
 * Pusher HTTP API trigger (server-only) — pin del contrato de firma.
 *
 * Regresión que esto cubre: un bug de orden/encoding en la query string o de
 * la cadena firmada rompe TODOS los pushes de `board-state` en silencio
 * (`publishBoardState` es best-effort y nunca lanza). Acá se fija la query
 * string EXACTA y la firma HMAC-SHA256 — calculada de forma independiente en
 * el test — para detectar cualquier deriva.
 */
import { createHash, createHmac } from "node:crypto"
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  buildSoketiPublishRequest,
  publishBoardState,
} from "@/lib/realtime/soketi-publish"

const APP_ID = "guardias-app"
const KEY = "test-key"
const SECRET = "test-secret"
const HOST = "ws.example.com"
const TIMESTAMP = 1700000000
const BOARD_DATA = JSON.stringify({
  revision: 7,
  payload: { rows: [{ sab: "p:ana", dom: null }], onDuty: [] },
})

const FIXED = {
  appId: APP_ID,
  key: KEY,
  secret: SECRET,
  host: HOST,
  port: 443,
  secure: true,
  timestamp: TIMESTAMP,
  event: "board-state",
  channel: "presence-guardias-general",
  data: BOARD_DATA,
}

describe("buildSoketiPublishRequest", () => {
  it("fija body, queryString y firma con la semántica exacta de Pusher", () => {
    const request = buildSoketiPublishRequest(FIXED)

    const path = `/apps/${APP_ID}/events`
    // Body: JSON con las claves en el orden {name, channel, data}.
    const expectedBody = JSON.stringify({
      name: "board-state",
      channel: "presence-guardias-general",
      data: BOARD_DATA,
    })
    assert.equal(request.body, expectedBody)

    // Comprobación independiente del MD5 del body.
    const bodyMd5 = createHash("md5").update(expectedBody).digest("hex")
    // Pusher qs.stringify: params ordenados alfabéticamente por clave.
    const expectedQuery =
      `auth_key=${KEY}` +
      `&auth_timestamp=${TIMESTAMP}` +
      `&auth_version=1.0` +
      `&body_md5=${bodyMd5}`
    assert.equal(request.queryString, expectedQuery)

    // Comprobación independiente de la firma (no usa el código bajo test).
    const expectedSignature = createHmac("sha256", SECRET)
      .update(`POST\n${path}\n${expectedQuery}`)
      .digest("hex")
    assert.equal(request.signature, expectedSignature)

    assert.equal(
      request.url,
      `https://${HOST}:443${path}?${expectedQuery}&auth_signature=${expectedSignature}`,
    )
  })

  it("usa http y el puerto indicado cuando secure=false", () => {
    const request = buildSoketiPublishRequest({
      ...FIXED,
      port: 6001,
      secure: false,
    })
    assert.ok(
      request.url.startsWith(`http://${HOST}:6001/apps/${APP_ID}/events?`),
    )
    assert.ok(request.url.endsWith(`&auth_signature=${request.signature}`))
  })
})

/** Stub de fetch que registra la llamada; restaura env al salir. */
async function withEnv(
  env: Record<string, string | undefined>,
  fetchImpl: typeof fetch,
  run: () => Promise<void>,
): Promise<void> {
  const originalFetch = globalThis.fetch
  const keys = [
    "GUARDEN_REALTIME_KEY",
    "GUARDEN_REALTIME_SECRET",
    "GUARDEN_REALTIME_HOST",
    "GUARDEN_REALTIME_PORT",
    "GUARDEN_REALTIME_SECURE",
    "GUARDEN_REALTIME_APP_ID",
  ] as const
  const original: Record<string, string | undefined> = {}
  for (const key of keys) original[key] = process.env[key]

  globalThis.fetch = fetchImpl
  for (const key of keys) {
    const value = env[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  try {
    await run()
  } finally {
    globalThis.fetch = originalFetch
    for (const key of keys) {
      const value = original[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}

const sample = { revision: 3, payload: { rows: [], onDuty: [] } }

describe("publishBoardState", () => {
  it("sin envs de Soketi devuelve false y NO toca fetch (degradación a polling)", async () => {
    let fetchCalled = false
    await withEnv(
      {},
      (async () => {
        fetchCalled = true
        return new Response("{}", { status: 200 })
      }) as typeof fetch,
      async () => {
        const ok = await publishBoardState(sample)
        assert.equal(ok, false)
        assert.equal(fetchCalled, false)
      },
    )
  })

  it("con respuesta OK devuelve true y postea el contrato correcto", async () => {
    let capturedUrl = ""
    let capturedInit: RequestInit | undefined
    await withEnv(
      {
        GUARDEN_REALTIME_KEY: KEY,
        GUARDEN_REALTIME_SECRET: SECRET,
        GUARDEN_REALTIME_HOST: HOST,
        GUARDEN_REALTIME_PORT: "443",
        GUARDEN_REALTIME_SECURE: "1",
        GUARDEN_REALTIME_APP_ID: APP_ID,
      },
      (async (url: unknown, init?: unknown) => {
        capturedUrl = String(url)
        capturedInit = init as RequestInit
        return new Response("{}", { status: 200 })
      }) as typeof fetch,
      async () => {
        const ok = await publishBoardState(sample)
        assert.equal(ok, true)
        assert.equal(capturedInit?.method, "POST")
        assert.ok(capturedUrl.startsWith(`https://${HOST}:443/apps/${APP_ID}/events?`))
        const parsed = JSON.parse(String(capturedInit?.body)) as {
          name: string
          channel: string
          data: string
        }
        assert.equal(parsed.name, "board-state")
        assert.equal(parsed.channel, "presence-guardias-general")
        assert.deepEqual(JSON.parse(parsed.data), sample)
      },
    )
  })

  it("ante un error de red devuelve false y NUNCA lanza", async () => {
    await withEnv(
      {
        GUARDEN_REALTIME_KEY: KEY,
        GUARDEN_REALTIME_SECRET: SECRET,
        GUARDEN_REALTIME_HOST: HOST,
      },
      (async () => {
        throw new Error("network down")
      }) as typeof fetch,
      async () => {
        const ok = await publishBoardState(sample)
        assert.equal(ok, false)
      },
    )
  })
})
