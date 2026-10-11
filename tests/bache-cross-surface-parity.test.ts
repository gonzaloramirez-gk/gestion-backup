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
import { beforeEach, describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Client } from "@libsql/client"

import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import type { DayTimeline, DayTimelineGap, ExternalWorkInterval } from "@/lib/domain/seguimiento"
import { artDateMidnightMs, buildDayTimeline, externalCoverNames, msToArtDaySeconds, toInterval, unionCoverNames } from "@/lib/domain/seguimiento"
import { countCountedPauses, formatBacheMinutes, parseBacheDaySeconds, summarizePauseSplit } from "@/lib/domain/baches"
import { splitByCoverage, summarizeInitiativeDay } from "@/lib/domain/bache-summary"
import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import { MemberTimeline, timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import {
  groupTimelineGapsByExcessBucket,
  reconcileFooterTotals,
  type ExcessJustifyReconcile,
} from "@/components/feature/baches/excess-by-period"
import { resetDb, testDb } from "./helpers/db"
import { buildBusyIndex, buildGapDetails, detectSheetGaps, loadSheetCoverageForMembers } from "@/lib/services/task-sheets"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { listAllSheetRows } from "@/lib/db/repos/task-sheets"
import { todayISO } from "@/lib/domain/date"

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
    // Unidad TRAMO (2026-09-28, header == modal): el padre es bache pero SOLO
    // el tramo que llega a 10 min aporta al término bache (15' = 900 s, la
    // ventana que el modal lista). El tramo de 5' no suma segundos ni
    // justificado — el pendiente sigue siendo 26' (15' + 11' de las filas).
    assert.equal(r.justifiedBacheSeconds, 900, "solo el tramo superviviente de 15'")
    assert.equal(r.counted.bacheSeconds, 900 + 900 + 660, "tramo 15' + 15' + 11' pendientes")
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

describe("canonical engine: tramo unit (header == modal listing)", () => {
  it("a sub-10 tramo of a bache parent is hidden from both terms; a standalone micro too", () => {
    const split = summarizePauseSplit(
      [
        { seconds: 1140, justified: true }, // 19' bache justified
        { seconds: 900 }, // 15' pending bache
        { seconds: 660 }, // 11' pending bache
        { seconds: 360, justified: true, parentNetSeconds: 1500 }, // 6' tramo sub-10 del padre bache: oculto
        { seconds: 300, justified: true }, // 5' micro sin padre (excluido)
      ],
      TOL,
    )
    assert.equal(split.justifiedBacheSeconds, 1140, "solo el bache de 19' (el tramo sub-10 no entra)")
    assert.equal(split.counted.bacheSeconds, 1140 + 900 + 660, "bruto 45' = lo que lista el modal")
    assert.equal(split.pendingBacheSeconds, 1560, "26' pending, not 20'")
    // El bug legacy era contar justificados de gaps cuyo PADRE no es bache:
    // sumar los tres daba 1800 y pending 900. El micro de 5' sin padre queda
    // excluido (1800 − 300 = 1500) y ahora también el tramo sub-10 del padre
    // (1500 − 360 = 1140).
    assert.equal(1140 + 360 + 300, 1800)
    assert.notEqual(split.pendingBacheSeconds, 900)
  })

  it("countCountedPauses drops the gated sub-10 tramo (tramo unit, header == modal)", () => {
    const counted = countCountedPauses(
      [
        { seconds: 1140 },
        { seconds: 360, parentNetSeconds: 1500 },
        { seconds: 300 },
      ],
      TOL,
    )
    assert.equal(counted.bacheCount, 1)
    assert.equal(counted.bacheSeconds, 1140, "solo el tramo que llega a 10 min")
    assert.equal(counted.excessCount, 1, "el tramo gated de 6' no aporta exceso")
    assert.equal(counted.excessNetSeconds, 300, "solo el tramo de 5' (G completo, sin restar M)")
  })
})

describe("bug 21 vs 17: pause-split parent counts the surviving tramo only", () => {
  /**
   * Caso reportado: hueco padre 10:56→11:27 (31' wall) partido por el break
   * 11:00–11:15 en un tramo pre-break de 4' (oculto: el padre es bache) + un
   * tramo superviviente de 12', más 4 cortitos (2' + 2' + 1' + micro 140 s). La
   * unidad PADRE sumaba el padre entero + cortitos; la unidad TRAMO cuenta solo
   * el tramo superviviente bache (12'), y cada cortito aporta su G COMPLETO
   * (modelo 2026-09-30): total 25 min · 5 pausas, lo mismo que lista el modal.
   */
  function splitGap(fromH: number, fromM: number, seconds: number, over: Record<string, unknown> = {}) {
    const fromMs = Date.UTC(2026, 8, 25, fromH + 3, fromM)
    return {
      fromIso: new Date(fromMs).toISOString(),
      toIso: new Date(fromMs + seconds * 1000).toISOString(),
      seconds,
      ...over,
    }
  }

  it("parent split by break counts the surviving tramo + full cortitos (tramo unit)", () => {
    const parentKey = "10:56|11:27"
    const gaps = [
      splitGap(10, 56, 240, { parentNetSeconds: 960, parentKey }), // pre-break 4': oculto (padre bache)
      splitGap(11, 15, 720, { parentNetSeconds: 960, parentKey }), // superviviente 12'
      splitGap(9, 30, 240), // cortito: aporta 240 (4 min, G completo)
      splitGap(10, 0, 240), // cortito: aporta 240 (4 min)
      splitGap(14, 5, 180), // cortito: aporta 180 (3 min)
      splitGap(15, 0, 140), // cortito: aporta 140 (2 min)
    ] as unknown as DayTimelineGap[]
    const timeline = {
      intervals: [],
      gaps: [...gaps],
      lunchWindows: [],
      breakWindows: [],
      coverage: null,
      totals: { workSeconds: 0, gapSeconds: 0, activePct: 0 },
      switches: [],
    } as unknown as DayTimeline
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.counted.bacheSeconds, 720, "solo el tramo superviviente de 12'")
    assert.equal(r.counted.bacheCount, 1)
    assert.equal(r.counted.excessCount, 4, "los 4 cortitos aportan minutos visibles (G completo)")
    assert.equal(r.counted.count, 5, "1 bache + 4 excesos, como las filas del modal")
    assert.equal(r.counted.excessNetSeconds, 800, "240 + 240 + 180 + 140 (G completo)")
    assert.equal(r.counted.seconds, 1520)
    assert.equal(
      r.counted.seconds,
      r.counted.bacheSeconds + r.counted.excessNetSeconds + r.counted.offPeriodSeconds,
    )
    assert.equal(formatBacheMinutes(r.counted.seconds), "25 min", "el header lee lo mismo que el modal")
    // El audit del modal lista exactamente las filas que el header cuenta.
    const audit = groupTimelineGapsByExcessBucket(gaps, DAY, TOL)
    const rows = [...audit.values()].flat()
    assert.equal(rows.length, 4, "4 cortitos (tramos del padre bache quedan fuera)")
    assert.equal(
      rows.reduce((s, gap) => s + gap.excessSeconds, 0),
      800,
      "240 + 240 + 180 + 140 visibles",
    )
    assert.equal(r.counted.excessNetSeconds, 800, "header y audit cierran en el mismo número")
  })
})

describe("surfaces call the canonical helpers (source assertions)", () => {
  function source(path: string): string {
    return readFileSync(join(process.cwd(), path), "utf8")
  }
  it("header, modal, planilla and pm dashboard converge on the shared layer", () => {
    assert.match(source("components/feature/seguimiento/member-timeline.tsx"), /summarizePauseSplit/)
    // Opción A (2026-10-09): el footer del diálogo de planilla se alimenta del
    // reconcile CANÓNICO del server (`stats.reconcile`, el mismo fold que las
    // filas/stats/overview) — la vista NO re-computa pausas en el cliente.
    assert.match(source("components/feature/seguimiento/seguimiento-view.tsx"), /stats\.reconcile/)
    // Opción A, parte 2 (2026-10-09): el header de la timeline también consume
    // los números canónicos del server (render literal, sin re-computar en el
    // cliente) — header, filas, modal y stats muestran lo mismo.
    assert.match(source("components/feature/seguimiento/seguimiento-view.tsx"), /canonicalPause/)
    assert.match(source("components/feature/seguimiento/member-timeline.tsx"), /canonicalPause/)
    assert.ok(
      !source("components/feature/seguimiento/seguimiento-view.tsx").includes("timelinePauseReconcile"),
      "seguimiento-view no re-computa pausas con la timeline en el cliente",
    )
    assert.match(source("components/feature/seguimiento/member-dialog.tsx"), /timelinePauseReconcile/)
    assert.match(source("components/feature/baches/excess-by-period.tsx"), /reconcileFooterTotals/)
    assert.match(source("components/feature/task-sheet-detail.tsx"), /pendingTaskDayLibres/)
    assert.match(source("lib/domain/baches.ts"), /export function summarizePauseSplit/)
    // UNION Mailén 2026-09-28: timeline, lista del diálogo y stats del reporte
    // comparten el veredicto de cobertura (exacto + display truncada).
    assert.match(source("lib/domain/seguimiento.ts"), /export function unionCoverNames/)
    assert.match(source("lib/services/seguimiento.ts"), /unionCoverNames/)
    assert.match(source("components/feature/seguimiento/member-dialog.tsx"), /unionCoverNames/)
    // Cobertura cross-source (root cause Mailén 2026-09-28): el reporte de rango
    // y el diálogo cargan la cobertura de PLANILLA por el MISMO loader compartido
    // (`loadSheetWorkByPersonByDate`), no solo otros schemas Supabase.
    assert.match(source("lib/services/seguimiento.ts"), /loadSheetWorkByPersonByDate/)
    assert.match(source("lib/services/seguimiento.ts"), /listSheetRowsByMembersAndDates/)
    // El overview usa el MISMO predicado del dominio (`unionCoverNames`):
    // overlap exacto O ventana display truncada + idle-filter, idéntico a la
    // timeline / diálogo / reporte.
    assert.match(source("lib/services/baches-overview.ts"), /unionCoverNames/)
  })
})

describe("Mailen 2026-09-28: Celula-5 gap 09:21→10:33 covered by M6 (UNION, ms precision)", () => {
  /**
   * Verified trace: View A (/seguimiento dialog, server switches [] treated as
   * authoritative) listed 1h11 "Entre tareas / Bache largo"; View B
   * (/members/baches overview) listed 0 baches / 1 switch → M6. Same window,
   * same waterfill math — the dialog discarded the local cover.
   * Shape: per-schema rows leaving a 71-min net gap plus M6 cover carrying
   * seconds offsets (non-minute-aligned, as real heartbeats arrive).
   */
  const MAILEN_DAY = "2026-09-28"

  function mailenMs(h: number, m: number, s = 0): number {
    return Date.UTC(2026, 8, 28, h + 3, m, s)
  }

  function mailenRow(
    taskId: string,
    endH: number,
    endM: number,
    endS: number,
    durationSeconds: number,
  ): InitiativeDeliveryRow {
    return {
      task_id: taskId,
      schema_id: "sch-celula-5",
      initiative_name: "Celula 5",
      submitted_at: new Date(mailenMs(endH, endM, endS)).toISOString(),
      duration_seconds: durationSeconds,
      attempt_number: 1,
      rpc_username: "mailen",
      rpc_full_name: "Mailen Sol Cabero",
      art_date: MAILEN_DAY,
    } as unknown as InitiativeDeliveryRow
  }

  // Own-schema heartbeats: t1 ends 09:21:45, t2 starts 10:33:10 → net gap
  // 09:21:45→10:33:10 (4285 s ≈ 71 min, no lunch/break crossing).
  function mailenRows(): InitiativeDeliveryRow[] {
    return [mailenRow("t1", 9, 21, 45, 240), mailenRow("t2", 10, 37, 10, 240)]
  }

  // M6 cover with seconds offsets (09:25:30→10:29:15, material interior overlap).
  function mailenCover(): ExternalWorkInterval[] {
    return [{ startMs: mailenMs(9, 25, 30), endMs: mailenMs(10, 29, 15), initiativeName: "M6" }]
  }

  it("dialog list with authoritative-empty server switches still hits the M6 switch (UNION)", () => {
    const result = buildSingleModalGaps(mailenRows(), MAILEN_DAY, mailenCover(), [], [])
    assert.equal(result.gaps.length, 0, "no bache: M6 covers the window")
    assert.equal(result.switches.length, 1)
    assert.equal(result.switches[0]!.from, "09:21")
    assert.equal(result.switches[0]!.to, "10:33")
    assert.deepEqual(result.switches[0]!.coveredBy, ["M6"])
    assert.equal(result.totals.count, 0)
    assert.equal(result.totals.switchCount, 1)
    // Control: without cover the same window IS a 71-min bache (what View A listed).
    const bare = buildSingleModalGaps(mailenRows(), MAILEN_DAY, [], [], [])
    assert.equal(bare.gaps.length, 1)
    assert.equal(bare.switches.length, 0)
    assert.equal(bare.gaps[0]!.from, "09:21")
    assert.equal(bare.gaps[0]!.to, "10:33")
  })

  it("legacy derivation (no server list) agrees: 0 baches / 1 switch", () => {
    const legacy = buildSingleModalGaps(mailenRows(), MAILEN_DAY, mailenCover(), [])
    assert.equal(legacy.gaps.length, 0)
    assert.equal(legacy.switches.length, 1)
    assert.deepEqual(legacy.switches[0]!.coveredBy, ["M6"])
  })

  it("report header, dialog list and dialog timeline agree (0 pending everywhere)", () => {
    const rows = mailenRows()
    const cover = mailenCover()
    const timeline = buildDayTimeline(rows, { externalWork: cover })
    const covered = timeline.gaps.filter((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.equal(covered.length, 1, "the 71-min gap travels covered in the timeline")
    assert.deepEqual(covered[0]!.coveredByInitiative, ["M6"])
    const r = timelinePauseReconcile(timeline, TOL)
    const modal = buildSingleModalGaps(rows, MAILEN_DAY, cover, [], [])
    assert.equal(r.pendingBacheSeconds, modal.totals.pendingNetSeconds, "header == dialog list")
    assert.equal(modal.totals.pendingNetSeconds, 0, "nothing pending on any surface")
  })

  it("overview predicate on the truncated HH:MM window agrees (switch, whole gap, no prorate)", () => {
    // Same math as the overview merge (coveredByNames over seconds-of-day via
    // parseBacheDaySeconds + strict interior overlap): the M6 seconds-of-day
    // window strictly overlaps the truncated gap interior.
    const cover = mailenCover()[0]!
    const fromSec = parseBacheDaySeconds("09:21")
    const toSec = parseBacheDaySeconds("10:33")
    assert.ok(fromSec !== null && toSec !== null)
    const startSec = msToArtDaySeconds(cover.startMs)
    const endSec = msToArtDaySeconds(cover.endMs)
    assert.ok(startSec < toSec && endSec > fromSec, "strict interior overlap → switch")
    // Same shared helper the dialog uses, on the exact ms range.
    assert.deepEqual(
      externalCoverNames(mailenMs(9, 21, 45), mailenMs(10, 33, 10), mailenCover()),
      ["M6"],
    )
  })
})

describe("Mailén 2026-09-28 follow-up: boundary-tail cover drops the timeline too", () => {
  /**
   * Follow-up del UNION del diálogo: la cobertura M6 es una COLA que termina
   * EXACTA en el inicio ms del hueco (cambio contiguo de iniciativa 09:20:00 →
   * 09:21:45, sin espera entre coberturas). El predicado ms-exacto histórico no
   * la ve (borde tocado ≠ interior estricto), pero el server chequea la ventana
   * display truncada 09:21→10:33 y emite el switch → M6 (el overview muestra
   * "0 baches pendientes"). La timeline (header), los stats canónicos del
   * reporte y la lista del diálogo replican ese veredicto vía
   * `unionCoverNames` (ventana truncada + idle-filter), sin queries nuevas.
   */
  const MAILEN_DAY = "2026-09-28"

  function tailMs(h: number, m: number, s = 0): number {
    return Date.UTC(2026, 8, 28, h + 3, m, s)
  }

  function tailRow(
    taskId: string,
    endH: number,
    endM: number,
    endS: number,
    durationSeconds: number,
  ): InitiativeDeliveryRow {
    return {
      task_id: taskId,
      schema_id: "sch-celula-5",
      initiative_name: "Celula 5",
      submitted_at: new Date(tailMs(endH, endM, endS)).toISOString(),
      duration_seconds: durationSeconds,
      attempt_number: 1,
      rpc_username: "mailen",
      rpc_full_name: "Mailen Sol Cabero",
      art_date: MAILEN_DAY,
    } as unknown as InitiativeDeliveryRow
  }

  // Mismos heartbeats propios que el bloque anterior: hueco neto
  // 09:21:45→10:33:10 (4285 s ≈ 1 h 11 min).
  function tailRows(): InitiativeDeliveryRow[] {
    return [tailRow("t1", 9, 21, 45, 240), tailRow("t2", 10, 37, 10, 240)]
  }

  // Cola M6 09:20:00→09:21:45: termina exacta en el inicio ms del hueco.
  function tailCover(): ExternalWorkInterval[] {
    return [{ startMs: tailMs(9, 20, 0), endMs: tailMs(9, 21, 45), initiativeName: "M6" }]
  }

  function tailOwnMs(rows: InitiativeDeliveryRow[]): Array<{ startMs: number; endMs: number }> {
    const out: Array<{ startMs: number; endMs: number }> = []
    for (const row of rows) {
      const interval = toInterval(row.submitted_at, row.duration_seconds)
      if (!interval) continue
      out.push({ startMs: interval.startMs, endMs: interval.endMs })
    }
    return out
  }

  it("the ms-exact predicate misses the tail but the UNION sees it (server verdict)", () => {
    const cover = tailCover()
    assert.deepEqual(
      externalCoverNames(tailMs(9, 21, 45), tailMs(10, 33, 10), cover),
      [],
      "borde tocado: el check exacto histórico no cubre",
    )
    assert.deepEqual(
      unionCoverNames(tailMs(9, 21, 45), tailMs(10, 33, 10), cover, tailOwnMs(tailRows())),
      ["M6"],
      "la ventana display truncada 09:21→10:33 sí pisa la cola (veredicto del server)",
    )
  })

  it("timeline path: header/list == 0 pending, covered chip instead of bache", () => {
    const rows = tailRows()
    const cover = tailCover()
    const timeline = buildDayTimeline(rows, { externalWork: cover })
    assert.equal(timeline.gaps.length, 1)
    assert.deepEqual(timeline.gaps[0]!.coveredByInitiative, ["M6"])
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.pendingBacheSeconds, 0, "header: nada pendiente")
    assert.equal(r.counted.bacheCount, 0)
    assert.equal(r.counted.count, 0)
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline, artDate: MAILEN_DAY, toleranceSeconds: TOL }),
    )
    assert.match(html, /1 h 11 min en otra iniciativa/, "el tramo viaja como switch → M6")
    assert.match(html, /0 baches/, "el header no cuenta baches")
    assert.doesNotMatch(html, /1 h 11 min pendientes/, "el síntoma reportado desaparece")
  })

  it("canonical report stats: splitByCoverage drops it as a switch (service-equivalent predicate)", () => {
    const rows = tailRows()
    const cover = tailCover()
    const ownMs = tailOwnMs(rows)
    const midnight = artDateMidnightMs(MAILEN_DAY)
    assert.ok(midnight !== null)
    const day = summarizeInitiativeDay({
      date: MAILEN_DAY,
      intervals: ownMs
        .map((interval) => ({ ...interval, key: "sch-celula-5", source: "supabase", initiativeName: "Celula 5" }))
        .sort((a, b) => a.startMs - b.startMs),
      maxToleranceSeconds: TOL,
    })
    assert.equal(day.baches.length, 1, "el canónico extrae la ventana de 1 h 11 min")
    // Mismo cableado que `coverNamesOf` del reporte: segundos → ms sobre la
    // medianoche ART + `unionCoverNames`.
    const { baches: uncovered, switches } = splitByCoverage(
      day.baches,
      (fromSec, toSec) => unionCoverNames(midnight + fromSec * 1000, midnight + toSec * 1000, cover, ownMs),
    )
    assert.equal(uncovered.length, 0, "stats del reporte: 0 baches (paridad con /members/baches)")
    assert.equal(switches.length, 1)
    assert.deepEqual(switches[0]!.coveredBy, ["M6"])
  })

  it("dialog list agrees with and without preloaded server switches (local UNION)", () => {
    const rows = tailRows()
    const cover = tailCover()
    const legacy = buildSingleModalGaps(rows, MAILEN_DAY, cover, [], undefined)
    assert.equal(legacy.gaps.length, 0, "sin switches del server: el UNION local igual la ve")
    assert.equal(legacy.switches.length, 1)
    assert.deepEqual(legacy.switches[0]!.coveredBy, ["M6"])
    const withServer = buildSingleModalGaps(rows, MAILEN_DAY, cover, [], [
      { date: MAILEN_DAY, from: "09:21", to: "10:33", seconds: 4260, coveredBy: ["M6"] } as never,
    ])
    assert.equal(withServer.gaps.length, 0)
    assert.equal(withServer.totals.pendingNetSeconds, 0)
  })
})

/**
 * RANGE-report surface (root cause Mailén 2026-09-28, real data).
 *
 * The synthetic tests above feed `buildDayTimeline` a hand-made
 * `externalWork`, so they never exercised the SERVICE that BUILDS that list.
 * On real data the M6 cover is a PLANILLA (task_sheet_rows) window of the same
 * person/day — not another Supabase schema — and the range report / dialog
 * loaders only built external work from Supabase deliveries
 * (`loadExternalWorkByPerson[ByDate]`), so the Sheets cover was invisible and
 * the 1 h 11 min gap stayed a bache on /seguimiento while /members/baches
 * (which merges sheets + supabase coverage) already showed it as a switch.
 *
 * These are DB-backed and pin the actual service pipeline end to end:
 * `getCelulaRangeReport` (range report: card numbers + timeline + severity),
 * `getMemberDayExternalWork`/`getMemberDayTimeline` (dialog) and
 * `loadBachesOverview` (/members/baches) must agree on the SAME day/person.
 */
describe("RANGE-report surface parity with a SHEETS cover (real Mailén 2026-09-28 path)", () => {
  const DAY = "2026-09-28"
  const SCHEMA = "5d92f441-f9fd-48ec-b681-22b04b98cbf9"
  const CELULA = "Celula 5"
  const MEMBER_ID = "member-mailen"
  const PERSON_ID = "mailen.sol.cabero"

  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  /** ART wall-clock → ISO UTC (ART = UTC−3, no DST). */
  function artIso(h: number, m: number, s = 0): string {
    return new Date(Date.UTC(2026, 8, 28, h + 3, m, s)).toISOString()
  }

  /**
   * Real shape: owner with célula 5 + Mailén's member/person, a Supabase
   * initiative with t1 ending 09:21:40 and t2 submitted 10:33:03 (net gap
   * ~4 283 s ≈ 1 h 11 min) and — when `withSheetCover` — the M6 Sheets task
   * with a 09:53:37→10:32:40 window for the SAME member (the real cover).
   */
  async function seed(withSheetCover: boolean): Promise<void> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, 'hash', 'supervisor', ?, ?)",
      args: ["user-sup", "sup", CELULA, new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
      args: [PERSON_ID, PERSON_ID, "Mailén Sol Cabero", new Date().toISOString()],
    })
    await db.execute({
      sql: `INSERT INTO members
            (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
            VALUES (?, 'user-sup', ?, ?, '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
      args: [MEMBER_ID, PERSON_ID, "Mailén Sol Cabero"],
    })
    const { upsertInitiative } = await import("@/lib/db/repos/initiatives")
    await upsertInitiative({ schemaId: SCHEMA, name: "Search 1P Legacy" })
    const deliveries: Array<[number, string, string, number]> = [
      // t1 ends 09:21:40 (start 09:21:22); t2 interval 10:33:03→10:33:58 →
      // net gap 09:21:40→10:33:03 = 4 283 s (the real 1 h 11 min).
      [901, "t1", artIso(9, 21, 40), 18],
      [902, "t2", artIso(10, 33, 58), 55],
    ]
    for (const [eventId, taskId, submittedAt, durationSeconds] of deliveries) {
      await db.execute({
        sql: `INSERT INTO initiative_deliveries
              (event_id, schema_id, task_id, rpc_username, rpc_full_name, submitted_at, art_date, duration_seconds, attempt_number)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
        args: [eventId, SCHEMA, taskId, PERSON_ID, "Mailen Sol Cabero", submittedAt, DAY, durationSeconds],
      })
    }
    if (!withSheetCover) return
    await db.execute({
      sql: `INSERT INTO tasks
            (id, created_by, title, description, priority, status, due_date, completed_at, sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at)
            VALUES (?, 'user-sup', 'M6', NULL, 'medium', 'queued', NULL, NULL, NULL, NULL, NULL, 120, ?)`,
      args: ["task-m6", new Date().toISOString()],
    })
    await db.execute({
      sql: `INSERT INTO task_sheet_rows
            (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
            VALUES ('task-m6', ?, ?, 'done', ?, ?, 2343, 1)`,
      args: [MEMBER_ID, DAY, `${DAY} 09:53:37`, `${DAY} 10:32:40`],
    })
  }

  it("range report builds the Sheets cover: card stats 0 baches + gap covered by M6", async () => {
    await seed(true)
    const { getCelulaRangeReport } = await import("@/lib/services/seguimiento")
    const range = await getCelulaRangeReport(CELULA, DAY, DAY, SCHEMA)

    const ranked = range.ranked.find((r) => r.stats.personId === PERSON_ID)
    assert.ok(ranked, "Mailén ranked in the range")
    assert.equal(ranked.stats.baches, 0, "card bache seconds = 0 (was 4283.65 on real data)")
    assert.equal(ranked.stats.bacheCount, 0, "card bache count = 0 (no `Bache muy alto`)")

    const timeline = range.days[0]!.timelines[ranked.key]!
    assert.ok(timeline, "day timeline present")
    const covered = timeline.gaps.filter((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.equal(covered.length, 1, "the 1 h 11 min gap travels covered (timeline bar neutral)")
    assert.deepEqual(covered[0]!.coveredByInitiative, ["M6"])
    assert.ok(Math.abs(covered[0]!.seconds - 4283) < 1, "09:21:40→10:33:03")
    assert.equal(
      timeline.totals.gapSeconds,
      timeline.gaps.filter((gap) => (gap.coveredByInitiative?.length ?? 0) === 0).reduce((s, gap) => s + gap.seconds, 0),
      "covered seconds leave gapSeconds (no pending bache)",
    )
  })

  it("range report == dialog == overview on the same day (Sheets cover)", async () => {
    await seed(true)
    const { getCelulaRangeReport, getMemberDayExternalWork, getMemberDayTimeline } = await import(
      "@/lib/services/seguimiento"
    )
    const { loadBachesOverview } = await import("@/lib/services/baches-overview")

    const range = await getCelulaRangeReport(CELULA, DAY, DAY, SCHEMA)
    const rangeRanked = range.ranked.find((r) => r.stats.personId === PERSON_ID)!
    const rangeCovered = (range.days[0]!.timelines[rangeRanked.key]!.gaps).find(
      (gap) => (gap.coveredByInitiative?.length ?? 0) > 0,
    )!

    const dialogExternal = await getMemberDayExternalWork("user-sup", DAY, SCHEMA, MEMBER_ID)
    assert.ok(
      dialogExternal.some((w) => w.initiativeName === "M6"),
      "dialog loader sees the Sheets window as external work",
    )
    const dialogTimeline = await getMemberDayTimeline("user-sup", DAY, SCHEMA, MEMBER_ID)
    const dialogCovered = dialogTimeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)!
    assert.deepEqual(dialogCovered.coveredByInitiative, rangeCovered.coveredByInitiative)
    assert.equal(dialogCovered.seconds, rangeCovered.seconds)
    assert.equal(dialogTimeline.totals.coveredGapSeconds, rangeCovered.seconds)

    const overview = await loadBachesOverview(DAY, DAY, [CELULA])
    const person = overview.flatMap((g) => g.persons).find((p) => p.key === PERSON_ID)
    assert.ok(person, "Mailén in the overview")
    const task = person.tasks.find((t) => t.taskId === `supabase:${SCHEMA}`)!
    assert.equal(task.netSeconds, 0, "overview: 0 pending (the ground truth)")
    assert.equal(task.switches.length, 1)
    assert.deepEqual(task.switches[0]!.coveredBy, ["M6"])
    assert.ok(Math.abs(task.switches[0]!.seconds - 4283) < 1, "same window as the range/dialog surfaces")
  })

  it("control: without the Sheets cover the same gap IS a bache on every surface", async () => {
    await seed(false)
    const { getCelulaRangeReport, getMemberDayTimeline } = await import("@/lib/services/seguimiento")
    const { loadBachesOverview } = await import("@/lib/services/baches-overview")

    const range = await getCelulaRangeReport(CELULA, DAY, DAY, SCHEMA)
    const ranked = range.ranked.find((r) => r.stats.personId === PERSON_ID)!
    assert.ok(Math.abs(ranked.stats.baches - 4283) < 1, "range: the gap is a pending bache")
    assert.equal(ranked.stats.bacheCount, 1)

    const dialogTimeline = await getMemberDayTimeline("user-sup", DAY, SCHEMA, MEMBER_ID)
    assert.equal(dialogTimeline.gaps.find((gap) => gap.seconds > 600)!.coveredByInitiative, undefined)

    const overview = await loadBachesOverview(DAY, DAY, [CELULA])
    const task = overview
      .flatMap((g) => g.persons)
      .find((p) => p.key === PERSON_ID)!
      .tasks.find((t) => t.taskId === `supabase:${SCHEMA}`)!
    assert.ok(Math.abs(task.netSeconds - 4283) < 1, "overview: the gap is pending too")
  })
})

/**
 * SHARED NOTIFICATION CONTRACT (2026-09-28, re-anchored 2026-09-30).
 *
 * The 2026-09-28 symptom: an alert quoted "22 min" but the timeline showed
 * nothing — the sheet alert path emitted `computeIntraTaskGaps` signals for
 * intra-task spans that the timeline of the time counted as WORK. The fix then
 * was to alert ONLY on the canonical inter window.
 *
 * 2026-09-30 (baches-overtime-in-tarea) reverses that product decision: the
 * intra row IS a pause again, with the MODEL value `net − M` (M = per-task
 * tolerance, 120 default). So the contract is now:
 * - INTER: the alert window/seconds are the canonical bache window
 *   (`buildGapDetails`), with the shared coverage predicate (`unionCoverNames`).
 * - INTRA: the alert window is the row span and the seconds are the remainder
 *   `net − M` (`computeIntraTaskGaps`), i.e. what the unified timeline emits as
 *   a `kind: "self"` gap and the pause header counts.
 * Both use the same 10-min in-app threshold and the same 20-min Slack gate.
 * `detectSheetGaps` only fires for `todayISO()`.
 */
describe("notification contract: alert window == canonical bache window (today)", () => {
  const TODAY = todayISO()
  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  async function seedUserMemberTask(taskId: string, taskTitle: string): Promise<void> {
    await db.execute({
      sql: "INSERT INTO tasks (id, created_by, title, description, priority, status, due_date, completed_at, sheet_url, last_synced_at, last_sync_error, gap_threshold_seconds, created_at) VALUES (?, 'user-sup-n', ?, NULL, 'medium', 'queued', NULL, NULL, NULL, NULL, NULL, 120, ?)",
      args: [taskId, taskTitle, new Date().toISOString()],
    })
  }

  async function seedScenario(mode: "inter" | "intra" | "covered"): Promise<void> {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES ('user-sup-n', 'supn', 'hash', 'supervisor', 'Celula N', ?)",
      args: [new Date().toISOString()],
    })
    await db.execute({
      sql: `INSERT INTO members (id, user_id, person_id, name, role, display_color, status, joined_at, notes, checkin_freq_days, last_checkin_at, next_checkin_at)
            VALUES ('member-n', 'user-sup-n', NULL, 'Nico', '', '#0a84ff', 'active', '2026-01-01', NULL, 30, NULL, '2026-01-01')`,
    })
    await seedUserMemberTask("task-n", "N6")
    const windows: Array<[string, string]> =
      mode === "intra" ? [["09:00:00", "09:22:00"]] : [["09:00:00", "09:05:00"], ["09:27:00", "09:32:00"]]
    let order = 1
    for (const [start, end] of windows) {
      await db.execute({
        sql: `INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
              VALUES ('task-n', 'member-n', ?, 'done', ?, ?, 300, ?)`,
        args: [TODAY, `${TODAY} ${start}`, `${TODAY} ${end}`, order++],
      })
    }
    if (mode === "covered") {
      await seedUserMemberTask("task-cover", "Cover6")
      // Cover strictly inside the 09:05→09:27 interior (the M6 / Mailén shape).
      await db.execute({
        sql: `INSERT INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order)
              VALUES ('task-cover', 'member-n', ?, 'done', ?, ?, 1200, 1)`,
        args: [TODAY, `${TODAY} 09:06:00`, `${TODAY} 09:26:00`],
      })
    }
  }

  // M explícito = el default de DDL de `tasks` (migración 081, 120 s) para que
  // el remanente intra del caso "one row, 22 min" sea 1320 − 120 = 1200 s.
  const taskRef = () =>
    ({ id: "task-n", title: "N6", maxGapToleranceSeconds: 120 }) as unknown as Parameters<typeof detectSheetGaps>[0]

  async function notifications(): Promise<Array<{ metadata: string }>> {
    return (await db.execute("SELECT * FROM notifications ORDER BY created_at ASC")).rows as unknown as Array<{
      metadata: string
    }>
  }

  it("an inter gap alerts with the SAME seconds/from/to as the canonical bache window", async () => {
    await seedScenario("inter")
    const rows = await listAllSheetRows("task-n")
    const canonical = buildGapDetails(rows, 0, await buildBusyIndex(rows), Infinity, 0).get("member-n")!.get(TODAY)!
    const bache = canonical.find((gap) => gap.seconds >= 900)!
    assert.equal(bache.seconds, 22 * 60, "09:05→09:27 = 22 min (the canonical window)")

    await detectSheetGaps(taskRef(), rows)
    const rowsOut = await notifications()
    assert.equal(rowsOut.length, 2, "supervisor + PM")
    const meta = JSON.parse(rowsOut[0]!.metadata) as { seconds: number; from: string; to: string; memberName: string }
    assert.equal(meta.seconds, bache.seconds, "alert seconds == timeline window seconds")
    assert.equal(meta.from, bache.from)
    assert.equal(meta.to, bache.to)
    assert.equal(meta.memberName, "Nico")
  })

  it("an intra-task span (one row, 22 min) alerts on the MODEL remainder (net − M)", async () => {
    await seedScenario("intra")
    const rows = await listAllSheetRows("task-n")
    // The INTER extractor (same as timeline/overview) sees no inter gap: a
    // single row span is not an inter bache.
    assert.equal(buildGapDetails(rows, 0, await buildBusyIndex(rows), Infinity, 0).get("member-n"), undefined)
    // Re-anchored 2026-09-30 (baches-overtime-in-tarea): the product now wants
    // the intra bache to alert with the SAME thresholds as the inter one.
    // Arithmetic: net = 09:00→09:22 = 1320 s; M = 120 (tasks DDL default, raw
    // INSERT above) → remainder 1320 − 120 = 1200 s ≥ 600 → in-app alert; and
    // 1200 ≥ SLACK_BACHE_MIN_SECONDS (20 min = 1200) → boundary of the DM gate.
    await detectSheetGaps(taskRef(), rows)
    const rowsOut = await notifications()
    assert.equal(rowsOut.length, 2, "supervisor + PM (in-app)")
    const meta = JSON.parse(rowsOut[0]!.metadata) as {
      seconds: number
      from: string
      to: string
      memberName: string
      kind: string
    }
    assert.equal(meta.seconds, 1320 - 120, "the alert value is the model remainder (net − M)")
    assert.equal(meta.seconds, 20 * 60, "1200 s = the Slack DM threshold boundary")
    assert.equal(meta.from, `${TODAY} 09:00:00`, "the window is the row span")
    assert.equal(meta.to, `${TODAY} 09:22:00`)
    assert.equal(meta.kind, "intra", "copy/origin tag: intra (en una misma tarea)")
    assert.equal(meta.memberName, "Nico")
  })

  it("a sheet cover (Mailén shape) suppresses the alert through unionCoverNames", async () => {
    await seedScenario("covered")
    const rows = await listAllSheetRows("task-n")
    const coverage = await loadSheetCoverageForMembers("task-n", ["member-n"], [TODAY])
    const cover = coverage.get(`member-n|${TODAY}`) ?? []
    assert.ok(
      cover.some((work) => work.initiativeName === "Cover6"),
      "the other sheet task is loaded as external work",
    )
    // Same predicate the timeline/overview/dialog use.
    assert.ok(
      unionCoverNames(mailenLikeMs(TODAY, 9, 5), mailenLikeMs(TODAY, 9, 27), cover, []).length > 0,
      "unionCoverNames drops the covered gap",
    )
    await detectSheetGaps(taskRef(), rows, coverage)
    assert.equal((await notifications()).length, 0, "no alert for a gap the timeline shows as a switch")
  })
})

/** DAY HH:MM (ART) → ms UTC (ART = UTC−3). */
function mailenLikeMs(day: string, h: number, m: number): number {
  const [y, mo, d] = day.split("-").map(Number)
  return Date.UTC(y!, mo! - 1, d!, h + 3, m)
}

/**
 * PM dialog (Supabase) — the two blockers fixed 2026-09-28:
 *  1. a justification anchored on the PARENT window (the hole split by a
 *     pause) must justify the surviving tramo, not leave it pending;
 *  2. any active justification whose anchor no longer matches a vigente
 *     window must surface as an orphan (visible + voidable), never vanish.
 */
describe("PM dialog (Supabase): parent-window match + orphan justifications", () => {
  const D = "2026-09-28"
  const SCHEMA = "sch-parent"
  const PERSON = "persona.parent"
  let db: Client

  beforeEach(async () => {
    await resetDb()
    db = await testDb()
  })

  function artIso(h: number, m: number): string {
    return new Date(Date.UTC(2026, 8, 28, h + 3, m)).toISOString()
  }

  async function insertJustification(id: string, from: string, to: string, minutes: number): Promise<void> {
    await db.execute({
      sql: `INSERT INTO gap_justifications
            (id, task_id, member_id, person_id, gap_date, window_from, window_to, minutes, motive, link, author_user_id, status, anchor_kind, excess_date, excess_period, created_at, voided_at)
            VALUES (?, ?, '', ?, ?, ?, ?, ?, 'Motivo', NULL, 'user-p', 'active', 'window', NULL, NULL, ?, NULL)`,
      args: [id, `supabase:${SCHEMA}`, PERSON, D, from, to, minutes, new Date().toISOString()],
    })
  }

  it("parent-anchored justification lands on the surviving tramo; unmatched active rows are orphans", async () => {
    await db.execute({
      sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES ('user-p', 'p', 'hash', 'supervisor', NULL, ?)",
      args: [new Date().toISOString()],
    })
    await db.execute({
      sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, 'Persona Parent', ?)",
      args: [PERSON, PERSON, new Date().toISOString()],
    })
    await upsertInitiative({ schemaId: SCHEMA, name: "Parent Init" })
    // t1 ends 10:55, t2 starts 11:30 → parent gap 10:55→11:30, split by the
    // 11:00–11:15 break into 5' (sub-10, excess) + 15' (bache tramo).
    await upsertDelivery({
      eventId: 7001,
      schemaId: SCHEMA,
      taskId: "t1",
      rpcUsername: PERSON,
      rpcFullName: "Persona Parent",
      submittedAt: artIso(10, 55),
      durationSeconds: 120,
    })
    await upsertDelivery({
      eventId: 7002,
      schemaId: SCHEMA,
      taskId: "t2",
      rpcUsername: PERSON,
      rpcFullName: "Persona Parent",
      submittedAt: artIso(11, 35),
      durationSeconds: 300,
    })
    await insertJustification("j-parent", "10:55", "11:30", 15)
    await insertJustification("j-orphan", "08:00", "08:20", 20)

    const result = await getBacheWindowsCore(`supabase:${SCHEMA}`, "", D, D, { userId: "user-p", role: "supervisor" }, PERSON)
    assert.ok(result.ok)
    const data = result.data
    assert.equal(data.windows.length, 1, "only the surviving 15' tramo is a window")
    const window = data.windows[0]!
    assert.equal(window.from, "11:15")
    assert.equal(window.to, "11:30")
    assert.equal(window.gapGroupFrom, "10:55", "parent start travels for the match")
    assert.equal(window.gapGroupTo, "11:30", "parent end travels for the match")
    assert.equal(window.justifiedMinutes, 15, "parent justification justifies the surviving tramo")
    assert.equal(window.pendingMinutes, 0)
    assert.equal(window.justifications.length, 1)
    assert.equal(data.orphanJustifications.length, 1, "the 08:00 anchor no longer matches any window")
    assert.equal(data.orphanJustifications[0]!.from, "08:00")
    assert.equal(data.orphanJustifications[0]!.to, "08:20")
    assert.equal(data.orphanJustifications[0]!.canVoid, true, "author can void its orphan")
  })
})
