/**
 * Env contract for the Postgres client (lib/db/env.ts): the optional statement
 * timeout must be opt-in, `0` must mean "disabled", and a typo must throw
 * instead of silently leaving a runaway query unbounded.
 */
import { afterEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { getMaxPoolConnections, getStatementTimeoutMs, isServerlessRuntime } from "@/lib/db/env"

const KEY = "SUPABASE_DB_STATEMENT_TIMEOUT_MS"
const saved = process.env[KEY]
const POOL_KEY = "SUPABASE_DB_MAX_CONNECTIONS"
const savedPool = process.env[POOL_KEY]
const savedVercel = process.env.VERCEL
const savedLambda = process.env.AWS_LAMBDA_FUNCTION_NAME

afterEach(() => {
  if (saved === undefined) delete process.env[KEY]
  else process.env[KEY] = saved
  if (savedPool === undefined) delete process.env[POOL_KEY]
  else process.env[POOL_KEY] = savedPool
  if (savedVercel === undefined) delete process.env.VERCEL
  else process.env.VERCEL = savedVercel
  if (savedLambda === undefined) delete process.env.AWS_LAMBDA_FUNCTION_NAME
  else process.env.AWS_LAMBDA_FUNCTION_NAME = savedLambda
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

describe("getMaxPoolConnections — el techo depende del runtime", () => {
  it("sin señales de serverless usa 5 (proceso long-lived)", () => {
    delete process.env.VERCEL
    delete process.env.AWS_LAMBDA_FUNCTION_NAME
    delete process.env[POOL_KEY]
    assert.equal(isServerlessRuntime(), false)
    assert.equal(getMaxPoolConnections(), 5)
  })

  it("en Vercel usa 1: cada instancia no debe multiplicar clientes del pooler", () => {
    process.env.VERCEL = "1"
    delete process.env.AWS_LAMBDA_FUNCTION_NAME
    delete process.env[POOL_KEY]
    assert.equal(isServerlessRuntime(), true)
    assert.equal(getMaxPoolConnections(), 1)
  })

  it("en Lambda usa 1", () => {
    delete process.env.VERCEL
    process.env.AWS_LAMBDA_FUNCTION_NAME = "tracker"
    delete process.env[POOL_KEY]
    assert.equal(getMaxPoolConnections(), 1)
  })

  it("SUPABASE_DB_MAX_CONNECTIONS explícito gana en cualquier runtime", () => {
    process.env.VERCEL = "1"
    process.env[POOL_KEY] = "3"
    assert.equal(getMaxPoolConnections(), 3)
    process.env.VERCEL = ""
    assert.equal(getMaxPoolConnections(), 3)
  })

  it("un valor inválido lanza en vez de degradar", () => {
    for (const bad of ["0", "-1", "abc", "1.5"]) {
      process.env[POOL_KEY] = bad
      assert.throws(() => getMaxPoolConnections(), /SUPABASE_DB_MAX_CONNECTIONS/)
    }
  })
})
