/**
 * Sheet row dedupe product-aware (baches-overtime-in-tarea 2026-09-30).
 *
 * Offline libsql temp files via tests/helpers/db (no network, no real CSV
 * fetch — rows inserted directly, same shape the CSV/ingest paths persist):
 * - the narrow render projection carries `product_id`;
 * - same-product identical spans collapse to one (empty product → span-only);
 *   distinct non-empty products are kept (lot-batch);
 * - the intra bache is deduped too and reaches the overview listing.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, listSheetRowSpansByDates } from "@/lib/db/repos/task-sheets"
import {
  buildGapDetails,
  buildIntraBacheDetails,
  dedupeIdenticalRowSpans,
} from "@/lib/services/task-sheets"
import { getSupervisorBachesOverview } from "@/lib/services/baches-overview"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-30"
const WEEK_FROM = "2026-09-29"
const WEEK_TO = "2026-10-05"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, { name, role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })
  return member.id
}

function spanRow(memberId: string, start: string, end: string, sortOrder: number, productId?: string | null) {
  return {
    memberId,
    date: DAY,
    result: "done",
    timestampStart: `${DAY} ${start}`,
    timestampEnd: `${DAY} ${end}`,
    elapsedSeconds: 60,
    sortOrder,
    ...(productId !== undefined ? { productId } : {}),
  }
}

describe("sheet-row-dedup-product — narrow SELECT carries product_id", () => {
  it("listSheetRowSpansByDates returns productId without widening payload", async () => {
    await seedUser("u1", "u1", "Alfa")
    const ana = await seedMember("u1", "Ana Perez")
    const task = await insertTask("u1", { title: "M6", maxGapToleranceSeconds: 180 })
    await insertSheetRows(task.id, [spanRow(ana, "10:00:00", "10:13:00", 1, "P1")])
    const spans = await listSheetRowSpansByDates(task.id, [DAY])
    assert.equal(spans.length, 1)
    assert.equal(spans[0].productId, "P1")
  })
})

describe("sheet-row-dedup-product — product-aware key", () => {
  it("same product + identical span collapses to one", () => {
    const rows = [
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: "P1" },
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: "P1" },
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:30:00`, timestampEnd: `${DAY} 10:40:00`, productId: "P1" },
    ]
    const deduped = dedupeIdenticalRowSpans(rows as never)
    assert.equal(deduped.length, 2)
    const gaps = buildGapDetails(rows as never, 0, new Map(), Infinity, 0).get("m1")?.get(DAY) ?? []
    // Only the real inter gap survives (no 0s phantom from the duplicate pair).
    assert.ok(!gaps.some((g) => g.seconds === 0))
    assert.equal(gaps.length, 1)
  })

  it("empty product fallback span-only still collapses", () => {
    const rows = [
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: null },
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: "" },
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00` },
    ]
    assert.equal(dedupeIdenticalRowSpans(rows as never).length, 1)
  })

  it("distinct non-empty products kept (lot-batch)", () => {
    const rows = [
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: "P1" },
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: "P2" },
    ]
    assert.equal(dedupeIdenticalRowSpans(rows as never).length, 2)
  })

  it("whitespace product trims to fallback (no false split)", () => {
    const rows = [
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: "  " },
      { memberId: "m1", date: DAY, timestampStart: `${DAY} 10:00:00`, timestampEnd: `${DAY} 10:10:00`, productId: null },
    ]
    assert.equal(dedupeIdenticalRowSpans(rows as never).length, 1)
  })
})

describe("sheet-row-dedup-product — Martina via DB + overview (intra dedup)", () => {
  it("A 780s duplicated → one 600s intra bache; B 755s → 575s cortito, deduped once each", async () => {
    await seedUser("u-m6", "martina-owner", "Célula 5")
    const martina = await seedMember("u-m6", "Martina Lapenta")
    const task = await insertTask("u-m6", { title: "M6", maxGapToleranceSeconds: 180 })
    // A (780 s → remanente 600 → BACHE) duplicated across MLB+MLM (same product).
    await insertSheetRows(task.id, [
      spanRow(martina, "10:00:00", "10:13:00", 1, "A-780"),
      spanRow(martina, "10:00:00", "10:13:00", 2, "A-780"),
      // B (755 s → remanente 575 → CORTITO) duplicated the same way; starts 2 min
      // after A so the inter gap (120 s ≤ M) is ignored.
      spanRow(martina, "10:15:00", "10:27:35", 3, "B-755"),
      spanRow(martina, "10:15:00", "10:27:35", 4, "B-755"),
    ])
    const spans = await listSheetRowSpansByDates(task.id, [DAY])
    assert.equal(spans.length, 4, "insert-only rows persist (dedupe is read-time)")
    const baches = buildIntraBacheDetails(spans, 180)
    const list = baches.get(martina)?.get(DAY) ?? []
    assert.equal(list.length, 1, "only A is a bache, counted once")
    assert.equal(list[0].seconds, 600)

    const groups = (await getSupervisorBachesOverview("u-m6", WEEK_FROM, WEEK_TO)).groups
    const person = groups.flatMap((g) => g.persons).find((p) => p.displayName === "Martina Lapenta")
    assert.ok(person, "Martina listed in overview")
    const entry = person.tasks.find((t) => t.taskId === task.id)
    assert.ok(entry)
    // One intra bache (600 s) + B's cortito (575 s); no double count.
    assert.equal(entry.bacheCount, 1)
    assert.equal(entry.excessSeconds, 575)
    assert.equal(entry.totalSeconds, 600 + 575)
  })
})
