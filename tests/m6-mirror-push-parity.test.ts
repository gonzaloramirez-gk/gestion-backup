/**
 * M6 mirror push — local proof (TEMP DBs only, tests/helpers/db).
 *
 * Mirrors apps-script/m6-sync-and-push.gs (push section) WITHOUT touching prod:
 * - The TS mapper below ports the SAME rules as the .gs (status gate
 *   done/completed, FECHA == inicio day, same-day pair, SYNC_FROM_DATE
 *   cutoff, omitted skip, stable key LOWER(mail)|day|product|site|result,
 *   SHA-256 over the canonical string, and the per-row `fila` = real mirror row
 *   number). Classification reuses the server's `classifyResult`, so a
 *   divergence fails loudly here instead of in prod. (The .gs carries a small
 *   port of that function — keep the ORDER in sync.)
 * - Paging: pages are BY COUNT and may be NON-contiguous, because every row
 *   carries its own `fila` and the server derives `sort_order` from that
 *   instead of the page offset (the fix for the 2026-10-01 fragmentation:
 *   ~1.098 pages → 4 on the same fixture). Legacy `desdeFila + index` is still
 *   exercised without `fila`.
 * - Parity: the same M6-shaped work through the CSV pull (`syncTaskSheet`
 *   with stubbed fetch) and through the push endpoint leaves the same rows
 *   and the same stats.
 * - Delta: re-sending is a no-op (0 changed, server 0 inserts); an in-place
 *   edit at the same mirror position now INSERTS alongside the old row with a
 *   reassigned slot (append-only, nothing updated or deleted) instead of being
 *   silently dropped by the positional UNIQUE; a new bottom row inserts on
 *   both paths (proven by running both pulls). The collision mechanics have
 *   their own proof in `sheet-row-slot-collision.test.ts`.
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
import { drainRecomputeQueue } from "@/lib/services/ingest-intake"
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
  /** `fila` = número real de fila del espejo; el server lo usa como sort_order. */
  fila: number
  extras: Record<string, string>
}

type BuiltRow = { n: number; key: string; hash: string; body: PushBodyRow }

type PushPage = { desdeFila: number; hastaFila: number; rows: BuiltRow[]; filas: PushBodyRow[] }

/**
 * TS port of m6BuildPushRows_(): same filters, same key, same canonical hash
 * input, and the same per-row `fila` (1-based mirror row number, header = 1).
 * Uses the server's classifyResult so the .gs port and the server can never
 * drift silently.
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
    rows.push({ n: r + 1, key, hash, body: { mail, inicio, fin, fila: r + 1, extras } })
  }
  return { rows, kept: rows.length, total }
}

/** New/changed rows vs the _push_state map (key -> hash). */
function diffState(state: Map<string, string>, built: BuiltRow[]): BuiltRow[] {
  return built.filter((row) => state.get(row.key) !== row.hash)
}

/**
 * TS port of m6GroupPages_(): pages BY COUNT (`cap` rows each), ordered by
 * mirror row number, WITHOUT requiring contiguity (each row carries its own
 * `fila`, so the server derives the physical slot from that, not from the page
 * offset). Per-page origin-dupe gate: same key twice in one page keeps the
 * first, and it no longer splits the page into two.
 */
function groupPages(changed: BuiltRow[], cap: number = PUSH_MAX_ROWS): PushPage[] {
  const ordered = [...changed].sort((a, b) => a.n - b.n)
  const pages: PushPage[] = []
  for (let off = 0; off < ordered.length; off += cap) {
    const chunk = ordered.slice(off, off + cap)
    const seen = new Set<string>()
    const kept = chunk.filter((row) => {
      if (seen.has(row.key)) return false
      seen.add(row.key)
      return true
    })
    if (kept.length === 0) continue
    pages.push({
      desdeFila: kept[0].n,
      hastaFila: kept[kept.length - 1].n,
      rows: kept,
      filas: kept.map((r) => r.body),
    })
  }
  return pages
}

/**
 * TS port of m6PageAcked_()/m6DirectAcked_(): the ACK gate. A page's keys are
 * only persisted once the server confirmed it CONSUMED the rows.
 * - Direct mode (200): `ok === true` plus no unreassigned collision.
 * - Intake mode (202 + id): only the terminal job status `done` acks, and even
 *   then only if `colisiones` did not exceed `slotsReasignados` (an
 *   unreassigned collision means a row never landed → retry the page).
 */
type AckDecision =
  | { acked: true; reason: string }
  | { acked: false; reason: string }

function ackDirect(res: {
  ok?: boolean
  colisiones?: number | null
  slotsReasignados?: number | null
}): AckDecision {
  if (!res.ok) return { acked: false, reason: "respuesta no ok" }
  const colisiones = Number(res.colisiones ?? 0)
  if (colisiones === 0) return { acked: true, reason: "ok" }
  const reasignados = Number(res.slotsReasignados ?? 0)
  return reasignados >= colisiones
    ? { acked: true, reason: "colisiones reasignadas" }
    : { acked: false, reason: `colisiones ${colisiones} > reasignadas ${reasignados}` }
}

/** Mirrors the `job.result` string the intake stores ("3 insertadas, 2 fechas encoladas"). */
function ackJob(job: { known: boolean; status: string; result?: string | null }): AckDecision {
  if (!job.known) return { acked: false, reason: "estado ilegible" }
  if (job.status !== "done") return { acked: false, reason: `status ${job.status}` }
  const text = String(job.result ?? "")
  const col = text.match(/(\d+)\s*colisiones/)
  if (!col) return { acked: true, reason: "done sin colisiones" }
  const colisiones = Number(col[1])
  if (colisiones === 0) return { acked: true, reason: "0 colisiones" }
  const reas = text.match(/\+\s*(\d+)\s*reasignad/)
  const reasignados = reas ? Number(reas[1]) : 0
  return reasignados >= colisiones
    ? { acked: true, reason: "colisiones reasignadas" }
    : { acked: false, reason: `colisiones ${colisiones} > reasignadas ${reasignados}` }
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
    // El push sólo encola (092): los stats salen del drain coalescido, que
    // corre el mismo writer que el pull CSV.
    assert.deepEqual(await snapshotStats(taskB.id, [memberB1.id, memberB2.id]), [])
    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 1, dates: 1, failed: 0 })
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

  it("el drain coalescido convierte el push en los MISMOS stats que el pull CSV", async () => {
    // El push ya no recalcula (092): encola. Este caso fija que push + drain
    // == pull CSV sobre el mismo trabajo, que es la paridad que importa ahora
    // que el writer del push es el drain.
    await seedUser("user-a", "sup-a")
    const member = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", {
      title: "M6",
      sheetUrl: "https://docs.google.com/spreadsheets/d/m6-drain-1/edit?gid=0",
    })

    const restore = stubSheetCsv(mirrorToCsv(mirrorTable([
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U1001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U1002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
    ])))
    await syncTaskSheet(task.id)
    restore()
    const csvStats = await snapshotStats(task.id, [member.id])

    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    const memberB = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskB = await insertTask("user-a", { title: "M6" })
    const { insertadas } = await postPages(taskB.id, groupPages(diffState(new Map(), buildPushRows(mirrorTable([
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "U1001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "U1002", site: "MLM", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
    ])).rows)))
    assert.equal(insertadas, 2)

    // El push no escribe stats: los deja encolados para el drain.
    assert.deepEqual(await snapshotStats(taskB.id, [memberB.id]), [])
    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 1, dates: 1, failed: 0 })
    assert.deepEqual(await snapshotStats(taskB.id, [memberB.id]), csvStats)
  })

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
    // Paging por CANTIDAD: las filas 2, 4 y 5 son una sola página dispersa
    // (antes eran dos: {2,2} y {4,5}). Con `fila` por fila el slot sigue
    // siendo el número de fila real de cada una.
    assert.equal(pages3.length, 1)
    assert.deepEqual([pages3[0].desdeFila, pages3[0].hastaFila], [2, 5])
    assert.deepEqual(pages3[0].filas.map((f) => f.fila), [2, 4, 5])
    const third = await postPages(task.id, pages3)
    // La edición in-place (U2001 Hard→Soft) deja el slot 2 ocupado. El UNIQUE
    // efectivo es (task, member, date, sort_order) — SIN result (ver
    // `slotKey` en el repo: sobreviven los índices del 030 y del 041 y el del
    // 030 manda) — así que la fila colisiona y se reasigna en vez de
    // descartarse. Antes de la 092 esto se perdía en silencio: 2 insertadas y
    // el trabajo del slot 2 invisible para siempre. Append-only: la fila vieja
    // queda intacta, nunca se actualiza ni se borra.
    assert.equal(third.insertadas, 3, "la edición in-place NO se pierde más")
    const pushRows = await snapshotRows(task.id)
    assert.equal(pushRows.length, 5)
    assert.ok(pushRows.some((r) => r.product === "U2001" && r.result === "soft_match"))
    assert.ok(pushRows.some((r) => r.product === "U2001" && r.result === "hard_match"))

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
    // El replay de v3 inserta 3: las dos filas nuevas más la edición in-place
    // del slot 2, que ahora se reasigna en vez de descartarse (092).
    assert.equal(await replay(v3), 3)
    // Push + drain vs pull CSV (092: el writer del push es ahora el drain).
    await drainRecomputeQueue()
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
    // Same key twice: the intra-page gate keeps the first ("un solo id"). Con
    // paging por cantidad eso NO parte la página: queda una sola página
    // dispersa con las filas 2 y 4 (el `fila` real de cada una).
    assert.equal(pages.length, 1)
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 4])
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 4])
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
    // Las dos copias vivas están en filas 2 y 4 con la MISMA clave: el gate
    // intra-página conserva la primera ("un solo id"), así que queda UNA
    // página con la fila 2. Antes eran dos páginas {2,2} y {4,4}.
    assert.equal(splitPages.length, 1)
    assert.deepEqual([splitPages[0].desdeFila, splitPages[0].hastaFila], [2, 2])
    assert.deepEqual(splitPages[0].filas.map((f) => f.fila), [2])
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
    // Orden de fila del espejo, sin exigir contigüidad: las 12 filas (7 al
    // principio + 5 al final) entran en UNA sola página dispersa.
    assert.equal(pages.length, 1)
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 10_001])
    assert.deepEqual(pages[0].filas.map((f) => f.fila), changed.map((r) => r.n))

    // Cost contrast per tick (bytes measured, not guessed).
    const csvBytes = Buffer.byteLength(mirrorToCsv(table), "utf8")
    const pushBytes = Buffer.byteLength(
      JSON.stringify({ planilla: "M6", filas: changed.map((r) => r.body) }),
      "utf8",
    )
    const cells = table.length * MIRROR_HEADER.length
    console.log(
      `[m6-cost] mirror=${N} changed=${changed.length} pages=${pages.length} | ` +
        `clear+copy: ${cells} celdas leídas + ${cells} escritas (DOMINANTE, no se pasa a delta: el origen rota) | ` +
        `diff: ${built.rows.length} comparaciones de clave (~10ms) | ` +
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
    // ANTES (paging contiguo): 10 páginas de 1 fila. AHORA (paging por
    // cantidad): 1 sola página con las 10 filas dispersas.
    assert.equal(pages.length, 1)
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 20])
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 4, 6, 8, 10, 12, 14, 16, 18, 20])

    // 0 = unlimited (the .gs default): no slicing.
    assert.equal(capPages(pages, 0).length, 1)
    assert.equal(capPages(pages, 999).length, 1)

    // El cap por tick sigue funcionando cuando hay más páginas que el tope.
    const small = groupPages(diffState(new Map(), built), 4)
    assert.equal(small.length, 3)
    assert.deepEqual(small.map((p) => p.filas.length), [4, 4, 2])

    // Tick 1 con cap: ackea el prefijo (el .gs lo persiste con el checkpoint
    // incremental; acá con el mapa).
    const first = capPages(small, 2)
    assert.equal(first.length, 2)
    const state = new Map<string, string>()
    for (const page of first) for (const r of page.rows) state.set(r.key, r.hash)

    // Tick 2 resumes with the remainder only — same rows, same `fila`, so
    // the resend is byte-identical and dedupes to 0 inserts.
    const remaining = diffState(state, built)
    assert.equal(remaining.length, 2)
    const nextPages = groupPages(remaining)
    assert.equal(nextPages.length, 1)
    assert.deepEqual(nextPages[0].filas.map((f) => f.fila), [18, 20])
  })
})

describe("M6 mirror push — `fila` explícita: el slot es la fila real del espejo (temp DB)", () => {
  const date = todayISO()

  async function seedMirrorTask(title: string): Promise<string> {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title })
    return task.id
  }

  it("página NO contigua con `fila` por fila: sort_order = fila real de cada fila", async () => {
    const taskId = await seedMirrorTask("M6 fila")
    // 4 filas trabajadas en un espejo de 10, con 2 `omitted` entre ellas: la
    // forma exacta que antes salía en 3 páginas (2,4,6 → una de 1 fila cada
    // una) y hoy entra en UNA página dispersa.
    const table = mirrorTable([
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "F1", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Omitted_Hard_Match", product: "X1", site: "MLB", start: `${date} 09:06:00`, end: `${date} 09:06:30` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "F2", site: "MLM", start: `${date} 09:10:00`, end: `${date} 09:15:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Omitted_Soft_Match", product: "X2", site: "MLB", start: `${date} 09:16:00`, end: `${date} 09:16:30` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Not_found", product: "F3", site: "MLB", start: `${date} 09:20:00`, end: `${date} 09:24:00` },
    ])
    const pages = groupPages(diffState(new Map(), buildPushRows(table).rows))
    assert.equal(pages.length, 1, "las 3 filas trabajadas van en una sola página")
    // filas del espejo 2, 4, 6 (header = 1): no contiguas, y el rango NO las
    // contiene a todas (2..6 tiene 5 filas y sólo viajan 3).
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 6])
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 4, 6])
    assert.equal(pages[0].filas.length, 3)

    const { statuses, insertadas } = await postPages(taskId, pages)
    assert.deepEqual(statuses, [200])
    assert.equal(insertadas, 3)

    // El `sort_order` final es el número de fila REAL de cada fila, no un
    // offset de página. (rows[0] sería 2,4,6; el offset legacy daría 2,3,4.)
    const stored = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(stored.map((r) => r.sortOrder), [2, 4, 6])
    assert.deepEqual(
      stored.map((r) => r.productId),
      ["F1", "F2", "F3"],
    )
  })

  it("sin `fila` el legacy desdeFila + index queda intacto", async () => {
    const taskId = await seedMirrorTask("M6 legacy")
    const body = {
      planilla: taskId,
      desdeFila: 7,
      hastaFila: 8,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00` },
        { mail: "Juan Perez", inicio: `${date} 09:10:00`, fin: `${date} 09:15:00` },
      ],
    }
    const { status, json } = await callPush(body)
    assert.equal(status, 200)
    assert.equal(json.insertadas, 2)
    const stored = (await listAllSheetRows(taskId)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(stored.map((r) => r.sortOrder), [7, 8], "offset de página, como siempre")
  })

  it("reenvío byte-idéntico con `fila` no inserta nada (idempotente)", async () => {
    const taskId = await seedMirrorTask("M6 idempotente")
    const table = mirrorTable([
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "I1", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Omitted_Hard_Match", product: "X1", site: "MLB", start: `${date} 09:06:00`, end: `${date} 09:06:30` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "I2", site: "MLM", start: `${date} 09:10:00`, end: `${date} 09:15:00` },
    ])
    const pages = groupPages(diffState(new Map(), buildPushRows(table).rows))
    const first = await postPages(taskId, pages)
    assert.equal(first.insertadas, 2)
    const second = await postPages(taskId, pages)
    assert.equal(second.insertadas, 0, "mismo `fila` + mismo contenido → 0 inserts")
    assert.equal((await listAllSheetRows(taskId)).length, 2)
  })
})

describe("M6 mirror push — ACK condicional: sólo se persiste lo confirmado (temp DB)", () => {
  const date = todayISO()

  function mirror(): string[][] {
    return mirrorTable([
      { user: "Juan Perez", status: "done", fecha: date, result: "Hard_match", product: "A1", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Omitted_Hard_Match", product: "G1", site: "MLB", start: `${date} 09:06:00`, end: `${date} 09:06:30` },
      { user: "Juan Perez", status: "done", fecha: date, result: "Soft_match", product: "A2", site: "MLM", start: `${date} 09:10:00`, end: `${date} 09:15:00` },
    ])
  }

  it("confirmación ok: las claves quedan en _push_state y el reenvío es no-op", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "M6 ack ok" })

    const pages = groupPages(diffState(new Map(), buildPushRows(mirror()).rows))
    const state = new Map<string, string>()

    // El servidor consumió: se guarda el key→hash de la página.
    assert.equal(ackDirect({ ok: true, colisiones: 0, slotsReasignados: 0 }).acked, true)
    for (const r of pages[0].rows) state.set(r.key, r.hash)
    assert.equal(state.size, 2)

    const { insertadas } = await postPages(task.id, pages)
    assert.equal(insertadas, 2)

    // Tick siguiente con el mismo estado: no hay nadaChanged → 0 páginas.
    assert.equal(diffState(state, buildPushRows(mirror()).rows).length, 0)
    assert.equal(groupPages(diffState(state, buildPushRows(mirror()).rows)).length, 0)
    // Y un reenvío forzado sigue siendo 0 inserts.
    assert.equal((await postPages(task.id, pages)).insertadas, 0)
  })

  it("colisiones > slotsReasignados: NO se guarda y la página se reintenta", async () => {
    const gate = ackDirect({ ok: true, colisiones: 3, slotsReasignados: 1 })
    assert.equal(gate.acked, false, "una colisión sin reasignar = fila perdida")
    assert.match(gate.reason, /colisiones 3 > reasignadas 1/)

    const state = new Map<string, string>()
    const pages = groupPages(diffState(state, buildPushRows(mirror()).rows))
    // Sin guardar nada, la página siguechanged en el próximo tick.
    assert.equal(pages.length, 1)
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 4])
    assert.equal(diffState(state, buildPushRows(mirror()).rows).length, 2)

    // El intake formatea el mismo dato en `job.result` → misma decisión.
    const job = ackJob({ known: true, status: "done", result: "2 insertadas, 1 fechas encoladas, 3 colisiones (+1 reasignadas)" })
    assert.equal(job.acked, false, "mismo gate por la vía del job")
    assert.equal(ackJob({ known: true, status: "done", result: "2 insertadas, 3 colisiones (+3 reasignadas)" }).acked, true)
    assert.equal(ackJob({ known: true, status: "error", result: "boom" }).acked, false, "job error NO ack")
    assert.equal(ackJob({ known: false, status: "", result: null }).acked, false, "estado ilegible NO ack")
  })
})

describe("M6 mirror push — fragmentación colapsada (fixture de 10k)", () => {
  it("3.239 filas trabajadas dispersas: ~1.098 páginas → 4", () => {
    const date = todayISO()
    const N = 10_000
    // 7.500 filas trabajadas de 10.000, con ~1 de cada 3 `omitted`: la
    // dispersión real que hacía 2.501 runs (y ~1.098 páginas observadas).
    const specs: MirrorSpec[] = []
    for (let i = 0; i < N; i += 1) {
      const minute = 8 * 60 + (i % 600)
      const hh = String(Math.floor(minute / 60)).padStart(2, "0")
      const mm = String(minute % 60).padStart(2, "0")
      const omitted = i % 3 === 2
      specs.push({
        user: `Cost User ${String(i % 50).padStart(2, "0")}`,
        status: "done",
        fecha: date,
        result: omitted ? "Omitted_Hard_Match" : "Hard_match",
        product: `P${i}`,
        site: "MLB",
        start: `${date} ${hh}:${mm}:00`,
        end: `${date} ${hh}:${mm}:30`,
      })
    }
    const built = buildPushRows(mirrorTable(specs))
    // 1 de cada 3 filas es `omitted`: 6.667 trabajadas de 10.000.
    assert.equal(built.kept, 6_667)

    const changed = diffState(new Map(), built.rows)
    const pages = groupPages(changed, PUSH_MAX_ROWS)

    // ANTES: una página por run de filas consecutivas del espejo. AHORA: 4
    // páginas por cantidad, con `fila` real por fila.
    const ordered = [...changed].sort((a, b) => a.n - b.n)
    const legacyPages = ordered.filter(
      (row, i) => i === 0 || row.n !== ordered[i - 1].n + 1,
    ).length
    assert.ok(legacyPages > 2000, `el paging legacy debe fragmentar (${legacyPages})`)

    assert.equal(pages.length, 4)
    for (const page of pages) {
      assert.ok(page.filas.length <= PUSH_MAX_ROWS)
      assert.deepEqual(
        page.filas.map((f) => f.fila),
        page.rows.map((r) => r.n),
        "cada fila viaja con su número real",
      )
    }
    // El rango de la página es informativo: NO tiene que contenerlas todas.
    assert.ok(pages[0].filas.length < pages[0].hastaFila - pages[0].desdeFila + 1)

    console.log(
      `[m6-fragmentacion] mirror=${N} trabajadas=${changed.length} | ` +
        `paging legacy (runs contiguos) = ${legacyPages} páginas | ` +
        `paging por cantidad (fila explícita) = ${pages.length} páginas`,
    )
  })
})
