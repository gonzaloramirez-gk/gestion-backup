/**
 * Shipping push — contract proof (TEMP DBs only, tests/helpers/db).
 *
 * Pins the exact contract apps-script/shipping-sync-and-push.gs depends on:
 * push rows WITHOUT result info default to `done` with elapsed computed from
 * the inicio→fin pair (server derives everything; the .gs only gates
 * IS_COMPLETED + combines Fecha+hora). Uses the 2 real sample rows
 * (ana.videla 10:06:36→10:07:16 = 40s, 10:07:48→10:08:46 = 58s).
 *
 * - 2 rows in → 2 `done` rows out (elapsed 40/58, slots 2/3, no result column
 *   anywhere), stats done=2 with avg 49s, byte-identical resend → 0 inserts.
 * - Planilla resolves by TITLE "Shipping" (the string prod carries), like 1688.
 *
 * Zero writes to data/tracker.db: every case runs on a fresh temp file.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import { POST } from "@/app/api/ingest/sheets/route"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import {
  listAllSheetRows,
  listStatsAllTime,
  upsertTaskSheetMember,
} from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const SECRET = "test-shipping-push-secret"

beforeEach(async () => {
  await resetDb()
  await testDb()
  process.env.SHEETS_INGEST_SECRET = SECRET
})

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

/** The 2 real sample rows as the .gs sends them (Fecha+hora already combined). */
function shippingBody() {
  return {
    planilla: "Shipping",
    desdeFila: 2,
    hastaFila: 3,
    filas: [
      { mail: "ana.videla", inicio: "2026-09-17 10:06:36", fin: "2026-09-17 10:07:16", extras: {} },
      { mail: "ana.videla", inicio: "2026-09-17 10:07:48", fin: "2026-09-17 10:08:46", extras: {} },
    ],
  }
}

describe("shipping push — no-result rows default to done (temp DB)", () => {
  it("inserts 2 done rows with elapsed 40/58, stats done=2, resend dedupes to 0", async () => {
    const member = await insertMember("user-a", {
      name: "Ana Videla",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask("user-a", {
      title: "Shipping",
      sheetUrl: "https://docs.google.com/spreadsheets/d/shipping-smoke/edit?gid=0",
    })
    await upsertTaskSheetMember(task.id, member.id, "ana.videla")

    const first = await callPush(shippingBody())
    assert.equal(first.status, 200)
    assert.equal(first.json.ok, true)
    assert.equal(first.json.insertadas, 2)
    assert.deepEqual(first.json.fechasRecalculadas, ["2026-09-17"])

    const rows = (await listAllSheetRows(task.id)).sort((a, b) =>
      String(a.timestampStart ?? "").localeCompare(String(b.timestampStart ?? "")),
    )
    assert.equal(rows.length, 2)
    assert.deepEqual(
      rows.map((r) => ({
        date: r.date,
        result: r.result,
        start: r.timestampStart,
        end: r.timestampEnd,
        elapsed: r.elapsedSeconds,
      })),
      [
        { date: "2026-09-17", result: "done", start: "2026-09-17 10:06:36", end: "2026-09-17 10:07:16", elapsed: 40 },
        { date: "2026-09-17", result: "done", start: "2026-09-17 10:07:48", end: "2026-09-17 10:08:46", elapsed: 58 },
      ],
    )

    const stats = await listStatsAllTime(task.id, [member.id])
    const done = stats.filter((s) => s.result === "done")
    assert.equal(done.length, 1)
    assert.equal(done[0].date, "2026-09-17")
    assert.equal(done[0].count, 2)
    assert.equal(done[0].avgElapsedSeconds, 49)
    assert.equal(done[0].rowsWithElapsed, 2)
    // 32s entre fin (10:07:16) e inicio (10:08:46) bajo el piso: sin bache.
    assert.equal(done[0].gapCount ?? 0, 0)

    const second = await callPush(shippingBody())
    assert.equal(second.status, 200)
    assert.equal(second.json.ok, true)
    assert.equal(second.json.insertadas, 0)
  })
})
