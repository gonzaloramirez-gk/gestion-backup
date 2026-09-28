/**
 * Chip por miembro SIN alcance (`/tasks/[id]` unscoped) NETO de entrada
 * (cierre del residual 2026-09-25):
 *
 * - Con bulk `pauseTotals` + exceso justificado descuenta DESDE LA CARGA, sin
 *   esperar a expandir (misma fórmula `pendingTaskDayLibres`: baches
 *   pendientes + exceso pendiente + fuera de período).
 * - Sin justificaciones idéntico al bruto (no cambia).
 * - Fallback a legacy bache-only SOLO si la lectura falló (`pauseTotals`
 *   ausente) — nunca como estado normal.
 *
 * Se monta con `hideOwnFilters` + `desde/hasta` para rango determinista (el
 * cálculo del chip es idéntico en standalone: solo cambia la fuente del
 * `range`, no la fórmula).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import type { Task } from "@/lib/domain"

const DATE = "2026-09-24"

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

const COUNTED = {
  count: 4,
  excessCount: 3,
  bacheCount: 1,
  seconds: 3960,
  bacheSeconds: 1560,
  excessNetSeconds: 2400,
  offPeriodSeconds: 0,
}

function baseProps(overrides: Record<string, unknown> = {}) {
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
  const stats = new Map([["m-1", new Map([[DATE, { done: 3 }]])]])
  return {
    task: fixtureTask(),
    members,
    stats,
    elapsed: new Map(),
    gaps: new Map(),
    gapDetails: new Map(),
    intensity: new Map(),
    goalViews: [],
    hideOwnFilters: true,
    desde: DATE,
    hasta: DATE,
    ...overrides,
  }
}

describe("TaskSheetDetail unscoped: chip neto desde la carga (bulk pauseTotals)", () => {
  it("con exceso justificado descuenta de entrada, sin expandir (56m, tooltip)", () => {
    const pauseTotals = new Map([["m-1", new Map([[DATE, COUNTED]])]])
    const justified = new Map([["m-1", new Map([[DATE, 600]])]])
    const html = renderToStaticMarkup(
      createElement(TaskSheetDetail, baseProps({ pauseTotals, justifiedExcessByMemberDate: justified })),
    )
    // 3960 − 600 = 3360 s = 56m (formatHours).
    assert.match(html, /56m/)
    assert.doesNotMatch(html, /1h 6m/)
    assert.match(html, /justificados/)
  })

  it("sin justificaciones idéntico al bruto (1h 6m, sin tooltip)", () => {
    const pauseTotals = new Map([["m-1", new Map([[DATE, COUNTED]])]])
    const html = renderToStaticMarkup(createElement(TaskSheetDetail, baseProps({ pauseTotals })))
    assert.match(html, /1h 6m/)
    assert.doesNotMatch(html, /justificados/)
  })

  it("incluye fuera de período íntegro (bruto 1h 19m con 780s off-period)", () => {
    const countedOff = { ...COUNTED, seconds: 4740, offPeriodSeconds: 780 }
    const pauseTotals = new Map([["m-1", new Map([[DATE, countedOff]])]])
    const html = renderToStaticMarkup(createElement(TaskSheetDetail, baseProps({ pauseTotals })))
    // 4740 s = 79m = 1h 19m.
    assert.match(html, /1h 19m/)
  })
})

describe("TaskSheetDetail unscoped: fallback legacy SOLO ante fallo", () => {
  it("sin pauseTotals (bulk falló) usa el stat bache-only legacy (26m)", () => {
    const gaps = new Map([
      [
        "m-1",
        new Map([
          [
            DATE,
            {
              taskId: "task-1",
              memberId: "m-1",
              date: DATE,
              result: "done",
              count: 3,
              gapCount: 1,
              totalGapSeconds: 1560,
              maxGapSeconds: 1560,
              coverageStart: `${DATE} 08:00:00`,
              coverageEnd: `${DATE} 18:00:00`,
            },
          ],
        ]),
      ],
    ])
    const html = renderToStaticMarkup(createElement(TaskSheetDetail, baseProps({ gaps })))
    // Legacy bache-only: 1560 s = 26m.
    assert.match(html, /26m/)
    assert.doesNotMatch(html, /justificados/)
  })

  it("con pauseTotals el legacy NO manda (neto 1h 6m, no 26m)", () => {
    const pauseTotals = new Map([["m-1", new Map([[DATE, COUNTED]])]])
    const gaps = new Map([
      [
        "m-1",
        new Map([
          [
            DATE,
            {
              taskId: "task-1",
              memberId: "m-1",
              date: DATE,
              result: "done",
              count: 3,
              gapCount: 1,
              totalGapSeconds: 1560,
              maxGapSeconds: 1560,
              coverageStart: `${DATE} 08:00:00`,
              coverageEnd: `${DATE} 18:00:00`,
            },
          ],
        ]),
      ],
    ])
    const html = renderToStaticMarkup(
      createElement(TaskSheetDetail, baseProps({ pauseTotals, gaps })),
    )
    // Neto nuevo modelo (exceso incluido): 1h 6m, no el legacy 26m.
    assert.match(html, /1h 6m/)
  })
})
