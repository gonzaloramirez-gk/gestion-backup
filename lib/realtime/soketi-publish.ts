/**
 * Server-side Pusher HTTP API trigger for the self-hosted Soketi on the VPS.
 *
 * Mirrors the hand-rolled style of `pusher-auth.ts` (node:crypto, no SDK):
 * the Pusher HTTP API is a signed POST whose query string carries
 * `auth_key` / `auth_timestamp` / `auth_version` / `body_md5`, signed with
 * HMAC-SHA256 over `POST\n{path}\n{queryString}`.
 *
 * `buildSoketiPublishRequest` is PURE (fixed inputs → fixed URL/body/signature)
 * so tests can pin the contract without network. `publishBoardState` is the
 * best-effort side effect: it NEVER throws and NEVER hangs (3s timeout).
 */
import { createHash, createHmac } from "node:crypto"

import { GUARDIAS_BOARD_EVENT, GUARDIAS_CHANNEL } from "./channels"

/** Pusher HTTP API payload: the event `data` travels as a JSON string. */
const PUBLISH_TIMEOUT_MS = 3000
const DEFAULT_APP_ID = "guardias-app"
const DEFAULT_PORT = 443

export type SoketiPublishRequest = {
  url: string
  body: string
  queryString: string
  signature: string
}

/**
 * Builds the signed Pusher-protocol POST for `/apps/{appId}/events`. Pure:
 * no env, no clock, no fetch — the caller supplies the timestamp.
 */
export function buildSoketiPublishRequest(input: {
  appId: string
  key: string
  secret: string
  host: string
  port: number
  secure: boolean
  timestamp: number
  event: string
  channel: string
  data: string
}): SoketiPublishRequest {
  const { appId, key, secret, host, port, secure, timestamp, event, channel, data } =
    input

  const path = `/apps/${appId}/events`
  const body = JSON.stringify({ name: event, channel, data })
  const bodyMd5 = createHash("md5").update(body).digest("hex")

  const params: Record<string, string> = {
    auth_key: key,
    auth_timestamp: String(timestamp),
    auth_version: "1.0",
    body_md5: bodyMd5,
  }
  // Pusher's `qs.stringify` semantics: params sorted alphabetically by key,
  // `k=v` joined with `&`, standard percent-encoding (space as %20).
  const queryString = Object.keys(params)
    .sort()
    .map((name) => `${encodeURIComponent(name)}=${encodeURIComponent(params[name])}`)
    .join("&")

  const stringToSign = `POST\n${path}\n${queryString}`
  const signature = createHmac("sha256", secret).update(stringToSign).digest("hex")

  const scheme = secure ? "https" : "http"
  const url = `${scheme}://${host}:${port}${path}?${queryString}&auth_signature=${signature}`
  return { url, body, queryString, signature }
}

/**
 * Publishes the authoritative board state (`{ revision, payload }`) to every
 * client subscribed to the guardias channel.
 *
 * Best-effort by design: without Soketi envs it is a silent no-op (the board
 * degrades to polling exactly as before), and any network/signing failure is
 * logged once and swallowed — a broadcast must never break a board mutation.
 */
export async function publishBoardState(input: {
  revision: number
  payload: unknown
}): Promise<boolean> {
  const key = process.env.GUARDEN_REALTIME_KEY
  const secret = process.env.GUARDEN_REALTIME_SECRET
  const host = process.env.GUARDEN_REALTIME_HOST
  // Sin envs de Soketi: no-op silencioso (degradación exacta a polling).
  if (!key || !secret || !host) return false

  try {
    const port = Number(process.env.GUARDEN_REALTIME_PORT ?? String(DEFAULT_PORT))
    const request = buildSoketiPublishRequest({
      appId: process.env.GUARDEN_REALTIME_APP_ID ?? DEFAULT_APP_ID,
      key,
      secret,
      host,
      port: Number.isFinite(port) && port > 0 ? port : DEFAULT_PORT,
      secure: process.env.GUARDEN_REALTIME_SECURE !== "0",
      timestamp: Math.floor(Date.now() / 1000),
      event: GUARDIAS_BOARD_EVENT,
      channel: GUARDIAS_CHANNEL,
      data: JSON.stringify({ revision: input.revision, payload: input.payload }),
    })

    const response = await fetch(request.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: request.body,
      signal: AbortSignal.timeout(PUBLISH_TIMEOUT_MS),
    })
    if (!response.ok) {
      console.error(`[guardias-realtime] publish falló: HTTP ${response.status}`)
      return false
    }
    return true
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    console.error(`[guardias-realtime] publish falló: ${detail}`)
    return false
  }
}
