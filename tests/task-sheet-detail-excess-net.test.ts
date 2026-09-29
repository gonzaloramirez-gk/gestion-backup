/**
 * Header de `/tasks/[id]` NETO del exceso justificado (cierre del residual
 * 2026-09-25, regla exacta punto 5):
 *
 * - `pendingTaskDayLibres` (pura, sin BD): `libres = baches pendientes +
 *   exceso pendiente + fuera de período`; el exceso justificado por período
 *   (anclaje 083) resta del término exceso neto (capeado, nunca negativo); el
 *   fuera de período queda íntegro (no justificable).
 * - `TaskSheetDetail` (chip por miembro, render estático): con exceso
 *   justificado descuenta; sin justificaciones el número no cambia.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { pendingTaskDayLibres } from "@/lib/domain/baches"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import type { Task } from "@/lib/domain"

const DATE = "2026-09-24"

describe("pendingTaskDayLibres: libres = baches pendientes + exceso pendiente + fuera de período", () => {
  it("sin justificados el número no cambia (bruto intacto)", () => {
    const counted = { bacheSeconds: 1560, excessNetSeconds: 2400, offPeriodSeconds: 780 }
    const pending = pendingTaskDayLibres(counted, 0, 0)
    assert.equal(pending.pendingBacheSeconds, 1560)
    assert.equal(pending.pendingExcessSeconds, 2400)
    assert.equal(pending.pendingLibresSeconds, 1560 + 2400 + 780)
    assert.equal(pending.justifiedTotalSeconds, 0)
  })

  it("exceso justificado descuenta solo del término exceso (bache y fuera intactos)", () => {
    const counted = { bacheSeconds: 1560, excessNetSeconds: 2400, offPeriodSeconds: 780 }
    const pending = pendingTaskDayLibres(counted, 0, 600)
    assert.equal(pending.pendingBacheSeconds, 1560)
    assert.equal(pending.pendingExcessSeconds, 1800)
    assert.equal(pending.pendingLibresSeconds, 1560 + 1800 + 780)
    assert.equal(pending.justifiedTotalSeconds, 600)
  })

  it("caso del usuario: baches 26 + exceso 40 − justificados (5 bache + 10 exceso)", () => {
    const counted = { bacheSeconds: 1560, excessNetSeconds: 2400, offPeriodSeconds: 0 }
    const pending = pendingTaskDayLibres(counted, 300, 600)
    assert.equal(pending.pendingLibresSeconds, 1260 + 1800)
    assert.equal(pending.justifiedTotalSeconds, 900)
  })

  it("capea al término (apilado rancio nunca deja pendiente negativo)", () => {
    const counted = { bacheSeconds: 600, excessNetSeconds: 300, offPeriodSeconds: 0 }
    const pending = pendingTaskDayLibres(counted, 9999, 9999)
    assert.equal(pending.pendingBacheSeconds, 0)
    assert.equal(pending.pendingExcessSeconds, 0)
    assert.equal(pending.pendingLibresSeconds, 0)
    assert.equal(pending.justifiedTotalSeconds, 900)
  })
})

/** Task mínima para montar el detalle (planilla vinculada, sin sync). */
function fixtureTask(): Task {
  return {
    id: "task-1",
    createdBy: "user-1",
    title: "Planilla test",
    sheetUrl: "https://docs.google.com/spreadsheets/d/abc/edit#gid=0",
    lastSyncedAt: null,
    lastSyncError: null,
    gapThresholdSeconds: 600,
    maxGapToleranceSeconds: 120,
    createdAt: "2026-09-24T00:00:00.000Z",
    archivedAt: null,
    sheetColumnMap: null,
    sheetCsvHash: null,
  } as Task
}

function fixtureProps(justifiedExcessByMemberDate?: Map<string, Map<string, number>>) {
  const members = [
    {
      taskId: "task-1",
      memberId: "m-1",
      sheetUser: "ext_test",
      memberName: "Test User",
      celula: null,
      picture: null,
    },
  ]
  const stats = new Map([
    ["m-1", new Map([[DATE, { done: 3 }]])],
  ])
  const pauseTotals = new Map([
    [
      "m-1",
      new Map([
        [
          DATE,
          {
            count: 4,
            excessCount: 3,
            bacheCount: 1,
            seconds: 3960,
            bacheSeconds: 1560,
            excessNetSeconds: 2400,
            offPeriodSeconds: 0,
          },
        ],
      ]),
    ],
  ])
  return {
    task: fixtureTask(),
    members,
    stats,
    elapsed: new Map(),
    gaps: new Map(),
    gapDetails: new Map(),
    intensity: new Map(),
    goalViews: [],
    pauseTotals,
    ...(justifiedExcessByMemberDate ? { justifiedExcessByMemberDate } : null),
    hideOwnFilters: true,
    desde: DATE,
    hasta: DATE,
  }
}

describe("TaskSheetDetail: chip por miembro neto de exceso justificado", () => {
  it("sin justificaciones el número no cambia (1h 6m brutos)", () => {
    const html = renderToStaticMarkup(createElement(TaskSheetDetail, fixtureProps()))
    assert.match(html, /1h 6m/)
    assert.doesNotMatch(html, /justificados/)
  })

  it("con exceso justificado descuenta (56m pendientes, tooltip con justificados)", () => {
    const justified = new Map([["m-1", new Map([[DATE, 600]])]])
    const html = renderToStaticMarkup(createElement(TaskSheetDetail, fixtureProps(justified)))
    // 3960 − 600 = 3360 s = 56m.
    assert.match(html, /56m/)
    assert.doesNotMatch(html, /1h 6m/)
    assert.match(html, /justificados/)
  })
})
