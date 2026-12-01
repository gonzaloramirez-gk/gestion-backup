import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  summarizeJustificationsBySupervisor,
  supervisorDisplayName,
} from "@/lib/domain/pm-justifications"

const supervisors = [
  { id: "s-gonza", username: "gonzalo.ramirez@grupokelsoft.com", celula: "5" },
  { id: "s-martin", username: "martin.lopez@grupokelsoft.com", celula: "3" },
  { id: "s-sin", username: "sin.justificar@grupokelsoft.com", celula: "7" },
]

const groups = [
  {
    supervisorId: "s-gonza",
    supervisorName: "gonzalo.ramirez@grupokelsoft.com",
    users: [
      {
        justifications: [
          { minutes: 10, gapDate: "2026-11-30", status: "active" },
          { minutes: 5, gapDate: "2026-11-29", status: "active" },
          { minutes: 7, gapDate: "2026-11-28", status: "voided" },
        ],
      },
    ],
  },
  {
    supervisorId: "s-martin",
    supervisorName: "martin.lopez@grupokelsoft.com",
    users: [
      {
        justifications: [{ minutes: 20, gapDate: "2026-11-30", status: "active" }],
      },
    ],
  },
]

describe("pm justifications summary", () => {
  it("lists every supervisor, including zeros, and counts only active rows", () => {
    const rows = summarizeJustificationsBySupervisor(supervisors, groups)

    assert.equal(rows.length, 3)
    assert.equal(rows[0].supervisorId, "s-gonza")
    assert.equal(rows[0].activeCount, 2)
    assert.equal(rows[0].voidedCount, 1)
    assert.equal(rows[0].minutes, 15)
    assert.equal(rows[0].lastDate, "2026-11-30")
    assert.ok(rows[0].group)

    const martin = rows.find((row) => row.supervisorId === "s-martin")
    assert.ok(martin)
    assert.equal(martin.activeCount, 1)
    assert.equal(martin.minutes, 20)
    assert.equal(martin.lastDate, "2026-11-30")

    const empty = rows.find((row) => row.supervisorId === "s-sin")
    assert.ok(empty)
    assert.equal(empty.activeCount, 0)
    assert.equal(empty.group, null)
  })

  it("filters by cell without losing the zero rows of that cell", () => {
    const rows = summarizeJustificationsBySupervisor(supervisors, groups, "7")
    assert.equal(rows.length, 1)
    assert.equal(rows[0].supervisorId, "s-sin")
    assert.equal(rows[0].activeCount, 0)
  })

  it("keeps orphan authors so their justifications are not hidden", () => {
    const rows = summarizeJustificationsBySupervisor(supervisors, [
      ...groups,
      {
        supervisorId: "s-deleted",
        supervisorName: "borrado@grupokelsoft.com",
        users: [{ justifications: [{ minutes: 3, gapDate: "2026-11-27", status: "active" }] }],
      },
    ])
    assert.equal(rows.some((row) => row.supervisorId === "s-deleted"), true)
  })

  it("formats the username like the navbar", () => {
    assert.equal(supervisorDisplayName("gonzalo.ramirez@grupokelsoft.com"), "Gonzalo Ramirez")
  })
})
