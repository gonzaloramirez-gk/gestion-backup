/**
 * Cross-surface invariant for bache/excess minutes (fix 2026-09-25).
 *
 * The bug: for the same (person, day) the header showed 60 min pending while
 * the modal rows summed 66 (26 bache + 40 excess). Root cause: the header's
 * justified split (`timelineGapSplit`) discounted the seconds of EVERY gap
 * flagged `justified`, including sub-10-min pieces of a justified parent
 * window that the classifier had already excluded from the bache term (R4.3
 * parent gate). The modal rows (deliveries via `buildSingleModalGaps`) were
 * right; the header was 6 min short.
 *
 * These tests pin the invariant with TWO independent derivations:
 *   A) header: `buildDayTimeline(rows)` → `timelinePauseReconcile`
 *   B) modal rows: `buildSingleModalGaps(rows)` over the SAME deliveries
 * plus the canonical `summarizePauseSplit` engine and the source assertions
 * that every surface goes through the canonical helpers.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { buildDayTimeline } from "@/lib/domain/seguimiento"
import { countCountedPauses, summarizePauseSplit } from "@/lib/domain/baches"
import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import { MemberTimeline, timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import { reconcileFooterTotals, type ExcessJustifyReconcile } from "@/components/feature/baches/excess-by-period"

const DAY = "2026-09-25"
const TOL = 120

type Row = { taskId: string; startH: number; startM: number; endH: number; endM: number }

/**
 * Day (ART): two pending baches (15' + 11') and a 35'-wall inter gap
 * 10:55→11:30 split by the 11:00–11:15 break into a 5' piece (excess, parent
 * gated) + a 15' piece (bache). The parent window is justified, so BOTH pieces
 * travel justified — the exact shape that used to over-discount the header.
 */
const ROWS: Row[] = [
  { taskId: "t1", startH: 10, startM: 17, endH: 10, endM: 21 },
  { taskId: "t2", startH: 10, startM: 36, endH: 10, endM: 40 },
  { taskId: "t3", startH: 10, startM: 51, endH: 10, endM: 55 },
  { taskId: "t4", startH: 11, startM: 30, endH: 11, endM: 34 },
]

function deliveries(): InitiativeDeliveryRow[] {
  return ROWS.map((row, index) => {
    const startMs = Date.UTC(2026, 8, 25, row.startH + 3, row.startM)
    const endMs = Date.UTC(2026, 8, 25, row.endH + 3, row.endM)
    return {
      task_id: row.taskId,
      schema_id: "sch-a",
      initiative_name: "Alpha",
      submitted_at: new Date(endMs).toISOString(),
      duration_seconds: Math.round((endMs - startMs) / 1000),
      attempt_number: 1,
      rpc_username: "ana",
      rpc_full_name: "Ana",
      art_date: DAY,
      index,
    } as unknown as InitiativeDeliveryRow
  })
}

const PARENT_KEY = `${DAY}|10:55|11:30`
const JUSTIFIED_KEYS = new Set([PARENT_KEY])

function header() {
  const timeline = buildDayTimeline(deliveries(), { date: DAY, justifiedKeys: JUSTIFIED_KEYS })
  return { timeline, r: timelinePauseReconcile(timeline, TOL) }
}

function modalRows() {
  // `preloadedSwitches: []` = authoritative (no legacy external derivation).
  return buildSingleModalGaps(
    deliveries(),
    DAY,
    [],
    [
      {
        date: DAY,
        from: "10:55",
        to: "11:30",
        minutes: 35,
        justifiedMinutes: 20,
      } as unknown as NonNullable<Parameters<typeof buildSingleModalGaps>[3]>[number],
    ],
    [],
  )
}

describe("cross-surface invariant: header ≡ modal rows for the same day", () => {
  it("the paused justified window does NOT over-discount the bache term", () => {
    const { r } = header()
    // Unidad PADRE (2026-09-25): el padre es bache, así que sus dos tramos
    // (5' + 15' = 20') aportan sus segundos al término bache y sus minutos
    // justificados; nunca se descuenta más que el neto del padre.
    assert.equal(r.justifiedBacheSeconds, 1200, "los dos tramos del padre (5' + 15')")
    assert.equal(r.counted.bacheSeconds, 1200 + 900 + 660, "ventana padre 20' + 15' + 11' pendientes")
    assert.equal(r.pendingBacheSeconds, 1560, "pending bache = 26' (what the rows list)")
  })

  it("header pending bache === modal rows pending bache (independent derivations)", () => {
    const { r } = header()
    const rows = modalRows()
    assert.equal(
      r.pendingBacheSeconds,
      rows.totals.pendingNetSeconds,
      "header bache pendiente == filas del modal bache pendiente",
    )
    assert.equal(rows.totals.pendingNetSeconds, 1560, "15' + 11' = 26'")
    // No pending bache may be hidden: the two pending windows are listed.
    const pending = rows.gaps.filter((gap) => gap.pendingMinutes > 0)
    assert.deepEqual(
      pending.map((gap) => `${gap.from}→${gap.to}`).sort(),
      ["10:21→10:36", "10:40→10:51"],
    )
  })

  it("footer closes with the header (justificados + pendientes = libres)", () => {
    const { r } = header()
    const reconcile: ExcessJustifyReconcile = {
      pendingBacheSeconds: r.pendingBacheSeconds,
      pendingExcessSeconds: r.pendingExcessSeconds,
      justifiedBacheSeconds: r.justifiedBacheSeconds,
      justifiedExcessSeconds: r.justifiedExcessSeconds,
      offPeriodSeconds: r.offPeriodSeconds,
    }
    const footer = reconcileFooterTotals(reconcile)
    assert.equal(footer.pendingSeconds, r.pendingCountedSeconds)
    assert.equal(footer.justifiedSeconds, r.justifiedTotalSeconds)
    assert.equal(footer.libresSeconds, r.counted.seconds)
    assert.equal(footer.libresSeconds, footer.justifiedSeconds + footer.pendingSeconds)
  })

  it("the SSR header and the canonical engine agree on every term", () => {
    const { timeline, r } = header()
    const split = summarizePauseSplit(
      timeline.gaps.map((gap) => ({
        seconds: gap.seconds,
        covered: gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0,
        justified: gap.justified === true,
        ...(gap.parentNetSeconds !== undefined ? { parentNetSeconds: gap.parentNetSeconds } : null),
      })),
      TOL,
    )
    assert.deepEqual(split, {
      counted: r.counted,
      justifiedBacheSeconds: r.justifiedBacheSeconds,
      justifiedExcessSeconds: r.justifiedExcessSeconds,
      pendingBacheSeconds: r.pendingBacheSeconds,
      pendingExcessSeconds: r.pendingExcessSeconds,
      offPeriodSeconds: r.offPeriodSeconds,
      pendingCountedSeconds: r.pendingCountedSeconds,
      justifiedTotalSeconds: r.justifiedTotalSeconds,
      hasJustified: r.hasJustified,
      bacheJustifiedCount: split.bacheJustifiedCount,
    })
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline, artDate: DAY, toleranceSeconds: TOL }),
    )
    assert.match(html, /26 min pendientes/, "el header lista los 26' de las filas")
  })
})

describe("canonical engine: justified split only reaches gaps inside a bache parent", () => {
  it("a justified sub-10 tramo of a bache parent counts; a standalone micro does not", () => {
    const split = summarizePauseSplit(
      [
        { seconds: 1140, justified: true }, // 19' bache justified
        { seconds: 900 }, // 15' pending bache
        { seconds: 660 }, // 11' pending bache
        { seconds: 360, justified: true, parentNetSeconds: 1500 }, // 6' tramo sub-10 del padre bache
        { seconds: 300, justified: true }, // 5' micro sin padre (excluido)
      ],
      TOL,
    )
    assert.equal(split.justifiedBacheSeconds, 1500, "19' del bache + 6' del padre bache")
    assert.equal(split.pendingBacheSeconds, 1560, "26' pending, not 20'")
    // El bug legacy era contar justificados de gaps cuyo PADRE no es bache:
    // sumar los tres daba 1800 y pending 900. El micro de 5' sin padre queda
    // excluido (1800 − 300 = 1500).
    assert.equal(1140 + 360 + 300, 1800)
    assert.notEqual(split.pendingBacheSeconds, 900)
  })

  it("countCountedPauses suma el tramo gated al bache del padre (no lo descarta)", () => {
    const counted = countCountedPauses(
      [
        { seconds: 1140 },
        { seconds: 360, parentNetSeconds: 1500 },
        { seconds: 300 },
      ],
      TOL,
    )
    assert.equal(counted.bacheCount, 1)
    assert.equal(counted.bacheSeconds, 1500)
    assert.equal(counted.excessCount, 1, "el tramo gated de 6' no aporta exceso")
    assert.equal(counted.excessNetSeconds, 180, "solo el tramo de 5' (−120 tol.)")
  })
})

describe("surfaces call the canonical helpers (source assertions)", () => {
  function source(path: string): string {
    return readFileSync(join(process.cwd(), path), "utf8")
  }
  it("header, modal, planilla and pm dashboard converge on the shared layer", () => {
    assert.match(source("components/feature/seguimiento/member-timeline.tsx"), /summarizePauseSplit/)
    assert.match(source("components/feature/seguimiento/seguimiento-view.tsx"), /timelinePauseReconcile/)
    assert.match(source("components/feature/seguimiento/member-dialog.tsx"), /timelinePauseReconcile/)
    assert.match(source("components/feature/baches/excess-by-period.tsx"), /reconcileFooterTotals/)
    assert.match(source("components/feature/task-sheet-detail.tsx"), /pendingTaskDayLibres/)
    assert.match(source("lib/domain/baches.ts"), /export function summarizePauseSplit/)
  })
})
