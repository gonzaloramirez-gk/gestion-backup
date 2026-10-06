import assert from "node:assert/strict"
import { afterEach, beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { clearReadCache, withReadCache } from "@/lib/db/read-cache"
import { captureReadOnlyRequest, withReadOnlyRequest, withRequestRead } from "@/lib/db/read-request"
import { mutate } from "@/lib/db/query"
import { getDataVersion, getSyncStatus } from "@/lib/db/repos/tasks"
import { resetDb, testDb } from "./helpers/db"

let db: Client
let sqlCalls: string[]

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  clearReadCache()
  process.env.READ_CACHE_TTL_MS = "60000"
  sqlCalls = []
  const execute = db.execute.bind(db)
  db.execute = (statement) => {
    sqlCalls.push(typeof statement === "string" ? statement : statement.sql)
    return execute(statement)
  }
})

afterEach(() => {
  process.env.READ_CACHE_TTL_MS = "0"
  clearReadCache()
})

describe("request read watermark and existing TTL cache", () => {
  it("getDataVersion uses one minimal query and preserves getSyncStatus format", async () => {
    const version = await getDataVersion()
    assert.equal(sqlCalls.length, 1)
    assert.ok(!sqlCalls[0].includes("last_synced_at"))
    assert.equal(version, (await getSyncStatus()).dataVersion)
  })

  it("shares concurrent watermark checks only inside one request", async () => {
    await withReadOnlyRequest(async () => {
      const values = await Promise.all([getDataVersion(), getDataVersion(), getDataVersion()])
      assert.equal(new Set(values).size, 1)
      assert.equal(sqlCalls.length, 1)
    })
    await withReadOnlyRequest(getDataVersion)
    await getDataVersion()
    await getDataVersion()
    assert.equal(sqlCalls.length, 4, "new scopes and unscoped reads are fresh")
  })

  it("binds deferred reads to their own request without sharing between requests", async () => {
    const deferred = await withReadOnlyRequest(async () => {
      await getDataVersion()
      return captureReadOnlyRequest()
    })
    const otherRequest = await withReadOnlyRequest(async () => captureReadOnlyRequest())
    await Promise.all([deferred.run(getDataVersion), deferred.run(getDataVersion), otherRequest.run(getDataVersion)])
    assert.equal(sqlCalls.length, 2, "deferred callbacks reuse only the originating scope")
    const unscoped = captureReadOnlyRequest()
    await unscoped.run(getDataVersion)
    await unscoped.run(getDataVersion)
    assert.equal(sqlCalls.length, 4, "unscoped callbacks cannot share across invocations")
  })

  it("a TTL hit avoids the loader while checks share the request watermark", async () => {
    let loads = 0
    const read = () => withReadCache("request-test", ["a"], async () => ++loads)
    await withReadOnlyRequest(async () => {
      assert.equal(await read(), 1)
      assert.equal(await read(), 1)
      assert.equal(sqlCalls.length, 1)
    })
    assert.equal(await read(), 1)
    assert.equal(sqlCalls.length, 2, "cross-request hit still validates its version")
    assert.equal(loads, 1)
  })

  it("TTL zero bypasses both cache storage and version validation", async () => {
    process.env.READ_CACHE_TTL_MS = "0"
    let loads = 0
    await withReadOnlyRequest(async () => {
      const read = () => withReadCache("ttl-zero", [], async () => ++loads)
      assert.equal(await read(), 1)
      assert.equal(await read(), 2)
    })
    assert.equal(sqlCalls.length, 0)
  })

  it("local mutations advance the request generation and invalidate TTL values", async () => {
    let loads = 0
    await withReadOnlyRequest(async () => {
      const read = () => withReadCache("local-write", [], async () => ++loads)
      assert.equal(await read(), 1)
      // Safety net for regular writes. Operational writes/sync jobs must never
      // be wrapped in the read-only render scope.
      await mutate("UPDATE tasks SET sheet_content_version = sheet_content_version + 1")
      assert.equal(await read(), 2)
    })
    assert.equal(sqlCalls.filter((sql) => sql.startsWith("SELECT")).length, 2)
  })

  it("does not retain rejected request promises or loader errors", async () => {
    await withReadOnlyRequest(async () => {
      await assert.rejects(withRequestRead("failure", async () => { throw new Error("failed") }))
      assert.equal(await withRequestRead("failure", async () => "recovered"), "recovered")
      await assert.rejects(withReadCache("failed-loader", [], async () => { throw new Error("failed") }))
      assert.equal(await withReadCache("failed-loader", [], async () => "recovered"), "recovered")
    })
  })

  it("version lookup failures bypass the TTL cache and can recover", async () => {
    const execute = db.execute.bind(db)
    let fail = true
    db.execute = (statement) => {
      if (fail) {
        fail = false
        return Promise.reject(new Error("version unavailable"))
      }
      return execute(statement)
    }
    let loads = 0
    await withReadOnlyRequest(async () => {
      const read = () => withReadCache("version-failure", [], async () => ++loads)
      assert.equal(await read(), 1, "failed validation falls back without storing")
      assert.equal(await read(), 2)
      assert.equal(await read(), 2)
    })
  })

  it("expires at the original TTL and notices external writes in the next request", async (t) => {
    await db.execute("INSERT INTO tasks (id, created_by, title, created_at) SELECT 'request-task', id, 'T1', '2026-10-05T12:00:00Z' FROM users LIMIT 1")
    let now = 1000
    t.mock.method(Date, "now", () => now)
    process.env.READ_CACHE_TTL_MS = "10"
    let loads = 0
    const read = () => withReadCache("expiry", [], async () => ++loads)
    assert.equal(await withReadOnlyRequest(read), 1)
    now = 1009
    assert.equal(await withReadOnlyRequest(read), 1)
    now = 1010
    assert.equal(await withReadOnlyRequest(read), 2)
    const before = await getDataVersion()
    // Direct DB write models another process: no local write-version bump.
    await db.execute("UPDATE tasks SET sheet_content_version = sheet_content_version + 1 WHERE id = 'request-task'")
    assert.notEqual(await getDataVersion(), before)
    assert.equal(await withReadOnlyRequest(read), 3)
  })
})
