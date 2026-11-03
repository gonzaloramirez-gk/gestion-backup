/**
 * Env contract for the Postgres client (lib/db/env.ts): the optional statement
 * timeout must be opt-in, `0` must mean "disabled", and a typo must throw
 * instead of silently leaving a runaway query unbounded.
 */
import { afterEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { getStatementTimeoutMs } from "@/lib/db/env"

const KEY = "SUPABASE_DB_STATEMENT_TIMEOUT_MS"
const saved = process.env[KEY]

afterEach(() => {
  if (saved === undefined) delete process.env[KEY]
  else process.env[KEY] = saved
})

describe("getStatementTimeoutMs — opt-in, y un typo no pasa en silencio", () => {
  it("sin variable devuelve null (sin timeout, el default de Postgres)", () => {
    delete process.env[KEY]
    assert.equal(getStatementTimeoutMs(), null)
  })

  it("0 significa explícitamente deshabilitado", () => {
    process.env[KEY] = "0"
    assert.equal(getStatementTimeoutMs(), null)
  })

  it("un entero positivo se devuelve tal cual", () => {
    process.env[KEY] = "30000"
    assert.equal(getStatementTimeoutMs(), 30000)
  })

  it("un valor inválido lanza en vez de degradar", () => {
    for (const bad of ["-1", "abc", "1.5"]) {
      process.env[KEY] = bad
      assert.throws(() => getStatementTimeoutMs(), /SUPABASE_DB_STATEMENT_TIMEOUT_MS/)
    }
  })
})
