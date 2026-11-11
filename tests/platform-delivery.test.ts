import { describe, it } from "node:test"
import assert from "node:assert/strict"

import { normalizeDeliveredTaskRow } from "@/lib/domain/platform-delivery"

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
