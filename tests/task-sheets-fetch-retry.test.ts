/**
 * Retry del fetch de planillas — 3 intentos total con backoff + jitter.
 *
 * Cubre (sin tocar red ni DB: fetch/sleep/log inyectados):
 * - falla 2 veces (red) y luego ok → devuelve el CSV (3 calls, 2 sleeps).
 * - HTTP 429 y luego ok → devuelve el CSV (2 calls).
 * - HTTP 400 → NO reintenta (1 call, 0 sleeps).
 * - 500 siempre → agota los 3 intentos y propaga el último error.
 * - fallo en el body (post-ok) → NO reintenta (es parseo, no fetch).
 * - backoff exponencial con jitter acotado.
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  SHEET_FETCH_MAX_ATTEMPTS,
  fetchSheetCsv,
  isRetryableSheetFetchError,
  isRetryableSheetStatus,
  sheetFetchBackoffMs,
  type SheetFetchDeps,
} from "@/lib/services/task-sheets"

function harness(fetchFn: SheetFetchDeps["fetchFn"]) {
  const sleeps: number[] = []
  const logs: string[] = []
  const deps: SheetFetchDeps = {
    fetchFn,
    sleep: (ms: number) => {
      sleeps.push(ms)
      return Promise.resolve()
    },
    log: (message: string) => {
      logs.push(message)
    },
    random: () => 0,
  }
  return { deps, sleeps, logs }
}

function httpError(status: number): Error {
  const error = new Error(`No se pudo descargar la planilla (HTTP ${status}).`)
  ;(error as { status?: number }).status = status
  return error
}

describe("isRetryableSheetStatus", () => {
  it("429 y 5xx reintentan; 4xx no", () => {
    assert.equal(isRetryableSheetStatus(429), true)
    assert.equal(isRetryableSheetStatus(500), true)
    assert.equal(isRetryableSheetStatus(503), true)
    assert.equal(isRetryableSheetStatus(400), false)
    assert.equal(isRetryableSheetStatus(403), false)
    assert.equal(isRetryableSheetStatus(404), false)
  })
})

describe("isRetryableSheetFetchError", () => {
  it("red/timeout/abort reintentan; genéricos no", () => {
    assert.equal(isRetryableSheetFetchError(new TypeError("fetch failed")), true)
    const timeout = new Error("timeout")
    timeout.name = "TimeoutError"
    assert.equal(isRetryableSheetFetchError(timeout), true)
    const abort = new Error("aborted")
    abort.name = "AbortError"
    assert.equal(isRetryableSheetFetchError(abort), true)
    assert.equal(isRetryableSheetFetchError(httpError(503)), true)
    assert.equal(isRetryableSheetFetchError(httpError(400)), false)
    assert.equal(isRetryableSheetFetchError(new Error("parseo: columna faltante")), false)
  })
})

describe("sheetFetchBackoffMs", () => {
  it("exponencial con jitter acotado (random=0 → piso, random=1 → techo)", () => {
    assert.equal(sheetFetchBackoffMs(1, () => 0), 200)
    assert.equal(sheetFetchBackoffMs(1, () => 1), 400)
    assert.equal(sheetFetchBackoffMs(2, () => 0), 400)
    assert.equal(sheetFetchBackoffMs(2, () => 1), 800)
    assert.ok(sheetFetchBackoffMs(99, () => 1) <= 4000)
  })
})

describe("fetchSheetCsv — retry acotado al fetch", () => {
  it("falla 2 veces por red y luego ok → devuelve el CSV", async () => {
    let calls = 0
    const { deps, sleeps, logs } = harness(async () => {
      calls += 1
      if (calls < 3) throw new TypeError("fetch failed")
      return new Response("a,b\n1,2", { status: 200 })
    })
    const csv = await fetchSheetCsv("https://x", { taskId: "t1", taskTitle: "M6" }, deps)
    assert.equal(csv, "a,b\n1,2")
    assert.equal(calls, 3)
    assert.equal(sleeps.length, 2)
    assert.ok(sleeps[1] > sleeps[0])
    assert.equal(logs.length, 2)
    assert.match(logs[0], /M6.*t1.*intento 1\/3/)
  })

  it("HTTP 429 y luego ok → devuelve el CSV", async () => {
    let calls = 0
    const { deps, sleeps } = harness(async () => {
      calls += 1
      if (calls === 1) throw httpError(429)
      return new Response("ok", { status: 200 })
    })
    const csv = await fetchSheetCsv("https://x", undefined, deps)
    assert.equal(csv, "ok")
    assert.equal(calls, 2)
    assert.equal(sleeps.length, 1)
  })

  it("HTTP 400 → NO reintenta", async () => {
    let calls = 0
    const { deps, sleeps, logs } = harness(async () => {
      calls += 1
      throw httpError(400)
    })
    await assert.rejects(() => fetchSheetCsv("https://x", undefined, deps), /HTTP 400/)
    assert.equal(calls, 1)
    assert.equal(sleeps.length, 0)
    assert.match(logs[0], /sin reintento/)
  })

  it("500 siempre → agota los 3 intentos y propaga el último error", async () => {
    let calls = 0
    const { deps, sleeps, logs } = harness(async () => {
      calls += 1
      throw httpError(500)
    })
    await assert.rejects(() => fetchSheetCsv("https://x", undefined, deps), /HTTP 500/)
    assert.equal(calls, SHEET_FETCH_MAX_ATTEMPTS)
    assert.equal(sleeps.length, SHEET_FETCH_MAX_ATTEMPTS - 1)
    assert.equal(logs.length, SHEET_FETCH_MAX_ATTEMPTS)
  })

  it("fallo del body tras ok → NO reintenta (es parseo, no fetch)", async () => {
    let calls = 0
    const { deps, sleeps } = harness(async () => {
      calls += 1
      return { ok: true, text: () => Promise.reject(new Error("body roto")) } as Response
    })
    await assert.rejects(() => fetchSheetCsv("https://x", undefined, deps), /body roto/)
    assert.equal(calls, 1)
    assert.equal(sleeps.length, 0)
  })
})
