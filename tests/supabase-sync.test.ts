/**
 * Sync Supabase (lib/services/supabase-sync.ts) — SIN red: fetch inyectado.
 *
 * Patrón tests/seguimiento-matching.test.ts (node:test + temp-file libsql
 * por test vía tests/helpers/db.ts). El env se lee en cada llamada, así que
 * los tests lo mutan y lo restauran.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { PgDialect } from "drizzle-orm/pg-core"

import { TRACKER_SCHEMA_SQL } from "@/lib/db/env"
import { listDeliveriesByDate, listInitiatives, upsertInitiative } from "@/lib/db/repos/initiatives"
import {
  __resetSupabaseSyncWindowStateForTests,
  buildPlatformDeliveriesQuery,
  buildPlatformRpcQuery,
  buildSupabaseFullHistoryWindows,
  buildSupabaseSyncWindows,
  buildSupabaseTodayWindow,
  isValidSchemaId,
  resolvePlatformTransport,
  SUPABASE_RPC_FUNCTION,
  SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF,
  syncAllInitiatives,
  syncInitiativeDeliveries,
} from "@/lib/services/supabase-sync"
import { toArgDate, toArgHour } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

const SCHEMA_A = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"
const SCHEMA_B = "7a31c882-1b4e-4d2a-9e55-03c17f6a21dd"

/** Reloj fijo: el corte de fuente es 2026-10-28, as� que los tests viven despu�s. */
const NOW = new Date("2026-10-30T12:00:00Z")

/** Fila real de `get_task_times_from_schema` (forma validada 2026-10-27). */
const REAL_ROW = {
  status: "completed",
  assignee_id: "184b68d5-0000-4000-8000-0000000000a1",
  assignee_full_name: "Juan Patricio Muñoz",
  assignee_username: "juan.munoz",
  captured_at: "2026-10-30T16:04:42.143614+00:00",
  completed_at: "2026-10-30T16:08:48.729734+00:00",
  table_name: "iniciativas_search_1p_legacy",
  // Sólo lo usan los tests para forzar ids estables; la RPC real no lo trae.
  event_id: 132331,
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
  __resetSupabaseSyncWindowStateForTests()
  process.env.SUPABASE_URL = "https://xxx.supabase.co"
  process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key"
})

describe("syncInitiativeDeliveries — mapea la fila real y hace upsert", () => {
  it("upsertea la entrega y NO pisa el catálogo existente (la RPC no trae nombre)", async () => {
    await upsertInitiative({
      schemaId: SCHEMA_A,
      name: "Search 1P Legacy",
      teamOwner: "CI - 1P",
      bu: "1P",
      track: "Priority",
    })

    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([REAL_ROW]) })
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
      "SELECT event_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number, team_owner, track FROM initiative_deliveries",
    )
    assert.equal(deliveries.rows.length, 1)
    const row = deliveries.rows[0] as unknown as Record<string, unknown>
    assert.equal(row.event_id, 132331)
    assert.equal(row.rpc_username, "juan.munoz")
    assert.equal(row.rpc_full_name, "Juan Patricio Muñoz")
    // submitted_at = completed_at: la RPC nueva es una fila TAREA, no un evento.
    assert.equal(row.submitted_at, "2026-10-30T16:08:48.729734+00:00")
    // 16:08 UTC = 13:08 ART → 2026-10-30.
    assert.equal(row.art_date, "2026-10-30")
    // duration = completed_at − captured_at (span real de la tarea).
    // Tolerancia 1 ms: `new Date()` trunca la fracción a milisegundos.
    assert.ok(Math.abs((row.duration_seconds as number) - 246.58612) < 1e-3)
    assert.equal(row.attempt_number, 1)
    // La RPC nueva no expone dimensiones: quedan NULL, no se inventan.
    assert.equal(row.team_owner, null)
    assert.equal(row.track, null)
  })

  it("sin catálogo previo crea la iniciativa con table_name como fallback", async () => {
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([REAL_ROW]) })
    assert.equal(result.name, "iniciativas_search_1p_legacy")
    const db = await testDb()
    const initiatives = await db.execute("SELECT schema_id, name FROM initiatives")
    assert.deepEqual(initiatives.rows[0], {
      schema_id: SCHEMA_A,
      name: "iniciativas_search_1p_legacy",
    })
  })

  it("es idempotente: segunda corrida no duplica (upserted=0)", async () => {
    const fetchFn = okFetch([REAL_ROW])
    const first = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    assert.equal(first.upserted, 1)
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    assert.deepEqual(second, {
      schemaId: SCHEMA_A,
      name: "iniciativas_search_1p_legacy",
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
    const first = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    assert.deepEqual([first.fetched, first.upserted, first.skipped], [3, 3, 0])
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [3, 0, 0])
    const db = await testDb()
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 3)
  })

  it("completed_at inválido no se persiste (skip contabilizado)", async () => {
    const badRow = { ...REAL_ROW, event_id: 999001, completed_at: "no-es-fecha" }
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([REAL_ROW, badRow]) })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [2, 1, 1])
    const db = await testDb()
    const rows = await db.execute("SELECT event_id, submitted_at FROM initiative_deliveries ORDER BY event_id")
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { event_id: number }).event_id),
      [132331],
    )
    // El skip se repite en cada corrida (no queda marca): re-sync igual barato.
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([REAL_ROW, badRow]) })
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
        syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([]) }),
        /Falta configurar SUPABASE_URL \/ SUPABASE_SERVICE_ROLE_KEY en \.env\.local/,
      )
    } finally {
      process.env.SUPABASE_URL = "https://xxx.supabase.co"
      process.env.SUPABASE_SERVICE_ROLE_KEY = "test-service-role-key"
    }
  })

  it("response.ok=false → genérico con status, sin fragmento de Supabase al cliente", async () => {
    const fetchFn = mockFetch(() => ({ ok: false, status: 500, payload: "detalle secreto de supabase" }))
    const error = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn }).then(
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
    await assert.rejects(syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn }), /No se pudo contactar a Supabase/)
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

    const outcomes = await syncAllInitiatives({ now: NOW, fetchFn })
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
    assert.deepEqual(await syncAllInitiatives({ now: NOW, fetchFn: okFetch([]) }), [])
  })
})

describe("syncInitiativeDeliveries — event_id único POR INICIATIVA (PK compuesta)", () => {
  it("mismo event_id en dos iniciativas coexiste sin pisarse; re-sync idempotente", async () => {
    // El event_id de la RPC se repite entre iniciativas: misma PK numérica,
    // distinto schema → dos filas.
    const rowB = {
      ...REAL_ROW,
      assignee_username: "ana.gomez",
      assignee_full_name: "Ana Gómez",
    }
    const fetchFn = mockFetch((schemaId) =>
      schemaId === SCHEMA_A
        ? { ok: true, status: 200, payload: [{ ...REAL_ROW }] }
        : { ok: true, status: 200, payload: [rowB] },
    )

    const firstA = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    const firstB = await syncInitiativeDeliveries(SCHEMA_B, { now: NOW, fetchFn })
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
    const secondA = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    const secondB = await syncInitiativeDeliveries(SCHEMA_B, { now: NOW, fetchFn })
    assert.deepEqual([secondA.fetched, secondA.upserted, secondA.skipped], [1, 0, 0])
    assert.deepEqual([secondB.fetched, secondB.upserted, secondB.skipped], [1, 0, 0])
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 2)
  })
})

describe("RPC nueva — id sintético, estados y guard de cambio de fuente", () => {
  it("sin event_id: misma fila dos veces → mismo id (idempotente)", async () => {
    const noId: Record<string, unknown> = { ...REAL_ROW }
    delete noId.event_id
    const first = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([noId]) })
    assert.equal(first.upserted, 1)
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([noId]) })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [1, 0, 0])
    const db = await testDb()
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 1)
  })

  it("sin event_id: distinto completed_at → ids distintos", async () => {
    const a: Record<string, unknown> = { ...REAL_ROW }
    delete a.event_id
    const b = {
      ...a,
      captured_at: "2026-10-30T16:05:00.000000+00:00",
      completed_at: "2026-10-30T16:09:00.000000+00:00",
    }
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([a, b]) })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [2, 2, 0])
  })

  it("estados no entregados se descartan (sólo completed entra)", async () => {
    const underReview = { ...REAL_ROW, event_id: 500001, status: "under_review" }
    const approved = { ...REAL_ROW, event_id: 500002, status: "approved" }
    const completed = { ...REAL_ROW, event_id: 500003 }
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: okFetch([underReview, approved, completed]),
    })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [1, 1, 0])
  })

  it("filas anteriores al cambio de fuente se omiten (no duplican el histórico)", async () => {
    const beforeSwitch = { ...REAL_ROW, event_id: 600001, completed_at: "2026-10-27T12:00:00+00:00" }
    const afterSwitch = { ...REAL_ROW, event_id: 600002, completed_at: "2026-10-30T12:00:00+00:00" }
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: okFetch([beforeSwitch, afterSwitch]),
    })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [1, 1, 0])
    const db = await testDb()
    const rows = await db.execute("SELECT event_id FROM initiative_deliveries")
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { event_id: number }).event_id),
      [600002],
    )
  })
})

describe("repo — filas planas para Client Components (tripwire)", () => {
  it("listInitiatives y listDeliveries devuelven objetos con prototipo Object (Next los serializa)", async () => {
    await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([REAL_ROW]) })
    const [initiatives, deliveries] = await Promise.all([
      listInitiatives(),
      listDeliveriesByDate("2026-10-30"),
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

describe("restricción crítica — solo get_task_times_from_schema", () => {
  it("todo fetch del sync va a la única RPC permitida (tripwire)", async () => {
    const urls: string[] = []
    const recording: typeof fetch = (async (url: unknown, init?: unknown) => {
      urls.push(String(url))
      return mockFetch(() => ({ ok: true, status: 200, payload: [] }))(url as string, init as RequestInit)
    }) as typeof fetch
    // Cubre ambos caminos: sync puntual y sync de todas las registradas.
    await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: recording })
    await upsertInitiative({ schemaId: SCHEMA_B, name: "Otra" })
    await syncAllInitiatives({ now: NOW, fetchFn: recording })

    assert.ok(urls.length > 0, "el sync debe hacer al menos un fetch")
    const expected = `https://xxx.supabase.co/rest/v1/rpc/${SUPABASE_RPC_FUNCTION}`
    assert.equal(SUPABASE_RPC_FUNCTION, "get_task_times_from_schema")
    for (const url of urls) {
      assert.equal(url, expected)
    }
  })
})

describe("buildSupabaseSyncWindows — ART windows with 2h overlap", () => {
  it("weekday (Thu): yesterday + today, 07:00-18:00", () => {
    // 2026-10-30 12:00Z = Thu 09:00 ART; yesterday Wed 2026-10-29.
    const windows = buildSupabaseSyncWindows(new Date("2026-10-30T12:00:00Z"))
    assert.deepEqual(windows, [
      { date: "2026-10-29", startTime: "07:00:00", endTime: "18:00:00" },
      { date: "2026-10-30", startTime: "07:00:00", endTime: "18:00:00" },
    ])
  })

  it("weekend (Sun): yesterday Sat + today Sun, 07:00-13:00", () => {
    // 2026-09-06 15:00Z = Sun 12:00 ART; yesterday Sat 2026-09-05.
    const windows = buildSupabaseSyncWindows(new Date("2026-09-06T15:00:00Z"))
    assert.deepEqual(windows, [
      { date: "2026-09-05", startTime: "07:00:00", endTime: "13:00:00" },
      { date: "2026-09-06", startTime: "07:00:00", endTime: "13:00:00" },
    ])
  })

  it("mixed (Mon): yesterday Sun short window, today Mon full window", () => {
    // 2026-09-07 15:00Z = Mon 12:00 ART; yesterday Sun 2026-09-06.
    const windows = buildSupabaseSyncWindows(new Date("2026-09-07T15:00:00Z"))
    assert.deepEqual(windows, [
      { date: "2026-09-06", startTime: "07:00:00", endTime: "13:00:00" },
      { date: "2026-09-07", startTime: "07:00:00", endTime: "18:00:00" },
    ])
  })
})

describe("buildSupabaseTodayWindow — solo HOY (modo producción)", () => {
  it("weekday (Thu): only today, 07:00-18:00", () => {
    const windows = buildSupabaseTodayWindow(new Date("2026-10-30T12:00:00Z"))
    assert.deepEqual(windows, [{ date: "2026-10-30", startTime: "07:00:00", endTime: "18:00:00" }])
  })

  it("weekend (Sun): only today, 07:00-13:00", () => {
    const windows = buildSupabaseTodayWindow(new Date("2026-09-06T15:00:00Z"))
    assert.deepEqual(windows, [{ date: "2026-09-06", startTime: "07:00:00", endTime: "13:00:00" }])
  })
})

/** RPC body shape (full-new = 4 params con nulls; legacy full = only p_schema_id; windowed = plus ART filters). */
type RpcBody = {
  p_schema_id: string
  p_date?: string | null
  p_start_time?: string | null
  p_end_time?: string | null
}

function timeToMinutes(t: string): number {
  const [h, m = 0, s = 0] = t.split(":").map(Number)
  return h * 60 + m + s / 60
}

/**
 * Simulates the Supabase-side ART filtering: full history when the body is
 * legacy (no p_date key); window slice when p_date is concrete (ART date +
 * [start, end)). El sync NUNCA manda nulls (probe 2026-09-22: ciegan el
 * full), así que este helper solo distingue legacy vs concreto.
 */
function artFilteredFetch(history: typeof REAL_ROW[], bodies: RpcBody[]): typeof fetch {
  return (async (_url: unknown, init?: unknown) => {
    const body = JSON.parse(String((init as { body?: unknown })?.body ?? "{}")) as RpcBody
    bodies.push(body)
    let rows = history
    if (body.p_date != null) {
      rows = history.filter((row) => {
        if (toArgDate(row.completed_at) !== body.p_date) return false
        // Test rows land on :00 minutes, so hour precision is enough.
        const minutes = toArgHour(new Date(row.completed_at)) * 60
        return (
          minutes >= timeToMinutes(body.p_start_time ?? "00:00:00") &&
          minutes < timeToMinutes(body.p_end_time ?? "24:00:00")
        )
      })
    }
    return {
      ok: true,
      status: 200,
      json: async () => rows,
      text: async () => JSON.stringify(rows),
    } as unknown as Response
  }) as typeof fetch
}

describe("syncInitiativeDeliveries — windowed fetch with full fallback", () => {
  // Thu 2026-10-30 09:00 ART: windows are 2026-10-29 + 2026-10-30, 07:00-18:00.
  const OLD_ROW = {
    ...REAL_ROW,
    event_id: 100001,
    captured_at: "2026-10-28T09:59:00+00:00",
    completed_at: "2026-10-28T10:00:00+00:00",
  }
  const NEW_ROW = {
    ...REAL_ROW,
    event_id: 100002,
    captured_at: "2026-10-30T11:59:00+00:00",
    completed_at: "2026-10-30T12:00:00+00:00",
  }

  it("window overlap brings new rows without refetching history", async () => {
    const bodies: RpcBody[] = []
    const first = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([OLD_ROW], bodies),
      forceFull: true,
    })
    assert.deepEqual([first.fetched, first.upserted, first.skipped], [1, 1, 0])
    // Full-history por caminata: ventanas concretas día por día (09-03, 09-02
    // vacías; 09-01 trae OLD_ROW aunque esté fuera de ayer+hoy) + 7 vacías de
    // corte temprano. NUNCA nulls.
    assert.ok(bodies.length > 1, "la caminata hace un call por día")
    assert.ok(bodies.every((b) => typeof b.p_date === "string" && b.p_date !== null))
    assert.ok(bodies.some((b) => b.p_date === "2026-10-28"), "llega al dato viejo")
    assert.ok(!bodies.some((b) => b.p_date === null), "sin nulls ciegos")

    // Steady state: only the two windowed calls go out (no full body).
    bodies.length = 0
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([OLD_ROW, NEW_ROW], bodies),
    })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [1, 1, 0])
    assert.equal(bodies.length, 2)
    assert.deepEqual(
      bodies.map((b) => b.p_date),
      ["2026-10-29", "2026-10-30"],
    )
    for (const body of bodies) assert.equal(body.p_start_time, "07:00:00")

    const db = await testDb()
    const rows = await db.execute("SELECT event_id FROM initiative_deliveries ORDER BY event_id")
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { event_id: number }).event_id),
      [100001, 100002],
    )
  })

  it("falls back to full history when the RPC rejects the new params", async () => {
    // Servidor legacy-only (la firma nueva aún no existe): CUALQUIER body
    // con params nuevos → 404 PGRST202; el legacy (solo p_schema_id) → 200.
    const PGRST202 =
      "Searched for the function public.get_initiative_task_times " +
      "with parameter p_schema_id or with a single unnamed json/jsonb parameter, " +
      "but no matches were found"
    const bodies: RpcBody[] = []
    const unsupported: typeof fetch = (async (_url: unknown, init?: unknown) => {
      const body = JSON.parse(String((init as { body?: unknown })?.body ?? "{}")) as RpcBody
      bodies.push(body)
      if ("p_date" in body || "p_start_time" in body || "p_end_time" in body) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ code: "PGRST202", message: PGRST202 }),
          text: async () => PGRST202,
        } as unknown as Response
      }
      const rows = [REAL_ROW]
      return {
        ok: true,
        status: 200,
        json: async () => rows,
        text: async () => JSON.stringify(rows),
      } as unknown as Response
    }) as typeof fetch

    const first = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: unsupported, forceFull: true })
    assert.deepEqual([first.fetched, first.upserted, first.skipped], [1, 1, 0])
    // Full-caminata resiliente: primera ventana concreta → 404, después legacy.
    assert.equal(bodies.length, 2)
    assert.ok(typeof bodies[0].p_date === "string", "la caminata manda fecha concreta")
    assert.ok(!("p_date" in bodies[1]), "el fallback legacy manda solo p_schema_id")

    bodies.length = 0
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: unsupported })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [1, 0, 0])
    // Fail-fast: la primera ventana del steady (concreta) ya da 404 (1 call),
    // y la caminata cae al legacy en su primera ventana (1 concreta + 1 legacy).
    assert.equal(
      bodies.filter((b) => b.p_date != null).length,
      2,
    )
    assert.equal(
      bodies.filter((b) => b.p_date === null).length,
      0,
    )
    assert.equal(
      bodies.filter((b) => !("p_date" in b)).length,
      1,
    )
  })

  it("full sigue funcionando aunque la firma legacy haya desaparecido (PGRST202 de producción)", async () => {
    // Servidor new-only (reemplazo sin overload legacy — el incidente 19/19):
    // el body legacy → 404 PGRST202 real; nulls y ventanas concretas → 200.
    const PGRST202 =
      "Searched for the function public.get_initiative_task_times " +
      "with parameter p_schema_id or with a single unnamed json/jsonb parameter, " +
      "but no matches were found"
    const bodies: RpcBody[] = []
    const newOnly: typeof fetch = (async (_url: unknown, init?: unknown) => {
      const body = JSON.parse(String((init as { body?: unknown })?.body ?? "{}")) as RpcBody
      bodies.push(body)
      if (!("p_date" in body)) {
        return {
          ok: false,
          status: 404,
          json: async () => ({ code: "PGRST202", message: PGRST202 }),
          text: async () => PGRST202,
        } as unknown as Response
      }
      const rows = [REAL_ROW]
      return {
        ok: true,
        status: 200,
        json: async () => rows,
        text: async () => JSON.stringify(rows),
      } as unknown as Response
    }) as typeof fetch

    // forceFull (path de UI/backfill): caminata de ventanas concretas — cada
    // día devuelve [REAL_ROW] (mock sin filtro por fecha), así que no hay
    // corte temprano y llega hasta el cutoff; dedupe deja fetched=1.
    const full = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: newOnly, forceFull: true })
    assert.deepEqual([full.fetched, full.upserted, full.skipped], [1, 1, 0])
    assert.equal(bodies.length, buildSupabaseFullHistoryWindows(NOW).length)
    for (const body of bodies) assert.ok(typeof body.p_date === "string" && body.p_date !== null)
    assert.ok(bodies.every((b) => "p_date" in b))
    assert.ok(!bodies.some((b) => b.p_date === null), "sin nulls ciegos")

    // Steady-state windowed: 2 ventanas concretas, sin fallback a legacy.
    bodies.length = 0
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: newOnly })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [1, 0, 0])
    assert.equal(bodies.length, 2)
    for (const body of bodies) assert.ok(body.p_date != null)
    assert.ok(bodies.every((b) => "p_date" in b))
  })

  it("un 500 de la caminata NO dispara fallback a legacy (error histórico)", async () => {
    const bodies: RpcBody[] = []
    const broken: typeof fetch = (async (_url: unknown, init?: unknown) => {
      bodies.push(JSON.parse(String((init as { body?: unknown })?.body ?? "{}")) as RpcBody)
      return {
        ok: false,
        status: 500,
        json: async () => [],
        text: async () => "internal error",
      } as unknown as Response
    }) as typeof fetch
    const error = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: broken,
      forceFull: true,
    }).then(
      () => assert.fail("debería haber fallado"),
      (e: unknown) => e as Error,
    )
    assert.equal(error.message, "Supabase devolvió 500 al sincronizar")
    assert.equal(bodies.length, 1, "sin reintento con la otra firma ante un 500")
  })

  it("invalid completed_at is still skipped on the windowed path", async () => {
    const badRow = { ...REAL_ROW, event_id: 999003, completed_at: "no-es-fecha" }
    const goodRow = { ...REAL_ROW, event_id: 999002, completed_at: "2026-10-30T12:00:00+00:00" }
    await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn: okFetch([REAL_ROW]), forceFull: true })

    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: okFetch([goodRow, badRow]),
    })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [2, 1, 1])
    const db = await testDb()
    const rows = await db.execute("SELECT event_id FROM initiative_deliveries ORDER BY event_id")
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { event_id: number }).event_id),
      [132331, 999002],
    )
  })

  it("windowed re-sync stays idempotent (no duplicates across overlapping windows)", async () => {
    const fetchFn = okFetch([REAL_ROW])
    const first = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn, forceFull: true })
    assert.equal(first.upserted, 1)
    // The mock returns the same row for both windows: dedupe keeps fetched=1.
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [1, 0, 0])
    const third = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW, fetchFn })
    assert.deepEqual([third.fetched, third.upserted, third.skipped], [1, 0, 0])
    const db = await testDb()
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 1)
  })

  it("forceFull usa la caminata (multi-día, sin nulls) y es idempotente", async () => {
    const bodies: RpcBody[] = []
    await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([REAL_ROW], bodies),
      forceFull: true,
    })
    bodies.length = 0
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([REAL_ROW], bodies),
      forceFull: true,
    })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [1, 0, 0])
    // REAL_ROW es del 2026-10-30: 10-30, 10-29 y 10-28 (fecha del corte de fuente).
    assert.equal(bodies.length, 3)
    assert.ok(bodies.every((b) => typeof b.p_date === "string"))
    assert.ok(!bodies.some((b) => b.p_date === null), "sin nulls ciegos")
  })

  it("full-caminata trae histórico multi-día con una ventana por día", async () => {
    const dayMinus2 = { ...REAL_ROW, event_id: 300001, completed_at: "2026-10-28T12:00:00+00:00" }
    const dayMinus1 = { ...REAL_ROW, event_id: 300002, completed_at: "2026-10-29T12:00:00+00:00" }
    const today = { ...REAL_ROW, event_id: 300003, completed_at: "2026-10-30T12:00:00+00:00" }
    const bodies: RpcBody[] = []
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([dayMinus2, dayMinus1, today], bodies),
      forceFull: true,
    })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [3, 3, 0])
    // 3 días: 10-30, 10-29 y 10-28 (fecha del corte de fuente).
    assert.equal(bodies.length, 3)
    assert.deepEqual(
      bodies.slice(0, 3).map((b) => b.p_date),
      ["2026-10-30", "2026-10-29", "2026-10-28"],
    )
    for (const body of bodies) {
      assert.ok(typeof body.p_date === "string" && body.p_date !== null)
      assert.equal(body.p_start_time, "07:00:00")
    }
    const db = await testDb()
    const rows = await db.execute("SELECT event_id FROM initiative_deliveries ORDER BY event_id")
    assert.deepEqual(
      rows.rows.map((r) => (r as unknown as { event_id: number }).event_id),
      [300001, 300002, 300003],
    )
    // Re-caminata idempotente: mismo fetched, nada nuevo.
    bodies.length = 0
    const second = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([dayMinus2, dayMinus1, today], bodies),
      forceFull: true,
    })
    assert.deepEqual([second.fetched, second.upserted, second.skipped], [3, 0, 0])
    const count = await db.execute("SELECT COUNT(*) AS n FROM initiative_deliveries")
    assert.equal((count.rows[0] as unknown as { n: number }).n, 3)
  })

  it("corte temprano: tras 7 días vacíos deja de pedir (tope + N documentado)", async () => {
    const onlyToday = { ...REAL_ROW, event_id: 400001, completed_at: "2026-10-30T12:00:00+00:00" }
    const bodies: RpcBody[] = []
    const result = await syncInitiativeDeliveries(SCHEMA_A, { now: NOW,
      fetchFn: artFilteredFetch([onlyToday], bodies),
      forceFull: true,
      // Cutoff lejano a propósito: el corte de producción (2026-10-28) corta
      // antes, y lo que este test documenta es el corte por 7 días vacíos.
      historyCutoff: "2026-10-01",
    })
    assert.deepEqual([result.fetched, result.upserted, result.skipped], [1, 1, 0])
    assert.equal(bodies.length, 1 + SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF)
    assert.equal(SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF, 7)
    assert.ok((bodies.at(-1)?.p_date ?? "") < "2026-10-30", "retrocedio dias vacios y corto")
  })
})

describe("buildPlatformRpcQuery — el timestamp SQL es idéntico al de PostgREST", () => {
  it("compone UTC con microsegundos, recorta ceros finales y agrega +00:00", () => {
    const dialect = new PgDialect()
    const { sql: text } = dialect.sqlToQuery(
      buildPlatformRpcQuery({
        p_schema_id: SCHEMA_A,
        p_date: "2026-11-02",
        p_start_time: "08:00",
        p_end_time: "18:00",
      }),
    )
    // Invariante: si esto cambia, el hash de event_id cambia y el solape se
    // reinserta con ids nuevos (duplicados). No es un detalle de estilo.
    for (const column of ["captured_at", "completed_at"]) {
      assert.ok(
        text.includes(
          `regexp_replace(to_char(${column} at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US'),'\\.?0+$','') || '+00:00'`,
        ),
        `${column} debe recompensarse byte a byte como PostgREST`,
      )
    }
    assert.match(text, /from public\.get_task_times_from_schema\(/)
  })
})

describe("buildPlatformDeliveriesQuery — lee la función del schema, citada", () => {
  it("califica el schema entre comillas y tipa los parámetros", () => {
    const dialect = new PgDialect()
    const { sql: text, params } = dialect.sqlToQuery(
      buildPlatformDeliveriesQuery({
        schemaId: SCHEMA_A,
        from: "2026-11-01",
        to: "2026-11-03",
      }),
    )
    assert.ok(
      text.includes(`from ${TRACKER_SCHEMA_SQL}.platform_deliveries(`),
      "la función debe llamarse con el schema citado",
    )
    assert.ok(TRACKER_SCHEMA_SQL.startsWith('"'), "el schema mixto debe ir entre comillas")
    assert.deepEqual(params, [SCHEMA_A, "2026-11-01", "2026-11-03"])
  })
})

describe("resolvePlatformTransport — elige SQL cuando hay Postgres, HTTP si no", () => {
  const saved = {
    driver: process.env.DB_DRIVER,
    dbUrl: process.env.SUPABASE_DB_URL,
    legacyUrl: process.env.DATABASE_URL,
    mode: process.env.PLATFORM_TRANSPORT,
  }

  function restore(): void {
    for (const [key, value] of [
      ["DB_DRIVER", saved.driver],
      ["SUPABASE_DB_URL", saved.dbUrl],
      ["DATABASE_URL", saved.legacyUrl],
      ["PLATFORM_TRANSPORT", saved.mode],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  it("con fetchFn inyectado siempre es http (tests y caminos existentes no cambian)", () => {
    process.env.DB_DRIVER = "supabase"
    process.env.SUPABASE_DB_URL = "postgres://localhost:5432/x"
    delete process.env.PLATFORM_TRANSPORT
    try {
      assert.equal(resolvePlatformTransport({ fetchFn: okFetch([]) }), "http")
    } finally {
      restore()
    }
  })

  it("auto usa sql con DB_DRIVER=supabase y conexión Postgres", () => {
    process.env.DB_DRIVER = "supabase"
    process.env.SUPABASE_DB_URL = "postgres://localhost:5432/x"
    delete process.env.DATABASE_URL
    delete process.env.PLATFORM_TRANSPORT
    try {
      assert.equal(resolvePlatformTransport(), "sql")
    } finally {
      restore()
    }
  })

  it("auto cae a http sin conexión Postgres (aunque el driver sea supabase)", () => {
    process.env.DB_DRIVER = "supabase"
    delete process.env.SUPABASE_DB_URL
    delete process.env.DATABASE_URL
    delete process.env.PLATFORM_TRANSPORT
    try {
      assert.equal(resolvePlatformTransport(), "http")
    } finally {
      restore()
    }
  })

  it("auto con driver libsql es http (nunca abre un cliente Postgres que no existe)", () => {
    delete process.env.DB_DRIVER
    process.env.SUPABASE_DB_URL = "postgres://localhost:5432/x"
    delete process.env.PLATFORM_TRANSPORT
    try {
      assert.equal(resolvePlatformTransport(), "http")
    } finally {
      restore()
    }
  })

  it("PLATFORM_TRANSPORT fuerza el camino pedido", () => {
    process.env.DB_DRIVER = "supabase"
    process.env.SUPABASE_DB_URL = "postgres://localhost:5432/x"
    try {
      process.env.PLATFORM_TRANSPORT = "sql"
      assert.equal(resolvePlatformTransport(), "sql")
      process.env.PLATFORM_TRANSPORT = "http"
      assert.equal(resolvePlatformTransport(), "http")
    } finally {
      restore()
    }
  })
})
