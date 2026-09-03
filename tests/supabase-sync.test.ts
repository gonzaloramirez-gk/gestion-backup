/**
 * Sync Supabase (lib/services/supabase-sync.ts) — SIN red: fetch inyectado.
 *
 * Patrón tests/seguimiento-matching.test.ts (node:test + temp-file libsql
 * por test vía tests/helpers/db.ts). El env se lee en cada llamada, así que
 * los tests lo mutan y lo restauran.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { listDeliveriesByDate, listInitiatives, upsertInitiative } from "@/lib/db/repos/initiatives"
import { isValidSchemaId, SUPABASE_RPC_FUNCTION, syncAllInitiatives, syncInitiativeDeliveries } from "@/lib/services/supabase-sync"
import { resetDb, testDb } from "./helpers/db"

const SCHEMA_A = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"
const SCHEMA_B = "7a31c882-1b4e-4d2a-9e55-03c17f6a21dd"

/** Fila real de la RPC (forma validada del ejemplo del pedido). */
const REAL_ROW = {
  event_id: 132331,
  schema_id: SCHEMA_A,
  initiative_name: "Search 1P Legacy",
  task_id: "2ad973a0-aaaa-4b1e-9c00-0000000000a1",
  source_row_id: null,
  task_type: "SEARCH",
  user_id: "184b68d5-0000-4000-8000-0000000000a1",
  user_full_name: "Juan Patricio Muñoz",
  username: "juan.munoz",
  submitted_at: "2026-09-03 16:08:48.729734+00",
  submitted_date: "2026-09-03",
  duration_seconds: "246.586120",
  attempt_number: 1,
  team_owner: "CI - 1P",
  initiative_bu: "1P",
  track: "Priority",
  activity: "regular_search",
}

function mockFetch(
  handler: (schemaId: string) => { ok: boolean; status: number; payload: unknown },
): typeof fetch {
  return (async (_url: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: unknown })?.body ?? "{}")) as {
      p_schema_id: string
    }
    const { ok, status, payload } = handler(body.p_schema_id)
    return {
      ok,
      status,
      json: async () => payload,
      text: async () => (typeof payload === "string" ? payload : JSON.stringify(payload)),
    } as unknown as Response
  }) as typeof fetch
}

const okFetch = (rows: unknown[]): typeof fetch =>
  mockFetch(() => ({ ok: true, status: 200, payload: rows }))

beforeEach(async () => {
  await resetDb()
  await testDb()
  process.env.SUPABASE_URL = "https://xxx.supabase.co"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key"
})

describe("syncInitiativeDeliveries — mapea la fila real y hace upsert", () => {
  it("upsertea catálogo + delivery (art_date derivada, duration REAL)", async () => {
    const result = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn: okFetch([REAL_ROW]) })
    assert.deepEqual(result, {
      schemaId: SCHEMA_A,
      name: "Search 1P Legacy",
      fetched: 1,
      upserted: 1,
      skipped: 0,
    })

    const db = await testDb()
    const initiatives = await db.execute("SELECT schema_id, name, team_owner, bu, track FROM initiatives")
    assert.equal(initiatives.rows.length, 1)
    assert.deepEqual(initiatives.rows[0], {
      schema_id: SCHEMA_A,
      name: "Search 1P Legacy",
      team_owner: "CI - 1P",
      bu: "1P",
      track: "Priority",
    })

    const deliveries = await db.execute(
      "SELECT event_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number FROM initiative_deliveries",
    )
    assert.equal(deliveries.rows.length, 1)
    const row = deliveries.rows[0] as unknown as Record<string, unknown>
    assert.equal(row.event_id, 132331)
    assert.equal(row.rpc_username, "juan.munoz")
    assert.equal(row.rpc_full_name, "Juan Patricio Muñoz")
    assert.equal(row.submitted_at, "2026-09-03 16:08:48.729734+00")
    // submitted_date de la RPC se ignora: art_date deriva de submitted_at
    // (16:08 UTC = 13:08 ART → 2026-09-03).
    assert.equal(row.art_date, "2026-09-03")
    assert.ok(Math.abs((row.duration_seconds as number) - 246.58612) < 1e-9)
    assert.equal(row.attempt_number, 1)
  })

  it("es idempotente: segunda corrida no duplica (upserted=0)", async () => {
    const fetchFn = okFetch([REAL_ROW])
    const first = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn })
    assert.equal(first.upserted, 1)
    const second = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn })
    assert.deepEqual(second, {
      schemaId: SCHEMA_A,
      name: "Search 1P Legacy",
      fetched: 1,
      upserted: 0,
      skipped: 0,
    })
    const db = await testDb()
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 1)
  })

  it("batch idempotente con varias filas: re-sync no duplica (upserted=0 la 2da)", async () => {
    const rows = [0, 1, 2].map((i) => ({ ...REAL_ROW, event_id: 200001 + i }))
    const fetchFn = okFetch(rows)
    const first = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn })
    assert.deepEqual([first.fetched, first.upserted, first.skipped], [3, 3, 0])
    const second = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [3, 0, 0])
    const db = await testDb()
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 3)
  })

  it("submitted_at inválido no se persiste (skip contabilizado)", async () => {
    const badRow = { ...REAL_ROW, event_id: 999001, submitted_at: "no-es-fecha" }
    const result = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn: okFetch([REAL_ROW, badRow]) })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [2, 1, 1])
    const db = await testDb()
    const rows = await db.execute("SELECT event_id, submitted_at FROM initiative_deliveries ORDER BY event_id")
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { event_id: number }).event_id),
      [132331],
    )
    // El skip se repite en cada corrida (no queda marca): re-sync igual barato.
    const second = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn: okFetch([REAL_ROW, badRow]) })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [2, 0, 1])
  })

  it("uuid inválido → error", async () => {
    await assert.rejects(syncInitiativeDeliveries("no-es-uuid", { fetchFn: okFetch([]) }), /uuid válido/)
    await assert.rejects(syncInitiativeDeliveries("", { fetchFn: okFetch([]) }), /uuid válido/)
  })

  it("uuid estricta 8-4-4-4-12: sin guiones o con basura → inválido", async () => {
    assert.equal(isValidSchemaId(SCHEMA_A), true)
    assert.equal(isValidSchemaId(`  ${SCHEMA_A}  `), true)
    // 32 hex sin guiones (36 chars pero sin forma uuid) → inválido.
    assert.equal(isValidSchemaId("5d92f441f9fd48ecb68122b04b98cbf9"), false)
    assert.equal(isValidSchemaId("zzzzzzzz-zzzz-zzzz-zzzz-zzzzzzzzzzzz"), false)
    assert.equal(isValidSchemaId("5d92f441-f9fd-48ec-b681-22b04b98cbf"), false)
    assert.equal(isValidSchemaId("5d92f441-f9fd-48ec-b681-22b04b98cbf99"), false)
    await assert.rejects(
      syncInitiativeDeliveries("5d92f441f9fd48ecb68122b04b98cbf9", { fetchFn: okFetch([]) }),
      /uuid válido/,
    )
  })

  it("env faltantes → error claro en español", async () => {
    delete process.env.SUPABASE_URL
    delete process.env.SUPABASE_SERVICE_ROLE_KEY
    try {
      await assert.rejects(
        syncInitiativeDeliveries(SCHEMA_A, { fetchFn: okFetch([]) }),
        /Falta configurar SUPABASE_URL \/ SUPABASE_SERVICE_ROLE_KEY en \.env\.local/,
      )
    } finally {
      process.env.SUPABASE_URL = "https://xxx.supabase.co"
      process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key"
    }
  })

  it("response.ok=false → genérico con status, sin fragmento de Supabase al cliente", async () => {
    const fetchFn = mockFetch(() => ({ ok: false, status: 500, payload: "detalle secreto de supabase" }))
    const error = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn }).then(
      () => assert.fail("debería haber fallado"),
      (e: unknown) => e as Error,
    )
    assert.equal(error.message, "Supabase devolvió 500 al sincronizar")
    assert.ok(!error.message.includes("detalle secreto"), "el body de Supabase no llega al cliente")
  })

  it("error de red → error en español", async () => {
    const fetchFn = (async () => {
      throw new Error("fetch failed")
    }) as typeof fetch
    await assert.rejects(syncInitiativeDeliveries(SCHEMA_A, { fetchFn }), /No se pudo contactar a Supabase/)
  })
})

describe("syncAllInitiatives — secuencial, no aborta ante una falla", () => {
  it("con 2 registradas donde una falla → reporta ambas sin abortar", async () => {
    await upsertInitiative({ schemaId: SCHEMA_A, name: "Search 1P Legacy" })
    await upsertInitiative({ schemaId: SCHEMA_B, name: "Catalog 3P Fresh" })
    const fetchFn = mockFetch((schemaId) =>
      schemaId === SCHEMA_A
        ? { ok: true, status: 200, payload: [REAL_ROW] }
        : { ok: false, status: 500, payload: "boom" },
    )

    const outcomes = await syncAllInitiatives({ fetchFn })
    assert.equal(outcomes.length, 2)
    // listInitiatives ordena por nombre: no asumir orden posicional.
    const bySchema = new Map(outcomes.map((o) => [o.schemaId, o]))
    const okOutcome = bySchema.get(SCHEMA_A)
    const failOutcome = bySchema.get(SCHEMA_B)
    assert.equal(okOutcome?.ok, true)
    assert.equal(failOutcome?.ok, false)
    if (okOutcome?.ok) assert.equal(okOutcome.fetched, 1)
    if (failOutcome && !failOutcome.ok) {
      assert.match(failOutcome.error, /500/)
    } else {
      assert.fail("SCHEMA_B debería haber fallado")
    }
    // La que anduvo igual persistió.
    const db = await testDb()
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 1)
  })

  it("sin registradas → lista vacía", async () => {
    assert.deepEqual(await syncAllInitiatives({ fetchFn: okFetch([]) }), [])
  })
})

describe("syncInitiativeDeliveries — event_id único POR INICIATIVA (PK compuesta)", () => {
  it("mismo event_id en dos iniciativas coexiste sin pisarse; re-sync idempotente", async () => {
    // El event_id de la RPC se repite entre iniciativas: misma PK numérica,
    // distinto schema → dos filas.
    const rowB = {
      ...REAL_ROW,
      schema_id: SCHEMA_B,
      initiative_name: "Catalog 3P Fresh",
      task_id: "9f31c882-0000-4d2a-9e55-0000000000b1",
      username: "ana.gomez",
      user_full_name: "Ana Gómez",
    }
    const fetchFn = mockFetch((schemaId) =>
      schemaId === SCHEMA_A
        ? { ok: true, status: 200, payload: [{ ...REAL_ROW }] }
        : { ok: true, status: 200, payload: [rowB] },
    )

    const firstA = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn })
    const firstB = await syncInitiativeDeliveries(SCHEMA_B, { fetchFn })
    assert.deepEqual([firstA.fetched, firstA.upserted, firstA.skipped], [1, 1, 0])
    assert.deepEqual([firstB.fetched, firstB.upserted, firstB.skipped], [1, 1, 0])

    const db = await testDb()
    const rows = await db.execute(
      "SELECT event_id, schema_id, task_id, rpc_username FROM initiative_deliveries ORDER BY schema_id",
    )
    assert.equal(rows.rows.length, 2)
    const bySchema = new Map(
      rows.rows.map((r) => {
        const row = r as unknown as { event_id: number; schema_id: string; task_id: string; rpc_username: string }
        return [row.schema_id, row]
      }),
    )
    // Ambas conservan el MISMO event_id con sus propios datos (sin pisarse).
    assert.equal(bySchema.get(SCHEMA_A)?.event_id, 132331)
    assert.equal(bySchema.get(SCHEMA_B)?.event_id, 132331)
    assert.equal(bySchema.get(SCHEMA_A)?.rpc_username, "juan.munoz")
    assert.equal(bySchema.get(SCHEMA_B)?.rpc_username, "ana.gomez")

    // Re-sync de ambas: idempotente (upserted=0) y sin duplicar.
    const secondA = await syncInitiativeDeliveries(SCHEMA_A, { fetchFn })
    const secondB = await syncInitiativeDeliveries(SCHEMA_B, { fetchFn })
    assert.deepEqual([secondA.fetched, secondA.upserted, secondA.skipped], [1, 0, 0])
    assert.deepEqual([secondB.fetched, secondB.upserted, secondB.skipped], [1, 0, 0])
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 2)
  })
})

describe("repo — filas planas para Client Components (tripwire)", () => {
  it("listInitiatives y listDeliveries devuelven objetos con prototipo Object (Next los serializa)", async () => {
    await syncInitiativeDeliveries(SCHEMA_A, { fetchFn: okFetch([REAL_ROW]) })
    const [initiatives, deliveries] = await Promise.all([
      listInitiatives(),
      listDeliveriesByDate("2026-09-03"),
    ])
    assert.equal(initiatives.length, 1)
    assert.equal(deliveries.length, 1)
    for (const row of [...initiatives, ...deliveries]) {
      assert.equal(Object.getPrototypeOf(row), Object.prototype)
    }
    // Enteros como number: Next tampoco serializa BigInt.
    assert.equal(typeof deliveries[0].event_id, "number")
    assert.equal(typeof deliveries[0].attempt_number, "number")
    assert.equal(typeof deliveries[0].duration_seconds, "number")
  })
})

describe("restricción crítica — solo get_initiative_task_times", () => {
  it("todo fetch del sync va a la única RPC permitida (tripwire)", async () => {
    const urls: string[] = []
    const recording: typeof fetch = (async (url: unknown, init?: unknown) => {
      urls.push(String(url))
      return mockFetch(() => ({ ok: true, status: 200, payload: [] }))(url as string, init as RequestInit)
    }) as typeof fetch
    // Cubre ambos caminos: sync puntual y sync de todas las registradas.
    await syncInitiativeDeliveries(SCHEMA_A, { fetchFn: recording })
    await upsertInitiative({ schemaId: SCHEMA_B, name: "Otra" })
    await syncAllInitiatives({ fetchFn: recording })

    assert.ok(urls.length > 0, "el sync debe hacer al menos un fetch")
    const expected = `https://xxx.supabase.co/rest/v1/rpc/${SUPABASE_RPC_FUNCTION}`
    assert.equal(SUPABASE_RPC_FUNCTION, "get_initiative_task_times")
    for (const url of urls) {
      assert.equal(url, expected)
    }
  })
})
