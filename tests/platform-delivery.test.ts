import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { normalizeDeliveredTaskRow, applySequentialBatchDurations } from "@/lib/domain/platform-delivery"

const BASE = {
  status: "completed",
  assignee_id: "user-1",
  assignee_full_name: "Benjamin Aranda",
  assignee_username: "benjamin.aranda",
  captured_at: "2026-11-11T12:00:00Z",
  completed_at: "2026-11-11T12:05:00Z",
  table_name: "iniciativas_search_1p_legacy",
}

describe("normalizeDeliveredTaskRow — estados que cuentan como entrega", () => {
  it("acepta completed", () => {
    const row = normalizeDeliveredTaskRow({ ...BASE, status: "completed" }, "schema-1")
    assert.ok(row)
    assert.equal(row.submitted_at, BASE.completed_at)
    assert.equal(row.duration_seconds, 300)
  })

  it("acepta approved y la cuenta como entrega", () => {
    const row = normalizeDeliveredTaskRow({ ...BASE, status: "approved" }, "schema-1")
    assert.ok(row)
    assert.equal(row.username, "benjamin.aranda")
    assert.equal(row.submitted_at, BASE.completed_at)
    assert.equal(row.duration_seconds, 300)
  })

  it("normaliza mayúsculas/espacios del status", () => {
    assert.ok(normalizeDeliveredTaskRow({ ...BASE, status: " APPROVED " }, "schema-1"))
  })

  it("NO cuenta pending_approval ni under_review", () => {
    assert.equal(
      normalizeDeliveredTaskRow({ ...BASE, status: "pending_approval" }, "schema-1"),
      null,
    )
    assert.equal(
      normalizeDeliveredTaskRow({ ...BASE, status: "under_review" }, "schema-1"),
      null,
    )
  })
})

describe("applySequentialBatchDurations — lote con la misma captura", () => {
  const row = (overrides: {
    submitted_at: string
    duration_seconds: number
    captured_at?: string
    username?: string
    user_id?: string
  }) => ({
    schema_id: "schema-1",
    user_id: "user-1",
    username: "lola.carratu",
    captured_at: "2026-11-13T12:24:35.000Z",
    ...overrides,
  })

  it("la primera tarea arranca en la captura y cada siguiente en la entrega anterior", () => {
    const rows = applySequentialBatchDurations([
      row({ submitted_at: "2026-11-13T12:41:41.000Z", duration_seconds: 1026 }),
      row({ submitted_at: "2026-11-13T12:42:33.000Z", duration_seconds: 1078 }),
      row({ submitted_at: "2026-11-13T12:44:21.000Z", duration_seconds: 1186 }),
    ])

    assert.deepEqual(
      rows.map((item) => Math.round(Number(item.duration_seconds))),
      [1026, 52, 108],
    )
  })

  it("no mezcla usuarios ni capturas distintas", () => {
    const rows = applySequentialBatchDurations([
      row({ submitted_at: "2026-11-13T12:41:41.000Z", duration_seconds: 1026 }),
      row({ submitted_at: "2026-11-13T12:42:33.000Z", duration_seconds: 1078 }),
      row({
        submitted_at: "2026-11-13T13:00:00.000Z",
        duration_seconds: 120,
        captured_at: "2026-11-13T12:58:00.000Z",
      }),
      row({
        submitted_at: "2026-11-13T12:50:00.000Z",
        duration_seconds: 300,
        user_id: "user-2",
        username: "otro.user",
      }),
    ])

    assert.equal(rows[0].duration_seconds, 1026)
    assert.equal(rows[1].duration_seconds, 52)
    assert.equal(rows[2].duration_seconds, 120)
    assert.equal(rows[3].duration_seconds, 300)
  })
})
