/**
 * M6 mirror push — local proof (TEMP DBs only, tests/helpers/db).
 *
 * Mirrors apps-script/m6-sync-and-push.gs (push section) WITHOUT touching prod:
 * - The TS mapper below ports the SAME rules as the .gs (status gate
 *   done/completed, FECHA == inicio day, same-day pair, SYNC_FROM_DATE
 *   cutoff, omitted skip, stable key LOWER(mail)|day|product|site|result,
 *   SHA-256 over the canonical string, pages = consecutive mirror runs with
 *   desdeFila/hastaFila so sort_order == mirror row number). Classification
 *   reuses the server's `classifyResult`, so a divergence fails loudly here
 *   instead of in prod. (The .gs carries a small port of that function —
 *   keep the ORDER in sync.)
 * - Parity: the same M6-shaped work through the CSV pull (`syncTaskSheet`
 *   with stubbed fetch) and through the push endpoint leaves the same rows
 *   and the same stats.
 * - Delta: re-sending is a no-op (0 changed, server 0 inserts); an in-place
 *   edit at the same mirror position is positionally ignored EXACTLY like a
 *   CSV re-pull ignores it (UNIQUE 030/041 — append-only, accepted); a new
 *   bottom row inserts on both paths (proven by running both pulls).
 * - Origin dupes (same physical row twice): adjacent copies send once;
 *   split copies converge via server content dedupe ("un solo id").
 * - Cost: on a 10k-row shaped mirror fixture, per-tick CSV-full moves/parses
 *   10k rows while push-delta POSTs only the changed rows (12 in the
 *   fixture) — the "costo disminuye" evidence, printed as [m6-cost] lines.
 * - Tick cap + resume (pure, no DB): M6_MAX_PAGES_PER_TICK slices the grouped
 *   pages (0 = unlimited); acking the prefix leaves exactly the suffix for
 *   the next tick — the same guarantee the .gs incremental checkpoint
 *   (save every 25 acked pages + at end) gives a timed-out run.
 *
 * Zero writes to data/tracker.db: every case runs on a fresh temp file.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { Client } from "@libsql/client"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { listAllSheetRows, listStatsAllTime } from "@/lib/db/repos/task-sheets"
import { SYNC_FROM_DATE, classifyResult, syncTaskSheet } from "@/lib/services/task-sheets"
import { addDays, todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const SECRET = "test-m6-push-secret"
const PUSH_MAX_ROWS = 2000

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

async function callPush(
  body: unknown,
  secret: string | null = SECRET,
): Promise<{ status: number; json: Record<string, unknown> }> {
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

// ---------------------------------------------------------------------------
// Mirror fixture: exact 20 mirror columns (Hoja 1), header + string rows.
// ---------------------------------------------------------------------------

const MIRROR_HEADER = [
  "SEARCH_DATE",
  "GLOBAL_USER_PRODUCT_ID",
  "SIT_SITE_ID",
  "OFFERING_ID",
  "RIVALS",
  "OFFERING_IMAGE",
  "OFFERING_DOMAIN",
  "OFFERING_TITLE",
  "OFFERING_ATRIBUTES",
  "TASK_DETAIL",
  "FINAL_RESULT",
  "URL_RIVAL",
  "HARD_MATCH",
  "RIVAL_ID",
  "TASK_STATUS",
  "USER",
  "FECHA",
  "TIMESTAMP_START",
  "TIMESTAMP_END",
  "FOUND_DETAIL",
] as const

type MirrorSpec = {
  user: string
  status: string
  fecha: string
  result: string
  product: string
  site: string
  start: string
  end: string
}

function mirrorTable(specs: MirrorSpec[]): string[][] {
  return [
    [...MIRROR_HEADER],
    ...specs.map((s) => [
      s.fecha, // SEARCH_DATE
      s.product, // GLOBAL_USER_PRODUCT_ID
      s.site, // SIT_SITE_ID
      "", // OFFERING_ID
      "", // RIVALS
      "", // OFFERING_IMAGE
      "", // OFFERING_DOMAIN
      "", // OFFERING_TITLE
      "", // OFFERING_ATRIBUTES
      "", // TASK_DETAIL
      s.result, // FINAL_RESULT
      "", // URL_RIVAL
      "", // HARD_MATCH
      "", // RIVAL_ID
      s.status, // TASK_STATUS
      s.user, // USER
      s.fecha, // FECHA
      s.start, // TIMESTAMP_START
      s.end, // TIMESTAMP_END
      "", // FOUND_DETAIL
    ]),
  ]
}

type PushBodyRow = {
  mail: string
  inicio: string
  fin: string
  extras: Record<string, string>
}

type BuiltRow = { n: number; key: string; hash: string; body: PushBodyRow }

type PushPage = { desdeFila: number; hastaFila: number; rows: BuiltRow[]; filas: PushBodyRow[] }

/**
 * TS port of m6BuildPushRows_(): same filters, same key, same canonical hash
 * input. `n` = 1-based mirror row number (header = 1): the positional slot
 * the server stores as sort_order via desdeFila/hastaFila. Uses the server's
 * classifyResult so the .gs port and the server can never drift silently.
 */
function buildPushRows(table: string[][]): { rows: BuiltRow[]; kept: number; total: number } {
  const header = table[0].map((h) => h.trim().toLowerCase())
  const col = (...names: string[]): number => {
    for (const name of names) {
      const idx = header.indexOf(name.toLowerCase())
      if (idx !== -1) return idx
    }
    return -1
  }
  const cStatus = col("task_status", "status")
  const cUser = col("user", "user_id")
  const cFecha = col("fecha", "tim_day", "search_date", "date", "update date")
  const cResult = col("final_result", "decision")
  const cProduct = col("global_user_product_id", "product_id", "user_product_id")
  const cSite = col("sit_site_id", "site_id", "site")
  const cStart = col("timestamp_start", "timestamp_init")
  const cEnd = col("timestamp_end", "timestamp_finish")

  const rows: BuiltRow[] = []
  let total = 0
  for (let r = 1; r < table.length; r += 1) {
    const line = table[r]
    const at = (c: number): string => (c === -1 ? "" : (line[c] ?? "").trim())
    const mail = at(cUser)
    const inicio = at(cStart)
    const fin = at(cEnd)
    if (!mail || !inicio || !fin) continue
    total += 1
    if (at(cStatus).toLowerCase() !== "done" && at(cStatus).toLowerCase() !== "completed") continue
    const day = inicio.slice(0, 10)
    if (fin.slice(0, 10) !== day) continue
    if (at(cFecha).slice(0, 10) !== day) continue
    if (day < SYNC_FROM_DATE) continue
    const rawResult = at(cResult)
    const classified = rawResult === "" ? "done" : classifyResult(rawResult)
    if (classified === "omitted") continue
    const product = at(cProduct)
    const site = at(cSite)
    const key = `${mail.toLowerCase()}|${day}|${product}|${site}|${classified}`
    const hash = createHash("sha256")
      .update(`${mail.toLowerCase()}|${inicio}|${fin}|${classified}|${product}|${site}`, "utf8")
      .digest("hex")
    const extras: Record<string, string> = {}
    if (rawResult !== "") extras.FINAL_RESULT = rawResult
    if (product !== "") extras.GLOBAL_USER_PRODUCT_ID = product
    if (site !== "") extras.SIT_SITE_ID = site
    rows.push({ n: r + 1, key, hash, body: { mail, inicio, fin, extras } })
  }
  return { rows, kept: rows.length, total }
}

/** New/changed rows vs the _push_state map (key -> hash). */
function diffState(state: Map<string, string>, built: BuiltRow[]): BuiltRow[] {
  return built.filter((row) => state.get(row.key) !== row.hash)
}

/**
 * TS port of m6GroupPages_(): maximal runs of consecutive mirror rows,
 * chunked to `cap`, with the per-page origin-dupe gate (same key twice in one
 * page keeps the first) and sub-splitting when the gate breaks contiguity.
 */
function groupPages(changed: BuiltRow[], cap: number = PUSH_MAX_ROWS): PushPage[] {
  const ordered = [...changed].sort((a, b) => a.n - b.n)
  const runs: BuiltRow[][] = []
  let current: BuiltRow[] = []
  for (const row of ordered) {
    if (current.length > 0 && row.n !== current[current.length - 1].n + 1) {
      runs.push(current)
      current = []
    }
    current.push(row)
  }
  if (current.length > 0) runs.push(current)

  const pages: PushPage[] = []
  const pageOf = (run: BuiltRow[]): PushPage => ({
    desdeFila: run[0].n,
    hastaFila: run[run.length - 1].n,
    rows: run,
    filas: run.map((r) => r.body),
  })
  for (const run of runs) {
    for (let off = 0; off < run.length; off += cap) {
      const chunk = run.slice(off, off + cap)
      const seen = new Set<string>()
      const kept = chunk.filter((row) => {
        if (seen.has(row.key)) return false
        seen.add(row.key)
        return true
      })
      let sub: BuiltRow[] = []
      for (const row of kept) {
        if (sub.length > 0 && row.n !== sub[sub.length - 1].n + 1) {
          pages.push(pageOf(sub))
          sub = []
        }
        sub.push(row)
      }
      if (sub.length > 0) pages.push(pageOf(sub))
    }
  }
  return pages
}

/**
 * TS port of the .gs tick cap (M6_MAX_PAGES_PER_TICK, 0 = unlimited):
 * prefix slice of the already-grouped pages; the un-acked suffix retries
 * next tick by design (state only holds acked keys, so diffState yields
 * exactly the remainder). The .gs checkpoint (save every 25 acked pages)
 * is the same idea at finer granularity: partial ack prefix is durable.
 */
function capPages(pages: PushPage[], maxPagesPerTick: number): PushPage[] {
  if (!(maxPagesPerTick > 0) || pages.length <= maxPagesPerTick) return pages
  return pages.slice(0, maxPagesPerTick)
}

/** POSTs pages like the .gs tick does; returns per-page statuses + total. */
async function postPages(
  planilla: string,
  pages: PushPage[],
): Promise<{ statuses: number[]; insertadas: number }> {
  const statuses: number[] = []
  let insertadas = 0
  for (const page of pages) {
    const { status, json } = await callPush({
      planilla,
      desdeFila: page.desdeFila,
      hastaFila: page.hastaFila,
      filas: page.filas,
    })
    statuses.push(status)
    assert.equal(status, 200)
    assert.equal(json.ok, true)
    insertadas += Number(json.insertadas ?? 0)
  }
  return { statuses, insertadas }
}

function mirrorToCsv(table: string[][]): string {
  const header = table[0].map((h) => h.trim().toLowerCase())
  const pick = (line: string[], ...names: string[]): string => {
    for (const name of names) {
      const idx = header.indexOf(name.toLowerCase())
      if (idx !== -1) return line[idx] ?? ""
    }
    return ""
  }
  const out = ["USER,TASK_STATUS,FECHA,FINAL_RESULT,GLOBAL_USER_PRODUCT_ID,SIT_SITE_ID,TIMESTAMP_START,TIMESTAMP_END"]
  for (let r = 1; r < table.length; r += 1) {
    const line = table[r]
    out.push(
      [
        pick(line, "user"),
        pick(line, "task_status"),
        pick(line, "fecha"),
        pick(line, "final_result"),
        pick(line, "global_user_product_id"),
        pick(line, "sit_site_id"),
        pick(line, "timestamp_start"),
        pick(line, "timestamp_end"),
      ].join(","),
    )
  }
  return out.join("\n")
}

type RowSnapshot = {
  date: string
  result: string
  start: string | null
  end: string | null
  elapsed: number | null
  product: string | null
}

async function snapshotRows(taskId: string): Promise<RowSnapshot[]> {
  return (await listAllSheetRows(taskId))
    .map((r) => ({
      date: r.date,
      result: r.result,
      start: r.timestampStart,
      end: r.timestampEnd,
      elapsed: r.elapsedSeconds,
      product: r.productId ?? null,
    }))
    .sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""))
}

async function snapshotStats(taskId: string, memberIds: string[]): Promise<unknown> {
  return (await listStatsAllTime(taskId, memberIds))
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
    .sort((a, b) => String(a.result).localeCompare(String(b.result))
      || String(a.covStart ?? "").localeCompare(String(b.covStart ?? ""))
      || String(a.date).localeCompare(String(b.date)))
}

describe("M6 mirror push — parity CSV-pull vs push-delta (temp DB)", () => {
  const date = todayISO()

  function paritySpecs(): MirrorSpec[] {
    return [
      // Counted (FECHA == inicio day, same-day pair, distinct products).
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U1001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "Completed", fecha: date, result: "Soft_match", product: "U1002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
      { user: "Maria Gomez", status: "done", fecha: date, result: "Not_found", product: "U1003", site: "MLB", start: `${date} 10:00:00`, end: `${date} 10:04:00` },
      { user: "Maria Gomez", status: "done", fecha: date, result: "Hard_match", product: "U1004", site: "MLM", start: `${date} 10:10:00`, end: `${date} 10:15:00` },
      // Skipped by BOTH paths: status gate, omitted result, sealed history.
      { user: "Juan Perez", status: "pending", fecha: date, result: "Hard_match", product: "U1005", site: "MLB", start: `${date} 11:00:00`, end: `${date} 11:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Omitted_Hard_Match", product: "U1006", site: "MLB", start: `${date} 11:10:00`, end: `${date} 11:15:00` },
      { user: "Juan Perez", status: "done", fecha: "2026-01-01", result: "Hard_match", product: "U1007", site: "MLB", start: "2026-01-01 09:00:00", end: "2026-01-01 09:05:00" },
    ]
  }

  it("same M6 work via CSV and via push -> same rows and same stats", async () => {
    const table = mirrorTable(paritySpecs())

    // Via CSV (pull actual).
    await seedUser("user-a", "sup-a")
    const memberA1 = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const memberA2 = await insertMember("user-a", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskA = await insertTask("user-a", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-parity-1/edit?gid=0" })
    const restore = stubSheetCsv(mirrorToCsv(table))
    const summary = await syncTaskSheet(taskA.id)
    restore()
    assert.equal(summary.countedRows, 4)
    const viaCsvRows = await snapshotRows(taskA.id)
    const viaCsvStats = await snapshotStats(taskA.id, [memberA1.id, memberA2.id])

    // Via push (same work, fresh DB, delta pages built like the .gs does).
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    const memberB1 = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const memberB2 = await insertMember("user-a", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskB = await insertTask("user-a", { title: "M6" })
    const built = buildPushRows(table)
    assert.equal(built.kept, 4)
    assert.equal(built.total, 7)
    const pages = groupPages(diffState(new Map(), built.rows))
    assert.equal(pages.length, 1)
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 5])
    const { insertadas } = await postPages(taskB.id, pages)
    assert.equal(insertadas, 4)
    const viaPushRows = await snapshotRows(taskB.id)
    const viaPushStats = await snapshotStats(taskB.id, [memberB1.id, memberB2.id])

    assert.deepEqual(viaPushRows, viaCsvRows)
    assert.deepEqual(viaPushStats, viaCsvStats)
  })

  it("push-side guards: FECHA mismatch and cross-day pairs never leave the mirror", () => {
    const table = mirrorTable([
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U2001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      // FECHA != inicio day -> held back (the endpoint dates the row by inicio).
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U2002", site: "MLB", start: `${date} 08:00:00`, end: `${date} 08:05:00` },
      // Cross-day pair -> held back (the endpoint requires same-day inicio/fin).
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U2003", site: "MLB", start: `${date} 23:55:00`, end: `${addDays(date, 1)} 00:05:00` },
    ])
    // Tweak row 2 to actually mismatch FECHA vs inicio (mirrorTable copies fecha into SEARCH_DATE/FECHA only).
    table[2][16] = "2026-01-02"
    const built = buildPushRows(table)
    assert.equal(built.kept, 1)
    assert.equal(built.rows[0].body.extras.GLOBAL_USER_PRODUCT_ID, "U2001")
  })
})

describe("M6 mirror push — delta e idempotencia (temp DB)", () => {
  const date = todayISO()

  function rowV1(): MirrorSpec[] {
    return [
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U2001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U2002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
    ]
  }

  it("re-send changes nothing; edits converge with a CSV re-pull (positional-ignore included)", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "M6" })
    const state = new Map<string, string>()

    // Tick 1: 2 new rows at mirror slots 2-3 -> single page {2,3}.
    const tick1 = diffState(state, buildPushRows(mirrorTable(rowV1())).rows)
    assert.equal(tick1.length, 2)
    const pages1 = groupPages(tick1)
    assert.equal(pages1.length, 1)
    assert.deepEqual([pages1[0].desdeFila, pages1[0].hastaFila], [2, 3])
    const first = await postPages(task.id, pages1)
    assert.equal(first.insertadas, 2)
    for (const r of tick1) state.set(r.key, r.hash)

    // Tick 2 without mirror changes: nothing to send (no POST at all in prod).
    const tick2 = diffState(state, buildPushRows(mirrorTable(rowV1())).rows)
    assert.equal(tick2.length, 0)
    // And even a byte-identical re-POST inserts 0 (server content dedupe).
    const retry = await postPages(task.id, pages1)
    assert.equal(retry.insertadas, 0)

    // Tick 3: in-place edit (U2001 Hard -> Soft, same slot 2) + 2 new rows.
    // Changed slots are 2, 4, 5 -> pages {2,2} and {4,5}.
    const v3: MirrorSpec[] = [
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U2001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U2002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U2003", site: "MLB", start: `${date} 10:00:00`, end: `${date} 10:04:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Not_found", product: "U2004", site: "MLM", start: `${date} 10:10:00`, end: `${date} 10:14:00` },
    ]
    const tableV3 = mirrorTable(v3)
    const tick3 = diffState(state, buildPushRows(tableV3).rows)
    assert.equal(tick3.length, 3)
    const pages3 = groupPages(tick3)
    assert.equal(pages3.length, 2)
    assert.deepEqual([pages3[0].desdeFila, pages3[0].hastaFila], [2, 2])
    assert.deepEqual([pages3[1].desdeFila, pages3[1].hastaFila], [4, 5])
    const third = await postPages(task.id, pages3)
    // Slot 2 is taken (positional UNIQUE 030): the same-slot edit is ignored
    // server-side — EXACTLY what a CSV re-pull does (proven below). Only the
    // two genuinely new slots insert. Append-only: nothing is updated.
    assert.equal(third.insertadas, 2)
    const pushRows = await snapshotRows(task.id)
    assert.equal(pushRows.length, 4)
    assert.ok(!pushRows.some((r) => r.product === "U2001" && r.result === "soft_match"))

    // Same story via CSV re-pulls on a fresh DB: pull v1, then pull v3.
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    const memberC = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskC = await insertTask("user-a", { title: "M6", sheetUrl: "https://docs.google.com/spreadsheets/d/m6-delta-1/edit?gid=0" })
    let restore = stubSheetCsv(mirrorToCsv(mirrorTable(rowV1())))
    await syncTaskSheet(taskC.id)
    restore()
    restore = stubSheetCsv(mirrorToCsv(tableV3))
    await syncTaskSheet(taskC.id)
    restore()
    const csvRows = await snapshotRows(taskC.id)
    const csvStats = await snapshotStats(taskC.id, [memberC.id])
    assert.deepEqual(pushRows, csvRows)

    // Stats converge too (push recomputes affected dates, CSV the sheet dates).
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    const memberD = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskD = await insertTask("user-a", { title: "M6" })
    const replayState = new Map<string, string>()
    const replay = async (specs: MirrorSpec[]): Promise<number> => {
      const changed = diffState(replayState, buildPushRows(mirrorTable(specs)).rows)
      const currentPages = groupPages(changed)
      let n = 0
      for (const page of currentPages) {
        const { json } = await callPush({
          planilla: taskD.id,
          desdeFila: page.desdeFila,
          hastaFila: page.hastaFila,
          filas: page.filas,
        })
        n += Number(json.insertadas ?? 0)
      }
      for (const r of changed) {
        // NOTE: the .gs only acks rows from 200 pages; every page here is 200
        // (postPages asserts it), so acking all changed is equivalent.
        replayState.set(r.key, r.hash)
      }
      return n
    }
    assert.equal(await replay(rowV1()), 2)
    assert.equal(await replay(v3), 2)
    const pushStats = await snapshotStats(taskD.id, [memberD.id])
    assert.deepEqual(pushStats, csvStats)
  })

  it("origin dupes keep ONE row: adjacent collapsed client-side, split via server dedupe", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "M6" })
    const adjacent: MirrorSpec[] = [
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U3001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U3001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U3002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
    ]
    const pages = groupPages(diffState(new Map(), buildPushRows(mirrorTable(adjacent)).rows))
    // Same key twice: the intra-page gate keeps the first ("un solo id"), which
    // splits contiguity -> one page per surviving slot, no filler rows.
    assert.equal(pages.length, 2)
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 2])
    assert.deepEqual([pages[1].desdeFila, pages[1].hastaFila], [4, 4])
    const { insertadas } = await postPages(task.id, pages)
    assert.equal(insertadas, 2)
    assert.equal((await listAllSheetRows(task.id)).length, 2)

    // Split copies (same content, separate runs) converge via the server:
    // an already-known row sits between them, so each copy is its own page;
    // the second page content-dedupes against the first page's commit.
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task2 = await insertTask("user-a", { title: "M6" })
    const split: MirrorSpec[] = [
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U3001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U3002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U3001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
    ]
    const splitBuilt = buildPushRows(mirrorTable(split)).rows
    const splitState = new Map<string, string>()
    splitState.set(splitBuilt[1].key, splitBuilt[1].hash) // middle row already known
    const splitPages = groupPages(diffState(splitState, splitBuilt))
    assert.equal(splitPages.length, 2)
    assert.deepEqual([splitPages[0].desdeFila, splitPages[0].hastaFila], [2, 2])
    assert.deepEqual([splitPages[1].desdeFila, splitPages[1].hastaFila], [4, 4])
    const splitRes = await postPages(task2.id, splitPages)
    assert.equal(splitRes.insertadas, 1)
    assert.equal((await listAllSheetRows(task2.id)).length, 1)
  })
})

describe("M6 mirror push — costo por tick: CSV-full vs push-delta (10k fixture)", () => {
  it("el delta mueve ~3 ordenes menos que el full (fetch+parse+POST por tick)", () => {
    const date = todayISO()
    const N = 10_000
    const results = ["Hard_match", "Soft_match", "Not_found", "Found"]
    const specs: MirrorSpec[] = []
    for (let i = 0; i < N; i += 1) {
      const user = `Cost User ${String(i % 50).padStart(2, "0")}`
      const minute = 8 * 60 + (i % 600)
      const hh = String(Math.floor(minute / 60)).padStart(2, "0")
      const mm = String(minute % 60).padStart(2, "0")
      specs.push({
        user,
        status: "done",
        fecha: date,
        result: results[i % results.length],
        product: `P${String(10_000 + i)}`,
        site: i % 2 === 0 ? "MLB" : "MLM",
        start: `${date} ${hh}:${mm}:00`,
        end: `${date} ${hh}:${mm}:30`,
      })
    }
    const table = mirrorTable(specs)
    const built = buildPushRows(table)
    assert.equal(built.kept, N)

    // State: everything known except 5 brand-new keys + 7 modified hashes.
    const state = new Map<string, string>()
    for (const r of built.rows) state.set(r.key, r.hash)
    for (const r of built.rows.slice(-5)) state.delete(r.key)
    for (const r of built.rows.slice(0, 7)) state.set(r.key, "stale-hash")
    const changed = diffState(state, built.rows)
    assert.equal(changed.length, 12)
    const pages = groupPages(changed)
    assert.equal(pages.length, 2)
    assert.ok(pages.every((p) => p.filas.length === p.hastaFila - p.desdeFila + 1))

    // Cost contrast per tick (bytes measured, not guessed).
    const csvBytes = Buffer.byteLength(mirrorToCsv(table), "utf8")
    const pushBytes = Buffer.byteLength(
      JSON.stringify({ planilla: "M6", filas: changed.map((r) => r.body) }),
      "utf8",
    )
    console.log(
      `[m6-cost] mirror=${N} changed=${changed.length} pages=${pages.length} | ` +
        `CSV-full tick: fetch ${N} rows (${(csvBytes / 1024).toFixed(0)} KiB) + parse ${N} | ` +
        `push-delta tick: ${pages.length} POSTs x ${changed.length} rows (${(pushBytes / 1024).toFixed(1)} KiB) | ` +
        `steady tick sin cambios: CSV re-descarga ${N} filas igual; push manda 0 POSTs`,
    )
    assert.ok(changed.length <= PUSH_MAX_ROWS, "el delta cabe en un batch")
    assert.ok(pushBytes < csvBytes / 10, "el delta pesa <10% del CSV full")
  })
})

describe("M6 mirror push — tick cap + checkpoint resume (pure, no DB)", () => {
  it("capped tick acks a prefix; next tick resumes the remainder only (contiguous, byte-identical)", () => {
    const date = todayISO()
    // Fragmented backlog like the real first run: kept rows at even slots,
    // omitted rows between them, so every kept row is its own page.
    const specs: MirrorSpec[] = []
    for (let i = 0; i < 10; i += 1) {
      specs.push({
        user: "Cap User",
        status: "done",
        fecha: date,
        result: "Hard_match",
        product: `C${String(1000 + i)}`,
        site: "MLB",
        start: `${date} 09:${String(i).padStart(2, "0")}:00`,
        end: `${date} 09:${String(i).padStart(2, "0")}:30`,
      })
      specs.push({
        user: "Cap User",
        status: "done",
        fecha: date,
        result: "Omitted_Hard_Match",
        product: `GAP${i}`,
        site: "MLB",
        start: `${date} 09:${String(i).padStart(2, "0")}:00`,
        end: `${date} 09:${String(i).padStart(2, "0")}:30`,
      })
    }
    const built = buildPushRows(mirrorTable(specs)).rows
    assert.equal(built.length, 10)
    const pages = groupPages(diffState(new Map(), built))
    assert.equal(pages.length, 10)
    assert.ok(pages.every((p) => p.filas.length === p.hastaFila - p.desdeFila + 1))

    // 0 = unlimited (the .gs default): no slicing.
    assert.equal(capPages(pages, 0).length, 10)
    assert.equal(capPages(pages, 999).length, 10)

    // Tick 1 with M6_MAX_PAGES_PER_TICK=4: ack the prefix (the .gs persists
    // it via the incremental checkpoint / final save; here via the map).
    const first = capPages(pages, 4)
    assert.equal(first.length, 4)
    const state = new Map<string, string>()
    for (const page of first) for (const r of page.rows) state.set(r.key, r.hash)

    // Tick 2 resumes with the remainder only — same bounds as the suffix,
    // so resends stay byte-identical and contiguous.
    const remaining = diffState(state, built)
    assert.equal(remaining.length, 6)
    const nextPages = groupPages(remaining)
    assert.equal(nextPages.length, 6)
    assert.deepEqual(
      nextPages.map((p) => [p.desdeFila, p.hastaFila]),
      pages.slice(4).map((p) => [p.desdeFila, p.hastaFila]),
    )
    assert.ok(nextPages.every((p) => p.filas.length === p.hastaFila - p.desdeFila + 1))
  })
})
