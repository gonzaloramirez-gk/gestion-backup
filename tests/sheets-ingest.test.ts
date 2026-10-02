/**
 * Push de planillas (POST /api/ingest/sheets) — spec del endpoint.
 *
 * - Auth: secreto válido/inválido/ausente (401/403 sin filtrar el secreto).
 * - Paridad con el pull CSV: el mismo trabajo contado por CSV y por push
 *   deja las mismas filas y los mismos stats (misma clasificación,
 *   mismos umbrales/ventanas de baches). Como el push ya no recalcula
 *   (092), los stats del push salen del drain coalescido.
 * - Batch vacío, shape inválido, planilla desconocida, cap de lote (413).
 * - Idempotencia: reenviar el mismo lote no duplica ni mueve los stats.
 *
 * Solo DBs temporales (tests/helpers/db) — cero writes a prod.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { listAllSheetRows, listStatsAllTime } from "@/lib/db/repos/task-sheets"
import { syncTaskSheet } from "@/lib/services/task-sheets"
import { SHEETS_INGEST_MAX_ROWS } from "@/lib/services/sheets-ingest"
import { drainRecomputeQueue } from "@/lib/services/ingest-intake"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const SECRET = "test-ingest-secret"

beforeEach(async () => {
  await resetDb()
  db = await testDb()
  process.env.SHEETS_INGEST_SECRET = SECRET
})

async function seedUser(id: string, username: string): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', NULL, ?)",
    args: [id, username, "hash", new Date().toISOString()],
  })
}

async function callPush(body: unknown, secret: string | null = SECRET): Promise<{ status: number; json: Record<string, unknown> }> {
  const headers: Record<string, string> = { "content-type": "application/json" }
  if (secret !== null) headers["x-ingest-secret"] = secret
  const request = new Request("http://localhost/api/ingest/sheets", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  })
  const response = await POST(request)
  const json = (await response.json()) as Record<string, unknown>
  return { status: response.status, json }
}

function stubSheetCsv(csv: string): () => void {
  const original = globalThis.fetch
  globalThis.fetch = (async () => new Response(csv, { status: 200 })) as typeof fetch
  return () => {
    globalThis.fetch = original
  }
}

type RowSnapshot = {
  date: string
  result: string
  start: string | null
  end: string | null
  elapsed: number | null
  detail: string | null
  offering: string | null
  rival: string | null
  product: string | null
}

type StatSnapshot = {
  date: string
  result: string
  count: number
  avg: number | undefined
  min: number | undefined
  max: number | undefined
  rowsWith: number | undefined
  gapCount: number
  totalGap: number | undefined
  maxGap: number | undefined
  covStart: string | undefined
  covEnd: string | undefined
}

describe("POST /api/ingest/sheets — auth", () => {
  it("sin header → 401 sin filtrar nada", async () => {
    const { status, json } = await callPush({ planilla: "x", filas: [] }, null)
    assert.equal(status, 401)
    assert.equal(json.ok, false)
    assert.ok(!JSON.stringify(json).includes(SECRET))
  })

  it("secreto inválido → 403", async () => {
    const { status, json } = await callPush({ planilla: "x", filas: [] }, "wrong")
    assert.equal(status, 403)
    assert.equal(json.ok, false)
  })

  it("comparación en tiempo constante: prefijos y longitudes distintas → 403", async () => {
    for (const wrong of ["test-ingest-secre", `${SECRET}-extra`, ""]) {
      const { status } = await callPush({ planilla: "x", filas: [] }, wrong)
      assert.equal(status, wrong === "" ? 401 : 403)
    }
  })
})

describe("POST /api/ingest/sheets — paridad con el pull CSV", () => {
  const date = todayISO()

  function csvFixture(): string {
    return [
      "USER,TASK_STATUS,FECHA,FINAL_RESULT,TIMESTAMP_START,TIMESTAMP_END",
      `Juan Perez,done,${date},Hard_match,${date} 09:00:00,${date} 09:05:00`,
      `Juan Perez,done,${date},Soft_match,${date} 09:20:00,${date} 09:25:00`,
    ].join("\n")
  }

  function pushBody(planilla: string): Record<string, unknown> {
    return {
      planilla,
      desdeFila: 2,
      hastaFila: 3,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, extras: { FINAL_RESULT: "Hard_match" } },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00`, extras: { FINAL_RESULT: "Soft_match" } },
      ],
    }
  }

  async function snapshot(taskId: string, memberId: string): Promise<{ rows: RowSnapshot[]; stats: StatSnapshot[] }> {
    const rows = (await listAllSheetRows(taskId))
      .map((r) => ({
        date: r.date,
        result: r.result,
        start: r.timestampStart,
        end: r.timestampEnd,
        elapsed: r.elapsedSeconds,
        detail: r.detailJson ?? null,
        offering: r.offeringAttValorDecision ?? null,
        rival: r.rivalAttValorDecision ?? null,
        product: r.productId ?? null,
      }))
      .sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""))
    void memberId
    const stats = (await listStatsAllTime(taskId, [memberId]))
      .map((s) => ({
        date: s.date,
        result: s.result,
        count: s.count,
        avg: s.avgElapsedSeconds,
        min: s.minElapsedSeconds,
        max: s.maxElapsedSeconds,
        rowsWith: s.rowsWithElapsed,
        gapCount: s.gapCount ?? 0,
        totalGap: s.totalGapSeconds,
        maxGap: s.maxGapSeconds,
        covStart: s.coverageStart,
        covEnd: s.coverageEnd,
      }))
      .sort((a, b) => a.result.localeCompare(b.result))
    return { rows, stats }
  }

  it("mismo trabajo por CSV y por push → mismas filas y mismos stats", async () => {
    // Vía CSV (pull actual).
    await seedUser("user-a", "sup-a")
    const memberA = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskA = await insertTask("user-a", { title: "Paridad", sheetUrl: "https://docs.google.com/spreadsheets/d/parity-1/edit?gid=0" })
    const restore = stubSheetCsv(csvFixture())
    await syncTaskSheet(taskA.id)
    restore()
    const viaCsv = await snapshot(taskA.id, memberA.id)

    // Vía push (mismo trabajo, DB fresca).
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    const memberB = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskB = await insertTask("user-a", { title: "Paridad" })
    const { status, json } = await callPush(pushBody(taskB.id))
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.insertadas, 2)
    assert.deepEqual(json.fechasRecalculadas, [date])
    // El push sólo encola (092): los stats los escribe el drain coalescido,
    // que corre el MISMO writer que el sync CSV. La paridad se prueba sobre
    // el resultado del push + drain, no sobre el push solo.
    assert.deepEqual(await listStatsAllTime(taskB.id, [memberB.id]), [])
    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 1, dates: 1, failed: 0 })
    const viaPush = await snapshot(taskB.id, memberB.id)

    assert.deepEqual(viaPush.rows, viaCsv.rows)
    assert.deepEqual(viaPush.stats, viaCsv.stats)
    // El gap de 15 min (09:05→09:20) supera el piso global de 10 min.
    const done = viaPush.stats.find((s) => s.result === "done")
    assert.ok(done)
    assert.equal(done.count, 2)
    assert.equal(done.gapCount, 1)
    assert.equal(done.totalGap, 900)
    assert.equal(done.covStart, `${date} 09:00:00`)
    assert.equal(done.covEnd, `${date} 09:25:00`)
  })

  it("resuelve la planilla por título además de por id", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    await insertTask("user-a", { title: "Mi Planilla" })
    const { status, json } = await callPush(pushBody("mi planilla"))
    assert.equal(status, 200)
    assert.equal(json.insertadas, 2)
  })
})

describe("POST /api/ingest/sheets — validación y lote", () => {
  it("batch vacío → ok con 0 insertadas y sin fechas", async () => {
    await seedUser("user-a", "sup-a")
    const task = await insertTask("user-a", { title: "Vacia" })
    const { status, json } = await callPush({ planilla: task.id, filas: [] })
    assert.equal(status, 200)
    assert.deepEqual(json, { ok: true, insertadas: 0, omitidas: [], fechasRecalculadas: [] })
  })

  it("shape inválido → 400 (sin secreto en la respuesta)", async () => {
    const badBodies: unknown[] = [
      {},
      { planilla: "", filas: [] },
      { planilla: "x" },
      { planilla: "x", filas: "no-array" },
      { planilla: "x", filas: [{ inicio: "2026-09-15 09:00:00", fin: "2026-09-15 09:05:00" }] },
      { planilla: "x", filas: [{ mail: "a@b.c", inicio: "09:00", fin: "2026-09-15 09:05:00" }] },
      { planilla: "x", desdeFila: 5, hastaFila: 3, filas: [] },
      { planilla: "x", desdeFila: 2, hastaFila: 3, filas: [] },
      { planilla: "x", filas: [{ mail: "a@b.c", inicio: "2026-02-30 09:00:00", fin: "2026-02-30 09:05:00" }] },
    ]
    for (const body of badBodies) {
      const { status, json } = await callPush(body)
      assert.equal(status, 400, JSON.stringify(body))
      assert.equal(json.ok, false)
      assert.ok(!JSON.stringify(json).includes(SECRET))
    }
  })

  it("planilla desconocida → 404", async () => {
    const { status, json } = await callPush({ planilla: "no-existe", filas: [] })
    assert.equal(status, 404)
    assert.equal(json.ok, false)
  })

  it("lote parcial: inserta lo mapeado y omite mails sin miembro (200 + omitidas)", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "Parcial" })
    const date = todayISO()
    const { status, json } = await callPush({
      planilla: task.id,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` },
        { mail: "mailen.cabero", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00` },
        { mail: "mailen.cabero", inicio: `${date} 09:30:00`, fin: `${date} 09:35:00` },
      ],
    })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.insertadas, 1)
    assert.deepEqual(json.omitidas, [{ mail: "mailen.cabero", filas: 2 }])
    assert.deepEqual(json.fechasRecalculadas, [date])
    assert.equal((await listAllSheetRows(task.id)).length, 1)
  })

  it("todo sin mapear → 200 con 0 insertadas y omitidas (sin reintento eterno)", async () => {
    await seedUser("user-a", "sup-a")
    const task = await insertTask("user-a", { title: "SinMatch" })
    const date = todayISO()
    const { status, json } = await callPush({
      planilla: task.id,
      filas: [{ mail: "nadie@desconocido.com", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` }],
    })
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    assert.equal(json.insertadas, 0)
    assert.deepEqual(json.omitidas, [{ mail: "nadie@desconocido.com", filas: 1 }])
    assert.equal((await listAllSheetRows(task.id)).length, 0)
  })

  it(`más de ${SHEETS_INGEST_MAX_ROWS} filas → 413 con contrato de paginado`, async () => {
    await seedUser("user-a", "sup-a")
    const task = await insertTask("user-a", { title: "Grande" })
    const date = todayISO()
    const filas = Array.from({ length: SHEETS_INGEST_MAX_ROWS + 1 }, () => ({
      mail: "Juan Perez",
      inicio: `${date} 09:00:00`,
      fin: `${date} 09:05:00`,
    }))
    const { status, json } = await callPush({ planilla: task.id, filas })
    assert.equal(status, 413)
    assert.match(String(json.error), /pagina/i)
  })
})

describe("POST /api/ingest/sheets — idempotencia", () => {
  it("reenviar el mismo lote no duplica filas ni mueve stats", async () => {
    await seedUser("user-a", "sup-a")
    const member = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "Idem" })
    const date = todayISO()
    const body = {
      planilla: task.id,
      desdeFila: 10,
      hastaFila: 11,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, extras: { FINAL_RESULT: "Hard_match" } },
        { mail: "Juan Perez", inicio: `${date} 09:20:00`, fin: `${date} 09:25:00`, extras: { FINAL_RESULT: "Soft_match" } },
      ],
    }

    const first = await callPush(body)
    assert.equal(first.status, 200)
    assert.equal(first.json.insertadas, 2)

    const second = await callPush(body)
    assert.equal(second.status, 200)
    assert.equal(second.json.insertadas, 0)
    assert.deepEqual(second.json.fechasRecalculadas, [])

    assert.equal((await listAllSheetRows(task.id)).length, 2)
    // Los stats no existen hasta que corre el drain (092): el push no escribe
    // task_daily_stats, sólo encola la fecha.
    assert.deepEqual(await listStatsAllTime(task.id, [member.id]), [])
    await drainRecomputeQueue()
    const stats = await listStatsAllTime(task.id, [member.id])
    assert.equal(stats.find((s) => s.result === "done")?.count, 2)
  })
})
