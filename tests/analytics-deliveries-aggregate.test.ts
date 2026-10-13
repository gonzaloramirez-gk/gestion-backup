/**
 * W1 — deliveries range aggregate foundation (change
 * `deliveries-range-aggregate`).
 *
 * Covers the migration 077 DDL, the JS boot backfill and the shared key
 * normalization helper:
 *   - `normalizeDeliveryUsername(" ÑANDÚ ") === "ñandú"`, and it DIFFERS from
 *     SQLite `lower(trim(...))` (ASCII-only) — the reason the population is JS.
 *   - non-ASCII uppercase usernames collapse to ONE aggregate key.
 *   - backfill is idempotent (guard): second run changes nothing.
 *   - re-running the 077 DDL is a no-op.
 *
 * Pattern: node:test + temp-file libsql (tests/helpers/db.ts). Run with
 * `--test-force-exit` (Windows libsql native finalizer).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { backfillDeliveryDaily } from "@/lib/db/backfill-delivery-daily"
import { MIGRATIONS_DIR } from "@/lib/db/paths"
import { query } from "@/lib/db/query"
import {
  deleteInitiative,
  listDeliveriesByRange,
  upsertDeliveriesBatch,
  upsertDelivery,
  upsertInitiative,
} from "@/lib/db/repos/initiatives"
import type { InitiativeDeliveryDailyRow } from "@/lib/db/schema"
import { addDays } from "@/lib/domain/date"
import { foldDeliveryDaily, foldDeliveryDailyTotals, foldDeliveryHourly, type DeliveryDailyRawRow } from "@/lib/domain/delivery-daily"
import { normalizeDeliveryUsername } from "@/lib/domain/seguimiento"
import { getInitiativeAnalytics, getInitiativeAnalyticsFromRaw, type InitiativeAnalytics } from "@/lib/services/analytics"
import { formatDuration } from "@/components/feature/seguimiento/format"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const SCHEMA = "initiative-alpha"

type RawDelivery = {
  eventId: number
  taskId: string
  rpcUsername: string
  rpcFullName?: string | null
  submittedAt: string
  artDate: string
  durationSeconds: number
  attemptNumber?: number
}

/** Raw insert into `initiative_deliveries` with an explicit art_date. */
async function insertRawDelivery(delivery: RawDelivery): Promise<void> {
  await db.execute({
    sql: `INSERT INTO initiative_deliveries
            (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at,
             art_date, duration_seconds, attempt_number)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      delivery.eventId,
      SCHEMA,
      delivery.taskId,
      delivery.rpcUsername,
      delivery.rpcFullName ?? null,
      delivery.submittedAt,
      delivery.artDate,
      delivery.durationSeconds,
      delivery.attemptNumber ?? 1,
    ],
  })
}

async function readAggregate(): Promise<InitiativeDeliveryDailyRow[]> {
  return query<InitiativeDeliveryDailyRow>(
    `SELECT art_date, schema_id, rpc_username, done_count, retry_count,
            sum_duration, rpc_full_name, last_submitted_at, first_start_at, sum_valid_duration
     FROM initiative_delivery_daily
     ORDER BY art_date, schema_id, rpc_username`,
  )
}

function checksum(rows: InitiativeDeliveryDailyRow[]): string {
  return rows
    .map(
      (row) =>
        `${row.art_date}|${row.schema_id}|${row.rpc_username}|${row.done_count}|${row.retry_count}|${row.sum_duration}|${row.rpc_full_name}|${row.last_submitted_at}`,
    )
    .join("\n")
}

describe("W1 key normalization", () => {
  it("normalizes with JS trim().toLowerCase(), unlike SQLite lower()", async () => {
    assert.equal(normalizeDeliveryUsername(" ÑANDÚ "), "ñandú")

    const sql = await query<{ k: string }>("SELECT lower(trim(?)) AS k", [" ÑANDÚ "])
    // SQLite lower() only folds ASCII: Ñ and Ú stay uppercase, so the result
    // diverges from the JS path (which yields "ñandú").
    assert.equal(sql[0].k, "ÑandÚ", "SQLite lower() is ASCII-only")
    assert.notEqual(sql[0].k, normalizeDeliveryUsername(" ÑANDÚ "))
  })

  it("collapses ÑANDÚ and ñandú into ONE aggregate key", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await insertRawDelivery({
      eventId: 1,
      taskId: "task-1",
      rpcUsername: "ÑANDÚ",
      rpcFullName: "Ñandú Pérez",
      submittedAt: "2026-08-10T12:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 104,
    })
    await insertRawDelivery({
      eventId: 2,
      taskId: "task-2",
      rpcUsername: "ñandú",
      submittedAt: "2026-08-10T13:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 10,
    })

    const result = await backfillDeliveryDaily(db)
    assert.equal(result.rows, 1, "one key for both casings")

    const rows = await readAggregate()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].rpc_username, "ñandú")
    assert.equal(rows[0].done_count, 2)
  })
})

describe("W1 boot backfill", () => {
  it("starts empty after boot and folds raw rows on the first run", async () => {
    // The app boot (testDb → init) already ran the backfill on an empty table.
    assert.equal((await readAggregate()).length, 0)

    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await insertRawDelivery({
      eventId: 10,
      taskId: "task-1",
      rpcUsername: "ana",
      rpcFullName: "Ana",
      submittedAt: "2026-08-10T12:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 104,
    })
    await insertRawDelivery({
      eventId: 11,
      taskId: "task-1",
      rpcUsername: "ana",
      rpcFullName: "Ana",
      submittedAt: "2026-08-10T12:30:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 60,
      attemptNumber: 2,
    })
    await insertRawDelivery({
      eventId: 12,
      taskId: "task-2",
      rpcUsername: "ana",
      submittedAt: "2026-08-11T12:00:00.000Z",
      artDate: "2026-08-11",
      durationSeconds: 20,
    })

    const first = await backfillDeliveryDaily(db)
    assert.equal(first.skippedRun, false)
    assert.equal(first.rows, 2, "one key per (art_date, schema_id, username)")

    const rows = await readAggregate()
    const day1 = rows.find((row) => row.art_date === "2026-08-10")
    assert.ok(day1)
    assert.equal(day1.done_count, 1)
    assert.equal(day1.retry_count, 1, "attempt 2 is a retry, not a new task")
    assert.equal(day1.sum_duration, 60, "duration comes from the attempt-2 winner")
    assert.equal(day1.last_submitted_at, "2026-08-10T12:30:00.000Z")
    assert.equal(day1.rpc_full_name, "Ana")
  })

  it("second run is a no-op (guard) — count and checksum unchanged", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await insertRawDelivery({
      eventId: 20,
      taskId: "task-1",
      rpcUsername: "ana",
      submittedAt: "2026-08-10T12:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 104,
    })

    const first = await backfillDeliveryDaily(db)
    assert.equal(first.rows, 1)
    const before = await readAggregate()
    assert.equal(before.length, 1)

    const second = await backfillDeliveryDaily(db)
    const after = await readAggregate()

    assert.equal(second.skippedRun, true)
    assert.equal(second.rows, 0)
    assert.equal(after.length, before.length)
    assert.equal(checksum(after), checksum(before))
  })
})

describe("W1 migration 077", () => {
  it("boot created the table and re-running the DDL is a no-op", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await insertRawDelivery({
      eventId: 30,
      taskId: "task-1",
      rpcUsername: "ana",
      submittedAt: "2026-08-10T12:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 104,
    })
    await backfillDeliveryDaily(db)

    const before = await readAggregate()
    assert.ok(before.length > 0)

    const migrationSql = readFileSync(
      join(MIGRATIONS_DIR, "077_initiative_delivery_daily.sql"),
      "utf8",
    )
    await db.executeMultiple(migrationSql)
    await db.executeMultiple(migrationSql)

    const after = await readAggregate()
    assert.equal(after.length, before.length)
    assert.equal(checksum(after), checksum(before))
  })
})

// ---------------------------------------------------------------------------
// Parity harness (W3 read switch + W5 guards)
// ---------------------------------------------------------------------------

const PARITY_SCHEMAS = ["aggregate-alpha", "aggregate-beta", "aggregate-gamma"] as const
const PARITY_START = "2026-08-26"
const PARITY_DAYS = 17

/**
 * Deterministic dataset spanning 17 art_date days, 3 initiatives and several
 * members, exercising: mixed `…T…Z` / ` …+00` timestamps, a second attempt, a
 * non-ASCII uppercase username, and a member delivering in two initiatives
 * the same day. Every row goes through `upsertDelivery`, so the aggregate is
 * maintained by the W2 write path (not backfilled).
 */
async function seedParityFixture(): Promise<{ days: string[]; schemas: string[] }> {
  await upsertInitiative({ schemaId: PARITY_SCHEMAS[0], name: "Alpha" })
  await upsertInitiative({ schemaId: PARITY_SCHEMAS[1], name: "Beta" })
  await upsertInitiative({ schemaId: PARITY_SCHEMAS[2], name: "Gamma" })
  const schemas = [...PARITY_SCHEMAS]
  const days: string[] = []
  let eventId = 1000
  for (let i = 0; i < PARITY_DAYS; i += 1) {
    const day = addDays(PARITY_START, i)
    days.push(day)
    const schema = schemas[i % schemas.length]
    // ana: one task per day, ISO `…Z`.
    await upsertDelivery({ eventId: eventId++, schemaId: schema, taskId: `ana-${i}`, rpcUsername: "ana", rpcFullName: "Ana Álvarez", submittedAt: `${day}T12:00:00.000Z`, durationSeconds: 100 + i })
    // bruno: same day, legacy ` …+00` format (mixed formats within a day).
    await upsertDelivery({ eventId: eventId++, schemaId: schema, taskId: `bruno-${i}`, rpcUsername: "bruno", rpcFullName: "Bruno Báez", submittedAt: `${day} 12:05:00+00`, durationSeconds: 200 + i })
    // ana delivering in a SECOND initiative on the same day.
    if (i % 4 === 0) {
      await upsertDelivery({ eventId: eventId++, schemaId: schemas[(i + 1) % schemas.length], taskId: `ana-cross-${i}`, rpcUsername: "ana", rpcFullName: "Ana Álvarez", submittedAt: `${day}T14:00:00.000Z`, durationSeconds: 90 })
    }
    // a manufactured second attempt (counts stay exact; retry +1).
    if (i === 3) {
      await upsertDelivery({ eventId: eventId++, schemaId: schema, taskId: `ana-${i}`, rpcUsername: "ana", rpcFullName: "Ana Álvarez", submittedAt: `${day}T12:10:00.000Z`, durationSeconds: 55, attemptNumber: 2 })
    }
    // non-ASCII uppercase username that must collapse with its lowercase twin.
    if (i === 5) {
      await upsertDelivery({ eventId: eventId++, schemaId: schemas[2], taskId: `nandu-upper-${i}`, rpcUsername: "ÑANDÚ", rpcFullName: "Ñandú Ñuñoa", submittedAt: `${day}T13:00:00.000Z`, durationSeconds: 70 })
      await upsertDelivery({ eventId: eventId++, schemaId: schemas[2], taskId: `nandu-lower-${i}`, rpcUsername: "ñandú", rpcFullName: "Ñandú Ñuñoa", submittedAt: `${day}T13:05:00.000Z`, durationSeconds: 71 })
    }
  }
  return { days, schemas }
}

/** TOLERANT duration contract: `|a − b| ≤ 1e-9 s` AND relative `≤ 1e-12`. */
function assertNear(actual: number | null, expected: number | null, label: string): void {
  if (actual === null || expected === null) {
    assert.equal(actual, expected, `${label} (null parity)`)
    return
  }
  const abs = Math.abs(actual - expected)
  const denominator = Math.max(Math.abs(actual), Math.abs(expected))
  const rel = denominator === 0 ? 0 : abs / denominator
  assert.ok(abs <= 1e-9, `${label}: |${actual} − ${expected}| = ${abs} exceeds 1e-9 s`)
  assert.ok(rel <= 1e-12, `${label}: relative ${rel} exceeds 1e-12`)
}

/** HARD-EXACT counts + identity; TOLERANT duration-derived values. */
function assertAnalyticsParity(aggregate: InitiativeAnalytics, raw: InitiativeAnalytics, label: string): void {
  assert.equal(aggregate.desde, raw.desde, `${label}: desde`)
  assert.equal(aggregate.hasta, raw.hasta, `${label}: hasta`)
  assert.equal(aggregate.schemaId, raw.schemaId, `${label}: schemaId`)
  assert.equal(aggregate.totalDeliveries, raw.totalDeliveries, `${label}: totalDeliveries`)

  assert.deepEqual(aggregate.daily.map((p) => p.date), raw.daily.map((p) => p.date), `${label}: daily dates`)
  raw.daily.forEach((point, index) => {
    const mine = aggregate.daily[index]
    assert.equal(mine.doneCount, point.doneCount, `${label}: daily[${point.date}].doneCount`)
    assert.equal(mine.retryCount, point.retryCount, `${label}: daily[${point.date}].retryCount`)
    assertNear(mine.avgElapsedSeconds, point.avgElapsedSeconds, `${label}: daily[${point.date}].avgElapsedSeconds`)
    assert.equal(
      formatDuration(mine.avgElapsedSeconds),
      formatDuration(point.avgElapsedSeconds),
      `${label}: daily[${point.date}] rendered duration`,
    )
  })

  assert.deepEqual(
    aggregate.members.map((m) => m.rpcUsername),
    raw.members.map((m) => m.rpcUsername),
    `${label}: member usernames (no extra/missing entry)`,
  )
  raw.members.forEach((member, index) => {
    const mine = aggregate.members[index]
    assert.equal(mine.memberId, member.memberId, `${label}: ${member.rpcUsername}.memberId`)
    assert.equal(mine.displayName, member.displayName, `${label}: ${member.rpcUsername}.displayName`)
    assert.equal(mine.email, member.email, `${label}: ${member.rpcUsername}.email`)
    assert.equal(mine.matchVia, member.matchVia, `${label}: ${member.rpcUsername}.matchVia`)
    assert.equal(mine.tasks, member.tasks, `${label}: ${member.rpcUsername}.tasks`)
    assert.equal(mine.retries, member.retries, `${label}: ${member.rpcUsername}.retries`)
    assert.equal(mine.daysActive, member.daysActive, `${label}: ${member.rpcUsername}.daysActive`)
    assert.equal(mine.lastActivity, member.lastActivity, `${label}: ${member.rpcUsername}.lastActivity`)
    assertNear(mine.avgElapsedSeconds, member.avgElapsedSeconds, `${label}: ${member.rpcUsername}.avgElapsedSeconds`)
    assert.equal(
      formatDuration(mine.avgElapsedSeconds),
      formatDuration(member.avgElapsedSeconds),
      `${label}: ${member.rpcUsername} rendered duration`,
    )
  })

  assert.deepEqual(
    aggregate.byInitiative.map((b) => [b.schemaId, b.initiativeName]),
    raw.byInitiative.map((b) => [b.schemaId, b.initiativeName]),
    `${label}: byInitiative (schema + catalog name)`,
  )
  raw.byInitiative.forEach((breakdown, index) => {
    const mine = aggregate.byInitiative[index]
    assert.equal(mine.doneCount, breakdown.doneCount, `${label}: ${breakdown.schemaId}.doneCount`)
    assert.equal(mine.retryCount, breakdown.retryCount, `${label}: ${breakdown.schemaId}.retryCount`)
    assertNear(mine.avgElapsedSeconds, breakdown.avgElapsedSeconds, `${label}: ${breakdown.schemaId}.avgElapsedSeconds`)
    assert.equal(
      formatDuration(mine.avgElapsedSeconds),
      formatDuration(breakdown.avgElapsedSeconds),
      `${label}: ${breakdown.schemaId} rendered duration`,
    )
  })
}

describe("W3/W5 parity — aggregate read vs the raw path", () => {
  it("matches the raw path for every art_date, the full range and ?schema= variants", async () => {
    const { days, schemas } = await seedParityFixture()
    assert.equal(days.length, 17, "fixture must span the 17 art_date days")

    const desde = days[0]
    const hasta = days[days.length - 1]
    assertAnalyticsParity(
      await getInitiativeAnalytics(desde, hasta),
      await getInitiativeAnalyticsFromRaw(desde, hasta),
      "Todas",
    )

    for (const day of days) {
      assertAnalyticsParity(
        await getInitiativeAnalytics(day, day),
        await getInitiativeAnalyticsFromRaw(day, day),
        `day ${day}`,
      )
    }

    for (const schemaId of schemas.slice(0, 2)) {
      assertAnalyticsParity(
        await getInitiativeAnalytics(desde, hasta, schemaId),
        await getInitiativeAnalyticsFromRaw(desde, hasta, schemaId),
        `schema ${schemaId}`,
      )
    }
  })

  it("incremental write-path maintenance equals a full fold of the raw rows", async () => {
    await seedParityFixture()
    const raw = await query<DeliveryDailyRawRow>(
      `SELECT art_date, schema_id, rpc_username, task_id, rpc_full_name,
              submitted_at, duration_seconds, attempt_number
       FROM initiative_deliveries`,
    )
    const render = (row: { art_date: string; schema_id: string; rpc_username: string; done_count: number; retry_count: number; sum_duration: number }) =>
      `${row.art_date}|${row.schema_id}|${row.rpc_username}|${row.done_count}|${row.retry_count}|${row.sum_duration}`

    const expected = foldDeliveryDaily(raw).map(render).sort()
    const actual = (await readAggregate()).map(render).sort()
    assert.deepEqual(actual, expected, "incremental recompute must equal the canonical full fold")
  })

  it("non-ASCII uppercase username maps to ONE key and ONE member in both paths", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ÑANDÚ", rpcFullName: "Ñandú Ñuñoa", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 70 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ñandú", rpcFullName: "Ñandú Ñuñoa", submittedAt: "2026-08-10T13:00:00.000Z", durationSeconds: 71 })

    const rows = await readAggregate()
    assert.equal(rows.length, 1, "one aggregate key for both casings")
    assert.equal(rows[0].rpc_username, "ñandú")
    assert.equal(rows[0].done_count, 2)

    const aggregate = await getInitiativeAnalytics("2026-08-10", "2026-08-10")
    const raw = await getInitiativeAnalyticsFromRaw("2026-08-10", "2026-08-10")
    assert.equal(aggregate.members.length, 1)
    assert.deepEqual(aggregate.members.map((m) => m.rpcUsername), raw.members.map((m) => m.rpcUsername))
    assert.equal(aggregate.members[0].rpcUsername, "ñandú")
    assert.equal(aggregate.members[0].tasks, 2)
  })

  it("lastActivity folds MILLISECONDS — the lexicographic max is NOT the answer (RISK 1)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    // Same member/day: the ` …+00` string is LEXICOGRAPHICALLY LARGER but
    // chronologically EARLIER than the `…T…Z` one.
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t-late", rpcUsername: "carol", rpcFullName: "Carol", submittedAt: "2026-09-01 09:00:00+00", durationSeconds: 10 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t-early", rpcUsername: "carol", rpcFullName: "Carol", submittedAt: "2026-09-01T08:00:00.000Z", durationSeconds: 20 })

    assert.ok("2026-09-01T08:00:00.000Z" > "2026-09-01 09:00:00+00", "fixture must diverge lexicographically")
    assert.ok(new Date("2026-09-01 09:00:00+00").getTime() > new Date("2026-09-01T08:00:00.000Z").getTime())

    const aggregate = await getInitiativeAnalytics("2026-09-01", "2026-09-01")
    const raw = await getInitiativeAnalyticsFromRaw("2026-09-01", "2026-09-01")
    const carol = aggregate.members.find((m) => m.rpcUsername === "carol")
    assert.equal(carol?.lastActivity, "2026-09-01 09:00:00+00", "ms-max, never string-max")
    assert.equal(raw.members.find((m) => m.rpcUsername === "carol")?.lastActivity, carol?.lastActivity)
  })

  it("ms-tie between two winners keeps the SAME string in both paths (RISK 1 tie-break)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })

    // Two DIFFERENT tasks, same user/day: each is a subgroup winner, so both
    // are candidate `lastActivity`s. The strings DIFFER but parse to the SAME
    // epoch millisecond — the one case the ms-max rule cannot resolve on value
    // alone, where the paths fall through to their row order. Prod has 0 such
    // ties today (see explore #1580): this is a guard, not a bug fix.
    const lexSmaller = "2026-09-01T08:00:00.000Z"
    const lexLarger = "2026-09-01T08:00:00Z"
    assert.notEqual(lexSmaller, lexLarger)
    assert.equal(
      new Date(lexSmaller).getTime(),
      new Date(lexLarger).getTime(),
      "fixture must be a REAL ms tie",
    )
    assert.ok(lexSmaller < lexLarger, "fixture must diverge lexicographically")

    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t-lex-first", rpcUsername: "dora", rpcFullName: "Dora", submittedAt: lexSmaller, durationSeconds: 10 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t-lex-second", rpcUsername: "dora", rpcFullName: "Dora", submittedAt: lexLarger, durationSeconds: 20 })

    const aggregate = await getInitiativeAnalytics("2026-09-01", "2026-09-01")
    const raw = await getInitiativeAnalyticsFromRaw("2026-09-01", "2026-09-01")
    const mine = aggregate.members.find((m) => m.rpcUsername === "dora")
    const theirs = raw.members.find((m) => m.rpcUsername === "dora")

    // Both paths strict-`>` on ms, then fall through to their row order:
    //   - RAW keeps the covering-index order (schema_id, event_id) through a
    //     STABLE ms sort, so event 1 (lexSmaller) is the first winner seen;
    //   - the AGGREGATE stores the key's ms-max winner re-derived in
    //     `ORDER BY submitted_at` (lex) order, also the lex-smaller string.
    // The fixture aligns both orders (event 1 is index-first AND lex-first),
    // which is why the tie resolves identically. If a future tie ever put the
    // lex-smaller string on the later event, the two orders would disagree —
    // this guard pins today's agreement.
    assert.equal(theirs?.lastActivity, lexSmaller, "raw tie-break = first row in the raw read order")
    assert.equal(mine?.lastActivity, lexSmaller, "aggregate tie-break = lex-smaller submitted_at in the key")
    assert.equal(mine?.lastActivity, theirs?.lastActivity, "both paths must resolve the ms tie to the SAME string")
  })

  it("rpc_full_name is single-valued per username (invariant first-wins parity rests on — RISK 2)", async () => {
    await seedParityFixture()
    const offenders = await query<{ rpc_username: string }>(
      `SELECT rpc_username FROM initiative_deliveries
       GROUP BY rpc_username
       HAVING COUNT(DISTINCT trim(COALESCE(rpc_full_name, ''))) > 1`,
    )
    assert.deepEqual(offenders, [], "a username with two effective full names breaks first-wins parity")
  })

  it("raw callers keep the 074 range-cover index and day-scoped behavior", async () => {
    const index = await query<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_initiative_deliveries_range_cover'",
    )
    assert.equal(index.length, 1, "idx_initiative_deliveries_range_cover must survive")

    const plan = await query<{ detail: string }>(
      "EXPLAIN QUERY PLAN SELECT d.* FROM initiative_deliveries d WHERE d.art_date >= ? AND d.art_date <= ?",
      ["2026-08-01", "2026-08-31"],
    )
    assert.match(plan.map((row) => row.detail).join(" | "), /idx_initiative_deliveries_range_cover/)

    const { days } = await seedParityFixture()
    const rows = await listDeliveriesByRange(days[0], days[0])
    assert.ok(rows.length > 0)
    assert.ok(rows.every((row) => row.art_date === days[0]), "raw read stays day-scoped (behaviorally unchanged)")
  })

  it("analytics reads the aggregate, and ?schema= uses its covering index", async () => {
    const select =
      "SELECT d.art_date, d.schema_id, d.rpc_username, d.done_count, d.retry_count, d.sum_duration, " +
      "d.rpc_full_name, d.last_submitted_at, i.name AS initiative_name " +
      "FROM initiative_delivery_daily d LEFT JOIN initiatives i ON i.schema_id = d.schema_id "

    const globalPlan = await query<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${select} WHERE d.art_date >= ? AND d.art_date <= ?`,
      ["2026-08-01", "2026-08-31"],
    )
    const globalDetail = globalPlan.map((row) => row.detail).join(" | ")
    // `initiative_delivery_daily` is WITHOUT ROWID, so the art_date range scan
    // is the table's own PK b-tree — SQLite reports it as PRIMARY KEY, not by
    // table name. The decisive signals are that it is NOT the raw table/index.
    assert.match(globalDetail, /PRIMARY KEY/)
    assert.doesNotMatch(globalDetail, /initiative_deliveries/)
    assert.doesNotMatch(globalDetail, /idx_initiative_deliveries_/)

    const schemaPlan = await query<{ detail: string }>(
      `EXPLAIN QUERY PLAN ${select} WHERE d.art_date >= ? AND d.art_date <= ? AND d.schema_id = ?`,
      ["2026-08-01", "2026-08-31", "aggregate-alpha"],
    )
    assert.match(
      schemaPlan.map((row) => row.detail).join(" | "),
      /idx_initiative_delivery_daily_schema_date/,
    )
  })

  it("rebuild from raw is idempotent when the write path populated it (no marker yet)", async () => {
    await seedParityFixture()
    const before = await readAggregate()
    // Boot folded nothing (raw was empty at boot), so no completion marker
    // exists: the next run REBUILDS from raw instead of skipping, and the
    // rebuild must reproduce the exact same aggregate.
    const run = await backfillDeliveryDaily(db)
    assert.equal(run.skippedRun, false)
    assert.equal(run.rows, before.length)
    assert.equal(checksum(await readAggregate()), checksum(before))

    // Once the run wrote the marker, the following run is skipped.
    const again = await backfillDeliveryDaily(db)
    assert.equal(again.skippedRun, true)
    assert.equal(again.rows, 0)
  })
})

// ---------------------------------------------------------------------------
// SUGGESTION 4 — backfill atomicity: the guard is a COMPLETION MARKER
// ---------------------------------------------------------------------------

describe("backfill completion marker (atomicity)", () => {
  it("completes a PARTIAL table when the completion marker is absent", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await insertRawDelivery({
      eventId: 1,
      taskId: "t1",
      rpcUsername: "ana",
      submittedAt: "2026-08-10T12:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 100,
    })
    await insertRawDelivery({
      eventId: 2,
      taskId: "t2",
      rpcUsername: "ana",
      submittedAt: "2026-08-11T12:00:00.000Z",
      artDate: "2026-08-11",
      durationSeconds: 50,
    })

    // Simulate a crash between the 500-row insert chunks of the FIRST boot: a
    // PARTIAL aggregate with NO completion marker. The old "any rows exist"
    // guard would have seen this row and skipped forever (silent under-count).
    await db.execute({
      sql: `INSERT INTO initiative_delivery_daily
              (art_date, schema_id, rpc_username, done_count, retry_count,
               sum_duration, rpc_full_name, last_submitted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: ["2026-08-10", SCHEMA, "ana", 1, 0, 100, null, "2026-08-10T12:00:00.000Z"],
    })
    assert.equal((await readAggregate()).length, 1, "fixture must start partial")

    const run = await backfillDeliveryDaily(db)
    assert.equal(run.skippedRun, false, "no marker => the run must rebuild")
    assert.equal(run.rows, 2)

    const after = await readAggregate()
    assert.deepEqual(
      after.map((row) => row.art_date),
      ["2026-08-10", "2026-08-11"],
      "the missing day is added and the partial day is re-derived",
    )

    const day10 = after.find((row) => row.art_date === "2026-08-10")
    const day11 = after.find((row) => row.art_date === "2026-08-11")
    assert.equal(day10?.first_start_at, "2026-08-10T11:58:20.000Z", "12:00:00 − 100 s (rebuild writes 103)")
    assert.equal(day11?.first_start_at, "2026-08-11T11:59:10.000Z", "12:00:00 − 50 s")

    const marker = await query<{ value: string }>(
      "SELECT value FROM initiative_delivery_daily_meta WHERE key = ?",
      ["backfill-complete"],
    )
    assert.equal(marker.length, 1, "marker written only after the rebuild completes")
  })

  it("skips a completed backfill (marker present) and leaves the aggregate untouched", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await insertRawDelivery({
      eventId: 1,
      taskId: "t1",
      rpcUsername: "ana",
      submittedAt: "2026-08-10T12:00:00.000Z",
      artDate: "2026-08-10",
      durationSeconds: 100,
    })

    const first = await backfillDeliveryDaily(db)
    assert.equal(first.skippedRun, false, "first run populates and marks complete")
    const before = checksum(await readAggregate())

    const second = await backfillDeliveryDaily(db)
    assert.equal(second.skippedRun, true, "marker present => skipped")
    assert.equal(second.rows, 0)
    assert.equal(checksum(await readAggregate()), before)
  })
})

describe("103 first_start_at — primera tarea del día por (día, schema, usuario)", () => {
  it("fold: MIN start among winners, with the attempt-2 winner and no cross-midnight spans (pure)", () => {
    const totals = foldDeliveryDailyTotals([
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T12:00:00.000Z", duration_seconds: 100, attempt_number: 1 },
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t2", rpc_full_name: null, submitted_at: "2026-08-10T13:00:00.000Z", duration_seconds: 300, attempt_number: 1 },
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T12:30:00.000Z", duration_seconds: 40, attempt_number: 2 },
      // Fin 00:30 ART, inicio 22:30 ART del día anterior (03:30Z − 2 h): el span
      // cruza la medianoche ART, así que la regla `toInterval` lo excluye.
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t3", rpc_full_name: null, submitted_at: "2026-08-10T03:30:00.000Z", duration_seconds: 7200, attempt_number: 1 },
    ])
    assert.equal(totals.done_count, 3)
    assert.equal(totals.first_start_at, "2026-08-10T12:29:20.000Z", "start del winner attempt-2 de t1")
  })

  it("fold: null when EVERY winner crosses midnight ART", () => {
    const totals = foldDeliveryDailyTotals([
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T03:30:00.000Z", duration_seconds: 7200, attempt_number: 1 },
    ])
    assert.equal(totals.first_start_at, null)
  })

  it("write path persists first_start_at (migración 103) and the boot backfill rewrites it", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    let rows = await readAggregate()
    assert.equal(rows[0].first_start_at, "2026-08-10T11:58:20.000Z", "12:00:00 − 100 s")

    // Fila "legacy" sin la columna 103 (NULL) y sin marcador → el backfill
    // reconstruye desde el crudo y la pisa.
    await db.execute({
      sql: `INSERT INTO initiative_delivery_daily
              (art_date, schema_id, rpc_username, done_count, retry_count,
               sum_duration, rpc_full_name, last_submitted_at, first_start_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
      args: ["2026-08-09", SCHEMA, "ana", 1, 0, 60, null, "2026-08-09T12:00:00.000Z"],
    })
    await db.execute("DELETE FROM initiative_delivery_daily_meta WHERE key = 'backfill-complete'")
    const run = await backfillDeliveryDaily(db)
    assert.equal(run.skippedRun, false, "sin marcador el rebuild corre")
    rows = await readAggregate()
    assert.equal(rows.length, 1, "la fila manual stale desaparece en el rebuild")
    assert.equal(rows[0].first_start_at, "2026-08-10T11:58:20.000Z")
  })
})

describe("104 sum_valid_duration — bruto sin tareas abiertas de un día para otro", () => {
  it("fold: excluye del bruto válido la entrega que cruza la medianoche ART", () => {
    const totals = foldDeliveryDailyTotals([
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T12:00:00.000Z", duration_seconds: 100, attempt_number: 1 },
      // Abierta de un día para el otro: fin 00:30 ART, inicio 22:30 ART del día anterior.
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t2", rpc_full_name: null, submitted_at: "2026-08-10T03:30:00.000Z", duration_seconds: 7200, attempt_number: 1 },
    ])
    assert.equal(totals.sum_duration, 7300, "el bruto crudo conserva la suma histórica")
    assert.equal(totals.sum_valid_duration, 100, "solo la ganadora con span válido")
  })

  it("write path y rebuild del backfill persisten el bruto válido", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-10T03:30:00.000Z", durationSeconds: 7200 })
    let rows = await readAggregate()
    assert.equal(rows[0].sum_duration, 7300)
    assert.equal(rows[0].sum_valid_duration, 100, "la abierta no cuenta en el válido")

    await db.execute("DELETE FROM initiative_delivery_daily_meta WHERE key = 'backfill-complete'")
    const run = await backfillDeliveryDaily(db)
    assert.equal(run.skippedRun, false, "sin marcador el rebuild corre")
    rows = await readAggregate()
    assert.equal(rows[0].sum_valid_duration, 100, "el rebuild re-deriva el bruto válido")
  })
})

describe("105 initiative_delivery_hourly — % de trabajo por hora", () => {
  it("fold: atribuye la duración válida a la hora ART del INICIO y excluye cruces de medianoche", () => {
    const rows = foldDeliveryHourly([
      // Válida: subt. 12:00Z con 100 s → inicio 11:58:20Z = 08:58 ART → hora 8.
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t1", rpc_full_name: null, submitted_at: "2026-08-10T12:00:00.000Z", duration_seconds: 100, attempt_number: 1 },
      // Abierta de un día para otro: cruza la medianoche ART → excluida.
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", task_id: "t2", rpc_full_name: null, submitted_at: "2026-08-10T03:30:00.000Z", duration_seconds: 7200, attempt_number: 1 },
    ])
    assert.deepEqual(rows, [
      { art_date: "2026-08-10", schema_id: "s", rpc_username: "ana", hour: 8, seconds: 100 },
    ])
  })

  it("write path maintains the hourly aggregate (migración 105)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    const rows = await query<{ hour: number; seconds: number }>(
      "SELECT hour, seconds FROM initiative_delivery_hourly WHERE schema_id = ?",
      [SCHEMA],
    )
    assert.deepEqual(
      rows.map((row) => [Number(row.hour), Number(row.seconds)]),
      [[8, 100]],
    )
  })
})

describe("106 initiative_user_time_days — unión por día/iniciativa/usuario", () => {
  it("write path: el recompute mantiene la unión efectiva y su payload", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 3600 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-10T11:30:00.000Z", durationSeconds: 3600 })
    const rows = await query<{ union_seconds: number; intervals_json: string }>(
      "SELECT union_seconds, intervals_json FROM initiative_user_time_days WHERE scope_id = ? AND user_key = 'ana'",
      [SCHEMA],
    )
    assert.equal(rows.length, 1)
    assert.equal(Number(rows[0].union_seconds), 5400, "unión 1 h 30, no 2 h")
    assert.equal(rows[0].intervals_json, "[[27000,32400]]")

    // El rebuild del backfill (marcador reseteado) re-deriva el agregado.
    await db.execute("DELETE FROM initiative_delivery_daily_meta WHERE key = 'backfill-complete'")
    const run = await backfillDeliveryDaily(db)
    assert.equal(run.skippedRun, false)
    const after = await query<{ union_seconds: number }>(
      "SELECT union_seconds FROM initiative_user_time_days WHERE scope_id = ? AND user_key = 'ana'",
      [SCHEMA],
    )
    assert.equal(Number(after[0].union_seconds), 5400)
  })
})

describe("W2 write-path maintenance", () => {
  it("upsertDelivery moving a delivery between days updates BOTH partitions", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", rpcFullName: "Ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    assert.deepEqual((await readAggregate()).map((row) => [row.art_date, row.rpc_username]), [["2026-08-10", "ana"]])

    // SAME (schema_id, event_id) re-submitted on another day → art_date moves.
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", rpcFullName: "Ana", submittedAt: "2026-08-12T12:00:00.000Z", durationSeconds: 100 })

    const rows = await readAggregate()
    assert.deepEqual(rows.map((row) => [row.art_date, row.rpc_username]), [["2026-08-12", "ana"]], "old partition cleared, new one written")
  })

  it("upsertDeliveriesBatch moving deliveries updates both partitions", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-10T12:05:00.000Z", durationSeconds: 120 })

    await upsertDeliveriesBatch([
      { eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-11T12:00:00.000Z", durationSeconds: 100 },
      { eventId: 2, schemaId: SCHEMA, taskId: "t2", rpcUsername: "ana", submittedAt: "2026-08-11T12:05:00.000Z", durationSeconds: 120 },
    ])

    const rows = await readAggregate()
    assert.deepEqual(rows.map((row) => row.art_date), ["2026-08-11"])
    assert.equal(rows[0].done_count, 2, "same key (day, schema, user) holds both tasks")
  })

  it("deleteInitiative leaves no stale aggregate rows", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertInitiative({ schemaId: "other-schema", name: "Other" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    await upsertDelivery({ eventId: 1, schemaId: "other-schema", taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    assert.equal((await readAggregate()).length, 2)

    await deleteInitiative(SCHEMA)

    const rows = await readAggregate()
    assert.equal(rows.filter((row) => row.schema_id === SCHEMA).length, 0, "no stale rows for the deleted schema")
    assert.equal(rows.filter((row) => row.schema_id === "other-schema").length, 1, "other schemas untouched")
  })

  it("a manufactured attempt_number=2 keeps counts exact (winner re-derived, never a delta)", async () => {
    await upsertInitiative({ schemaId: SCHEMA, name: "Alpha" })
    await upsertDelivery({ eventId: 1, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:00:00.000Z", durationSeconds: 100 })
    const before = (await readAggregate())[0]
    assert.equal(before.done_count, 1)
    assert.equal(before.retry_count, 0)
    assert.equal(before.sum_duration, 100)

    await upsertDelivery({ eventId: 2, schemaId: SCHEMA, taskId: "t1", rpcUsername: "ana", submittedAt: "2026-08-10T12:30:00.000Z", durationSeconds: 40, attemptNumber: 2 })

    const after = (await readAggregate())[0]
    assert.equal(after.done_count, 1, "counts are attempt-agnostic")
    assert.equal(after.retry_count, 1, "the extra attempt is a retry")
    assert.equal(after.sum_duration, 40, "duration comes from the attempt-2 winner")
  })
})
