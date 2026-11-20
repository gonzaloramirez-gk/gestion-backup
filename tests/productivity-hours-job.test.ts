/**
 * Daily safety net for the productivity switch (P2).
 *
 * The job closes intervals left open on a PREVIOUS ART day at 23:59:59 of their
 * own day (reason `auto_stale`), and must leave today's open interval alone.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { mutate, query } from "@/lib/db/query"
import { listOpenProductivityIntervals } from "@/lib/db/repos/productivity-hours"
import { runSyncJobByName } from "@/lib/services/sync-jobs"
import { resetDb, testDb } from "./helpers/db"

const JOB_NOW = new Date("2026-11-18T13:00:00.000Z") // 10:00 ART

async function insertOpen(id: string, date: string, startedAt: string): Promise<void> {
  await mutate(
    `INSERT INTO productivity_hours
       (id, person_id, started_date, started_at, ended_at, closed_reason, source,
        created_by_user_id, created_at, updated_at, voided_at)
     VALUES (?, 'person-job', ?, ?, NULL, NULL, 'self', 'person:person-job', ?, ?, NULL)`,
    [id, date, startedAt, startedAt, startedAt],
  )
}

describe("productivity-stale job", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("closes an interval opened on a previous day at that day's end", async () => {
    await insertOpen("ph-prev", "2026-11-17", "2026-11-17T21:00:00.000Z")
    const result = await runSyncJobByName("productivity-stale", JOB_NOW)
    assert.equal(result.ok, true)
    assert.equal(result.due, true)
    assert.equal((await listOpenProductivityIntervals()).length, 0)
    const rows = await query<{ ended_at: string; closed_reason: string }>(
      "SELECT ended_at, closed_reason FROM productivity_hours WHERE id = 'ph-prev'",
    )
    assert.equal(rows[0].closed_reason, "auto_stale")
    assert.equal(rows[0].ended_at, "2026-11-18T02:59:59.000Z")
  })

  it("leaves today's open interval untouched", async () => {
    await insertOpen("ph-today", "2026-11-18", "2026-11-18T12:30:00.000Z")
    const result = await runSyncJobByName("productivity-stale", JOB_NOW)
    assert.equal(result.ok, true)
    const open = await listOpenProductivityIntervals()
    assert.equal(open.length, 1)
    assert.equal(open[0].id, "ph-today")
  })
})
