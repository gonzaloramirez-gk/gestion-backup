/**
 * 1688 mirror push — local proof (TEMP DBs only, tests/helpers/db).
 *
 * Mirrors apps-script/mirror-push-1688.gs WITHOUT touching prod:
 * - The TS mapper below ports the SAME rules as the .gs (status gate
 *   done/completed, TIM_DAY == inicio day with TIM_DAY winning over
 *   SEARCH_DATE, same-day pair, SYNC_FROM_DATE cutoff, omitted skip, stable
 *   key LOWER(mail)|day|product|site|result, SHA-256 over the canonical
 *   string, and a per-row `fila` = real mirror row number). Classification
 *   reuses the server's `classifyResult`, so a divergence fails loudly here
 *   instead of in prod.
 * - Paging BY COUNT with non-contiguous pages: each row carries its own `fila`
 *   and the server derives `sort_order` from that (not from the page offset),
 *   which is what collapses the ~1.098 pages of the 2026-10-01 incident.
 * - ACK condicional: a page's keys are persisted ONLY when the server confirmed
 *   it consumed them (200 `ok` without unreassigned collisions, or job `done`).
 *   A 202 only means "enqueued"; a job in `error` does NOT ack.
 * - 1688 headers are STATUS / USER_ID / TIM_DAY (not TASK_STATUS / USER /
 *   FECHA): this suite proves those variants resolve on BOTH paths (CSV
 *   aliases + push col lookup), including a TIM_DAY in dd/mm/yyyy.
 * - Parity: the same 1688-shaped work through the CSV pull (`syncTaskSheet`
 *   with stubbed fetch) and through the push endpoint leaves the same rows
 *   and the same stats. Core parity compares date/result/timestamps/product
 *   (like the M6 suite); detail_json is RICHER on push by design (DETAIL +
 *   MSO_* / OFFERING_* extras) while the CSV only persists the DETAIL column —
 *   asserted separately, counts/stats identical.
 * - No site-split: isPerSiteCounting is M6-only, so the same product on two
 *   sites with the same result counts ONCE on both paths (server product
 *   gate member|date|product|result); same product with a different result
 *   still counts twice. The push key keeps the site segment (M6 parity) —
 *   harmless, the server gate drops the dupe exactly like a CSV re-pull.
 * - Task-title resolution: the parity push goes through planilla "1688" (the
 *   title, not the id) — the same string the prod task carries.
 * - Extras cap: the server rejects extras string values over 2000 chars
 *   (400); the .gs plain-cuts them (truncatedExtras counted, hash stable
 *   because it never covers extras). Covered by a dedicated truncation test
 *   (long MSO_/OFFERING_ blobs -> cut to 2000, POST 200s, hash unchanged)
 *   plus a 2000-exact boundary test.
 *
 * Zero writes to data/tracker.db: every case runs on a fresh temp file.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { Client } from "@libsql/client"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask, listTasks } from "@/lib/db/repos/tasks"
import { listAllSheetRows, listStatsAllTime } from "@/lib/db/repos/task-sheets"
import { SYNC_FROM_DATE, classifyResult, isPerSiteCounting, syncTaskSheet } from "@/lib/services/task-sheets"
import { drainRecomputeQueue } from "@/lib/services/ingest-intake"
import { addDays, todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const SECRET = "test-1688-push-secret"
const PUSH_MAX_ROWS = 2000
/** Mirrors M1688_DEFAULTS.MAX_EXTRAS_VALUE_LEN + the server cap (validatePushRow rejects longer extras strings with 400). */
const MAX_EXTRAS_VALUE_LEN = 2000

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

function dmyOf(iso: string): string {
  const [y, m, d] = iso.split("-")
  return `${Number(d)}/${Number(m)}/${y}`
}

// ---------------------------------------------------------------------------
// Mirror fixture: exact 23 mirror columns (Hoja 1 of 1688), header + rows.
// ---------------------------------------------------------------------------

const MIRROR_HEADER_1688 = [
  "SEARCH_DATE",
  "SIT_SITE_ID",
  "GLOBAL_USER_PRODUCT_ID",
  "OFFERING_ID",
  "OFFERING_IMAGE",
  "OFFERING_DOMAIN",
  "OFFERING_TITLE",
  "OFFERING_ATTRIBUTES",
  "MSO_TITLE",
  "MSO_FAMILY",
  "MSO_VARIATION",
  "MSO_URL",
  "MSO_IMAGE",
  "MSO_ATTRIBUTES",
  "STATUS",
  "USER_ID",
  "TIMESTAMP_START",
  "TIMESTAMP_END",
  "FINAL_RESULT",
  "DETAIL",
  "OFFERING_ATT_VALOR_DECISION",
  "RIVAL_ATT_VALOR_DECISION",
  "TIM_DAY",
] as const

type MirrorSpec1688 = {
  user: string
  status: string
  timDay: string
  searchDate?: string
  result: string
  product: string
  site: string
  start: string
  end: string
  detail?: string
  offeringDecision?: string
  rivalDecision?: string
  msoTitle?: string
  offeringTitle?: string
}

function mirrorTable1688(specs: MirrorSpec1688[]): string[][] {
  return [
    [...MIRROR_HEADER_1688],
    ...specs.map((s) => [
      s.searchDate ?? s.timDay.slice(0, 10), // SEARCH_DATE
      s.site, // SIT_SITE_ID
      s.product, // GLOBAL_USER_PRODUCT_ID
      `OFF-${s.product}`, // OFFERING_ID
      "", // OFFERING_IMAGE
      "tienda.example", // OFFERING_DOMAIN
      s.offeringTitle ?? `Oferta ${s.product}`, // OFFERING_TITLE
      "color:rojo", // OFFERING_ATTRIBUTES
      s.msoTitle ?? `MSO ${s.product}`, // MSO_TITLE
      "Fam-A", // MSO_FAMILY
      "Var-1", // MSO_VARIATION
      "https://mso.example/i", // MSO_URL
      "", // MSO_IMAGE
      "talle:M", // MSO_ATTRIBUTES
      s.status, // STATUS
      s.user, // USER_ID
      s.start, // TIMESTAMP_START
      s.end, // TIMESTAMP_END
      s.result, // FINAL_RESULT
      s.detail ?? "", // DETAIL
      s.offeringDecision ?? "", // OFFERING_ATT_VALOR_DECISION
      s.rivalDecision ?? "", // RIVAL_ATT_VALOR_DECISION
      s.timDay, // TIM_DAY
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

/** "YYYY-MM-DD" from ISO / dd/mm/yyyy (TS port of m1688FmtDay_). */
function fmtDay1688(value: string): string {
  const s = value.trim()
  const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/)
  if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`
  const eu = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/)
  if (eu) return `${eu[3]}-${eu[2].padStart(2, "0")}-${eu[1].padStart(2, "0")}`
  return ""
}

/**
 * TS port of m1688BuildPushRows_(): same filters, same key, same canonical
 * hash input, same extras (DETAIL + decisions + MSO_* / OFFERING_* prefix).
 * `n` = 1-based mirror row number (header = 1). Uses the server's
 * classifyResult so the .gs port and the server can never drift silently.
 * Same extras cap as the .gs: every value over 2000 chars is plain-cut
 * (hash does NOT cover extras, so identity stays stable) and counted in
 * truncatedExtras.
 */
function buildPushRows1688(table: string[][]): { rows: BuiltRow[]; kept: number; total: number; truncatedExtras: number } {
  const header = table[0].map((h) => h.trim().toLowerCase())
  const rawHeader = table[0]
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
  const cDetail = col("detail")
  const cOffering = col("offering_att_valor_decision")
  const cRival = col("rival_att_valor_decision")
  const cPrefixExtras: number[] = []
  for (let h = 0; h < header.length; h += 1) {
    const name = header[h]
    if (!name.startsWith("mso_") && !name.startsWith("offering_")) continue
    if (h === cDetail || h === cOffering || h === cRival || h === cResult || h === cProduct || h === cSite) continue
    cPrefixExtras.push(h)
  }

  const rows: BuiltRow[] = []
  let total = 0
  let truncatedExtras = 0
  const putExtra = (extras: Record<string, string>, keyName: string, val: string): void => {
    if (val.length > MAX_EXTRAS_VALUE_LEN) {
      extras[keyName] = val.slice(0, MAX_EXTRAS_VALUE_LEN)
      truncatedExtras += 1
    } else {
      extras[keyName] = val
    }
  }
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
    if (fmtDay1688(at(cFecha)) !== day) continue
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
    if (rawResult !== "") putExtra(extras, "FINAL_RESULT", rawResult)
    if (product !== "") putExtra(extras, "GLOBAL_USER_PRODUCT_ID", product)
    if (site !== "") putExtra(extras, "SIT_SITE_ID", site)
    const detailRaw = at(cDetail)
    if (detailRaw !== "") putExtra(extras, "DETAIL", detailRaw)
    const offeringRaw = at(cOffering)
    if (offeringRaw !== "") putExtra(extras, "OFFERING_ATT_VALOR_DECISION", offeringRaw)
    const rivalRaw = at(cRival)
    if (rivalRaw !== "") putExtra(extras, "RIVAL_ATT_VALOR_DECISION", rivalRaw)
    for (const colIdx of cPrefixExtras) {
      const val = (line[colIdx] ?? "").trim()
      if (val === "") continue
      const keyName = (rawHeader[colIdx] ?? "").trim()
      if (keyName === "" || extras[keyName] !== undefined) continue
      putExtra(extras, keyName, val)
    }
    rows.push({ n: r + 1, key, hash, body: { mail, inicio, fin, fila: r + 1, extras } })
  }
  return { rows, kept: rows.length, total, truncatedExtras }
}

/** New/changed rows vs the _push_state_1688 map (key -> hash). */
function diffState(state: Map<string, string>, built: BuiltRow[]): BuiltRow[] {
  return built.filter((row) => state.get(row.key) !== row.hash)
}

/**
 * TS port of m1688GroupPages_(): pages BY COUNT (`cap` rows), ordered by mirror
 * row number, WITHOUT requiring contiguity — each row carries its own `fila`,
 * so the server derives the physical slot from that instead of the page offset
 * (the fix for the 2026-10-01 fragmentation). Per-page dupe gate: same key
 * twice in one page keeps the first.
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
 * TS port of m1688PageAcked_()/m1688DirectAcked_(): the ACK gate. Keys are
 * persisted only once the server CONFIRMED it consumed the rows — a 202 only
 * means "enqueued", and a job with unreassigned collisions did not consume.
 */
type AckDecision = { acked: true; reason: string } | { acked: false; reason: string }

function ackDirect(res: { ok?: boolean; colisiones?: number | null; slotsReasignados?: number | null }): AckDecision {
  if (!res.ok) return { acked: false, reason: "respuesta no ok" }
  const colisiones = Number(res.colisiones ?? 0)
  if (colisiones === 0) return { acked: true, reason: "ok" }
  const reasignados = Number(res.slotsReasignados ?? 0)
  return reasignados >= colisiones
    ? { acked: true, reason: "colisiones reasignadas" }
    : { acked: false, reason: `colisiones ${colisiones} > reasignadas ${reasignados}` }
}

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

function mirrorToCsv1688(table: string[][]): string {
  const esc = (v: string): string =>
    /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v
  return table.map((line) => line.map(esc).join(",")).join("\n")
}

type CoreSnapshot = {
  date: string
  result: string
  start: string | null
  end: string | null
  elapsed: number | null
  product: string | null
}

async function snapshotCore(taskId: string): Promise<CoreSnapshot[]> {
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

describe("1688 mirror push — parity CSV-pull vs push-delta (temp DB)", () => {
  const date = todayISO()

  function paritySpecs(): MirrorSpec1688[] {
    return [
      // Counted (STATUS Completed/done, TIM_DAY == inicio day, same-day pair).
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U1001", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00`, detail: "match exacto", offeringDecision: "ok-oferta", rivalDecision: "ok-rival" },
      { user: "Juan Perez", status: "done", timDay: date, result: "Soft_match", product: "U1002", site: "AR", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
      // TIM_DAY in dd/mm/yyyy (real 1688 shape) — both paths parse it.
      { user: "Maria Gomez", status: "Completed", timDay: dmyOf(date), result: "Not_found", product: "U1003", site: "AR", start: `${date} 10:00:00`, end: `${date} 10:04:00` },
      { user: "Maria Gomez", status: "Completed", timDay: date, result: "Hard_match", product: "U1004", site: "AR", start: `${date} 10:10:00`, end: `${date} 10:15:00` },
      // Skipped by BOTH paths: status gate, omitted result, sealed history.
      { user: "Juan Perez", status: "pending", timDay: date, result: "Hard_match", product: "U1005", site: "AR", start: `${date} 11:00:00`, end: `${date} 11:05:00` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Omitted_Hard_Match", product: "U1006", site: "AR", start: `${date} 11:10:00`, end: `${date} 11:15:00` },
      { user: "Juan Perez", status: "Completed", timDay: "2026-01-01", searchDate: "2026-01-01", result: "Hard_match", product: "U1007", site: "AR", start: "2026-01-01 09:00:00", end: "2026-01-01 09:05:00" },
    ]
  }

  it("same 1688 work via CSV and via push (planilla title '1688') -> same rows and same stats", async () => {
    const table = mirrorTable1688(paritySpecs())

    // Via CSV (pull actual, 1688 headers).
    await seedUser("user-a", "sup-a")
    const memberA1 = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const memberA2 = await insertMember("user-a", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskA = await insertTask("user-a", { title: "1688", sheetUrl: "https://docs.google.com/spreadsheets/d/parity-1688-1/edit?gid=0" })
    const restore = stubSheetCsv(mirrorToCsv1688(table))
    const summary = await syncTaskSheet(taskA.id)
    restore()
    assert.equal(summary.countedRows, 4)
    const viaCsvRows = await snapshotCore(taskA.id)
    const viaCsvStats = await snapshotStats(taskA.id, [memberA1.id, memberA2.id])

    // Via push (same work, fresh DB, planilla by TITLE like prod).
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    const memberB1 = await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const memberB2 = await insertMember("user-a", { name: "Maria Gomez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    await insertTask("user-a", { title: "1688" })
    const built = buildPushRows1688(table)
    assert.equal(built.kept, 4)
    assert.equal(built.total, 7)
    assert.equal(built.truncatedExtras, 0)
    // Extras stay under the server cap (20 keys) even with the full context.
    for (const row of built.rows) {
      assert.ok(Object.keys(row.body.extras).length <= 20, "extras within server cap")
      for (const value of Object.values(row.body.extras)) {
        assert.ok(value.length <= 2000, "extras values within server 2000-char cap")
      }
    }
    const pages = groupPages(diffState(new Map(), built.rows))
    assert.equal(pages.length, 1)
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 5])
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 3, 4, 5])
    const { insertadas } = await postPages("1688", pages)
    assert.equal(insertadas, 4)
    const viaPushTask = (await listTasks()).find((t) => t.title === "1688")
    assert.ok(viaPushTask)
    const viaPushRows = await snapshotCore(viaPushTask.id)
    // El push sólo encola (092): los stats los produce el drain coalescido,
    // que corre el mismo writer que el pull CSV. La paridad se prueba sobre
    // push + drain.
    assert.deepEqual(await snapshotStats(viaPushTask.id, [memberB1.id, memberB2.id]), [])
    const drained = await drainRecomputeQueue()
    assert.deepEqual(drained, { tasks: 1, dates: 1, failed: 0 })
    const viaPushStats = await snapshotStats(viaPushTask.id, [memberB1.id, memberB2.id])

    assert.deepEqual(viaPushRows, viaCsvRows)
    assert.deepEqual(viaPushStats, viaCsvStats)
  })

  it("push persists DETAIL + decisions + MSO_/OFFERING_ context (CSV keeps DETAIL only)", async () => {
    const date = todayISO()
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "1688" })
    const table = mirrorTable1688([
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U5001", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00`, detail: "match exacto", offeringDecision: "ok-oferta", rivalDecision: "ok-rival", msoTitle: "Zapatilla X", offeringTitle: "Oferta X" },
    ])
    const built = buildPushRows1688(table)
    assert.equal(built.kept, 1)
    assert.equal(built.truncatedExtras, 0)
    assert.equal(built.rows[0].body.extras.DETAIL, "match exacto")
    assert.equal(built.rows[0].body.extras.MSO_TITLE, "Zapatilla X")
    assert.equal(built.rows[0].body.extras.OFFERING_TITLE, "Oferta X")
    const { insertadas } = await postPages(task.id, groupPages(diffState(new Map(), built.rows)))
    assert.equal(insertadas, 1)

    const stored = await listAllSheetRows(task.id)
    assert.equal(stored.length, 1)
    assert.equal(stored[0].offeringAttValorDecision, "ok-oferta")
    assert.equal(stored[0].rivalAttValorDecision, "ok-rival")
    const detail = JSON.parse(String(stored[0].detailJson)) as Record<string, unknown>
    assert.equal(detail.detail, "match exacto")
    assert.equal(detail.MSO_TITLE, "Zapatilla X")
    assert.equal(detail.OFFERING_TITLE, "Oferta X")

    // Same row via CSV: identical core, but detail_json is the DETAIL column only.
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskC = await insertTask("user-a", { title: "1688", sheetUrl: "https://docs.google.com/spreadsheets/d/detail-1688-1/edit?gid=0" })
    const restore = stubSheetCsv(mirrorToCsv1688(table))
    await syncTaskSheet(taskC.id)
    restore()
    const viaCsv = await listAllSheetRows(taskC.id)
    assert.equal(viaCsv.length, 1)
    assert.equal(viaCsv[0].detailJson, "match exacto")
    assert.equal(viaCsv[0].offeringAttValorDecision, "ok-oferta")
    assert.equal(viaCsv[0].rivalAttValorDecision, "ok-rival")
  })

  it("push-side guards: TIM_DAY mismatch (even with SEARCH_DATE ok) and cross-day pairs never leave the mirror", () => {
    const date = todayISO()
    const table = mirrorTable1688([
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U2001", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      // TIM_DAY != inicio day -> held back (SEARCH_DATE matching does NOT save it: TIM_DAY wins).
      { user: "Juan Perez", status: "Completed", timDay: "2026-01-02", searchDate: date, result: "Hard_match", product: "U2002", site: "AR", start: `${date} 08:00:00`, end: `${date} 08:05:00` },
      // Cross-day pair -> held back (the endpoint requires same-day inicio/fin).
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U2003", site: "AR", start: `${date} 23:55:00`, end: `${addDays(date, 1)} 00:05:00` },
    ])
    const built = buildPushRows1688(table)
    assert.equal(built.kept, 1)
    assert.equal(built.rows[0].body.extras.GLOBAL_USER_PRODUCT_ID, "U2001")
  })

  it("no site-split for 1688: same product + same result on two sites counts once (both paths)", async () => {
    const date = todayISO()
    assert.equal(isPerSiteCounting({ title: "1688" }), false)
    assert.equal(isPerSiteCounting({ title: "M6" }), true)
    // NOTE (gate nuance, same as M6 today): the CSV classic gate is
    // member|date|product (no result) while the push gate adds the result
    // (Price Validation multi-result parity). Same product with DIFFERENT
    // results across physical rows therefore converges on CSV (2nd dropped)
    // but counts twice via push — out of scope here; 1688 works one
    // FINAL_RESULT per physical row, so the fixture stays on distinct results
    // per product and both paths agree.
    const specs: MirrorSpec1688[] = [
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U9001", site: "MLB", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      // Same product + same result, other site: dupe on both paths (no site-split).
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U9001", site: "MLM", start: `${date} 09:06:00`, end: `${date} 09:10:00` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Soft_match", product: "U9002", site: "MLB", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
    ]
    const table = mirrorTable1688(specs)

    // Via CSV.
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskA = await insertTask("user-a", { title: "1688", sheetUrl: "https://docs.google.com/spreadsheets/d/nosite-1688-1/edit?gid=0" })
    const restore = stubSheetCsv(mirrorToCsv1688(table))
    const summary = await syncTaskSheet(taskA.id)
    restore()
    assert.equal(summary.countedRows, 2)
    const viaCsvRows = await snapshotCore(taskA.id)
    assert.equal(viaCsvRows.length, 2)

    // Via push (both site rows leave the mirror — keys keep the site — the
    // server gate drops the second, exactly like the CSV re-pull).
    await resetDb()
    db = await testDb()
    process.env.SHEETS_INGEST_SECRET = SECRET
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const taskB = await insertTask("user-a", { title: "1688" })
    const built = buildPushRows1688(table)
    assert.equal(built.kept, 3)
    assert.equal(built.truncatedExtras, 0)
    const pages = groupPages(diffState(new Map(), built.rows))
    assert.equal(pages.length, 1)
    const { insertadas } = await postPages(taskB.id, pages)
    assert.equal(insertadas, 2)
    assert.deepEqual(await snapshotCore(taskB.id), viaCsvRows)
  })

  it("extras over 2000 chars are plain-cut (truncatedExtras counted) so the push never 400s", async () => {
    const date = todayISO()
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "1688" })
    const longBlob = `ATTR:${"x".repeat(2500)}`
    const table = mirrorTable1688([
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U6001", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
    ])
    // Real 1688 shape: the MSO_/OFFERING_ attribute blobs exceed the server cap.
    const idxOfferingAttrs = MIRROR_HEADER_1688.indexOf("OFFERING_ATTRIBUTES")
    const idxMsoAttrs = MIRROR_HEADER_1688.indexOf("MSO_ATTRIBUTES")
    table[1][idxOfferingAttrs] = longBlob
    table[1][idxMsoAttrs] = longBlob

    // Sanity: the raw blob would 400 without the guard (server cap proof).
    const raw = await callPush({
      planilla: task.id,
      desdeFila: 2,
      hastaFila: 2,
      filas: [{ mail: "Juan Perez", inicio: `${date} 09:00:00`, fin: `${date} 09:05:00`, extras: { OFFERING_ATTRIBUTES: longBlob } }],
    })
    assert.equal(raw.status, 400)

    const built = buildPushRows1688(table)
    assert.equal(built.kept, 1)
    assert.equal(built.truncatedExtras, 2)
    assert.equal(built.rows[0].body.extras.OFFERING_ATTRIBUTES, longBlob.slice(0, 2000))
    assert.equal(built.rows[0].body.extras.MSO_ATTRIBUTES, longBlob.slice(0, 2000))
    for (const value of Object.values(built.rows[0].body.extras)) {
      assert.ok(value.length <= 2000, "every extras value within the server cap")
    }
    // Hash does NOT cover extras: same core with a different long tail keeps identity.
    const tableTail2 = table.map((line) => [...line])
    tableTail2[1][idxOfferingAttrs] = `${"x".repeat(2000)}TAIL-A`
    tableTail2[1][idxMsoAttrs] = longBlob
    const rebuilt = buildPushRows1688(tableTail2)
    assert.equal(rebuilt.rows[0].hash, built.rows[0].hash)
    // La identidad tampoco depende de la posición en la página: el `fila` real
    // del espejo va en el body y el hash sigue siendo sólo del core.
    assert.equal(rebuilt.rows[0].body.fila, built.rows[0].body.fila)

    const { insertadas } = await postPages(task.id, groupPages(diffState(new Map(), built.rows)))
    assert.equal(insertadas, 1)
    const stored = await listAllSheetRows(task.id)
    assert.equal(stored.length, 1)
    const detail = JSON.parse(String(stored[0].detailJson)) as Record<string, unknown>
    assert.equal(String(detail.OFFERING_ATTRIBUTES).length, 2000)
    assert.equal(String(detail.MSO_ATTRIBUTES).length, 2000)
  })

  it("extras at exactly 2000 chars pass through untouched (truncatedExtras=0)", () => {
    const date = todayISO()
    const exact = `A:${"y".repeat(1998)}` // 2000 chars
    assert.equal(exact.length, 2000)
    const table = mirrorTable1688([
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "U6002", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
    ])
    table[1][MIRROR_HEADER_1688.indexOf("OFFERING_ATTRIBUTES")] = exact
    const built = buildPushRows1688(table)
    assert.equal(built.kept, 1)
    assert.equal(built.truncatedExtras, 0)
    assert.equal(built.rows[0].body.extras.OFFERING_ATTRIBUTES, exact)
  })
})

describe("1688 mirror push — `fila` explícita y ACK condicional (temp DB)", () => {
  const date = todayISO()

  it("página dispersa: sort_order = fila real de cada fila, y sin `fila` el legacy sigue igual", async () => {
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "1688 filas" })

    // 3 trabajadas de 5 con una `omitted` y una `pending` en el medio: la
    // forma que antes salía en 2 páginas y hoy va en una sola dispersa.
    const table = mirrorTable1688([
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "D1", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Omitted_Hard_Match", product: "X1", site: "AR", start: `${date} 09:06:00`, end: `${date} 09:06:30` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Soft_match", product: "D2", site: "AR", start: `${date} 09:10:00`, end: `${date} 09:15:00` },
      { user: "Juan Perez", status: "Pending", timDay: date, result: "Found", product: "P1", site: "AR", start: `${date} 09:20:00`, end: `${date} 09:25:00` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Not_found", product: "D3", site: "AR", start: `${date} 09:30:00`, end: `${date} 09:34:00` },
    ])
    const built = buildPushRows1688(table)
    assert.equal(built.kept, 3)
    const pages = groupPages(diffState(new Map(), built.rows))
    assert.equal(pages.length, 1, "las 3 filas trabajadas en una sola página")
    // filas del espejo 2, 4, 6: no contiguas.
    assert.deepEqual([pages[0].desdeFila, pages[0].hastaFila], [2, 6])
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 4, 6])

    const { insertadas } = await postPages(task.id, pages)
    assert.equal(insertadas, 3)
    const stored = (await listAllSheetRows(task.id)).sort((a, b) => a.sortOrder - b.sortOrder)
    assert.deepEqual(stored.map((r) => r.sortOrder), [2, 4, 6], "slot = fila real, no offset de página")

    // Legacy sin `fila`: `desdeFila + index` intacto.
    const legacy = await callPush({
      planilla: task.id,
      desdeFila: 50,
      hastaFila: 51,
      filas: [
        { mail: "Juan Perez", inicio: `${date} 11:00:00`, fin: `${date} 11:05:00` },
        { mail: "Juan Perez", inicio: `${date} 11:10:00`, fin: `${date} 11:15:00` },
      ],
    })
    assert.equal(legacy.status, 200)
    const all = (await listAllSheetRows(task.id)).map((r) => r.sortOrder).sort((a, b) => a - b)
    assert.deepEqual(all, [2, 4, 6, 50, 51])
  })

  it("ACK: colisiones sin reasignar NO persisten la página; el ok sí (reenvío no-op)", async () => {
    // Gate de ACK por la vía directa (200).
    assert.equal(ackDirect({ ok: true, colisiones: 0, slotsReasignados: 0 }).acked, true)
    const lost = ackDirect({ ok: true, colisiones: 3, slotsReasignados: 1 })
    assert.equal(lost.acked, false)
    assert.match(lost.reason, /colisiones 3 > reasignadas 1/)
    assert.equal(ackDirect({ ok: true, colisiones: 3, slotsReasignados: 3 }).acked, true)

    // Gate de ACK por la vía del intake (202 + status): sólo `done` ack.
    assert.equal(ackJob({ known: true, status: "done", result: "3 insertadas, 1 fechas encoladas" }).acked, true)
    assert.equal(ackJob({ known: true, status: "pending", result: "" }).acked, false)
    assert.equal(ackJob({ known: true, status: "running", result: "" }).acked, false)
    assert.equal(ackJob({ known: true, status: "error", result: "boom" }).acked, false)
    assert.equal(ackJob({ known: false, status: "", result: null }).acked, false)
    assert.equal(
      ackJob({ known: true, status: "done", result: "3 insertadas, 2 colisiones (+1 reasignadas)" }).acked,
      false,
      "colisión sin reasignar = fila perdida = NO ack",
    )
    assert.equal(
      ackJob({ known: true, status: "done", result: "3 insertadas, 2 colisiones (+2 reasignadas)" }).acked,
      true,
    )

    // Extremo a extremo: confirmada → clave guardada → 0 changed → 0 páginas.
    await seedUser("user-a", "sup-a")
    await insertMember("user-a", { name: "Juan Perez", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
    const task = await insertTask("user-a", { title: "1688 ack" })
    const built = buildPushRows1688(mirrorTable1688([
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Hard_match", product: "K1", site: "AR", start: `${date} 09:00:00`, end: `${date} 09:05:00` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Omitted_Hard_Match", product: "X1", site: "AR", start: `${date} 09:06:00`, end: `${date} 09:06:30` },
      { user: "Juan Perez", status: "Completed", timDay: date, result: "Soft_match", product: "K2", site: "AR", start: `${date} 09:10:00`, end: `${date} 09:15:00` },
    ]))
    const pages = groupPages(diffState(new Map(), built.rows))
    assert.deepEqual(pages[0].filas.map((f) => f.fila), [2, 4])

    assert.equal((await postPages(task.id, pages)).insertadas, 2)
    const state = new Map<string, string>()
    if (ackDirect({ ok: true, colisiones: 0, slotsReasignados: 0 }).acked) {
      for (const r of pages[0].rows) state.set(r.key, r.hash)
    }
    assert.equal(state.size, 2)
    assert.equal(diffState(state, built.rows).length, 0, "nada changed: 0 POSTs")
    assert.equal((await postPages(task.id, pages)).insertadas, 0, "reenvío byte-idéntico = 0 inserts")
  })
})
