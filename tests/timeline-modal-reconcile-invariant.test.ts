/**
 * Reconciliación header ↔ modal (R5, 2026-09-25): garantía estructural de que
 * TODO lo que el header cuenta es visible en el modal, con un total de cierre.
 *
 * Caso del usuario (adaptado a fixtures, ART = UTC−3):
 * - Header: 1 h 55 min libres · 15 excesos (12 con bucket + 3 fuera de período)
 *   · 2 baches de 11′ y 15′.
 * - El modal mostraba solo una parte (baches + buckets) y NO renderizaba los 3
 *   gaps "fuera de período" que el header suma: la sección dependía de un
 *   `auditByBucket` opcional que la mayoría de los callers de
 *   `BachePersonDialog` no pasaba.
 *
 * Aporte del cortito (modelo bache-overtime-in-tarea 2026-09-30): el G COMPLETO
 * del hueco (la tolerancia NO se resta del aporte).
 *
 * Invariante fijada por estos tests:
 *   header.libres == Σ(secciones del modal)
 *                == baches (justificados + sin justificar)
 *                 + exceso por período + fuera de período
 *
 * Puro + SSR: `timelinePauseReconcile` (header), `groupTimelineGapsByExcessBucket`
 * (audit + fuera), `ExcessJustifyList` (footer de cierre), `MemberTimeline`
 * (barra azul del justificado) y `groupSheetGapsByExcessBucket` (planilla).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import type { BacheExcessWindow } from "@/lib/actions/pm-dashboard"
import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report"
import type { DayTimeline, DayTimelineGap } from "@/lib/domain/seguimiento"
import { classifyPieceSeconds } from "@/lib/domain/baches"
import { MemberTimeline, timelineGapPaint, timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import {
  ExcessJustifyList,
  excessBucketFormKey,
  groupSheetGapsByExcessBucket,
  groupTimelineGapsByExcessBucket,
  reconcileFooterTotals,
} from "@/components/feature/baches/excess-by-period"

const DAY = "2026-09-25"
const TOL = 120
/** ART (UTC−3 fijo) → ISO UTC. */
const artIso = (h: number, m: number, s = 0): string => new Date(Date.UTC(2026, 8, 25, h + 3, m, s)).toISOString()

function gap(fromH: number, fromM: number, seconds: number, over: Partial<DayTimelineGap> = {}): DayTimelineGap {
  const fromMs = Date.UTC(2026, 8, 25, fromH + 3, fromM)
  return {
    fromIso: new Date(fromMs).toISOString(),
    toIso: new Date(fromMs + seconds * 1000).toISOString(),
    seconds,
    minutes: Math.round(seconds / 60),
    severity: seconds >= 600 ? "descanso-largo" : "descanso",
    coveredBySwitch: false,
    kind: "gap",
    ...over,
  }
}

/** Baches + 12 gaps de exceso en período + 3 gaps fuera de período. */
function userGaps(): DayTimelineGap[] {
  return [
    // Baches: 11′ + 15′ = 26′.
    gap(14, 51, 660),
    gap(16, 17, 900),
    // Mañana (09:15–13:00): 5 gaps, neto 840 s (14′).
    gap(9, 30, 300),
    gap(10, 0, 300),
    gap(10, 30, 280),
    gap(11, 20, 280),
    gap(12, 0, 280),
    // Tarde (14:00–17:00): 7 gaps, neto 1560 s (26′).
    gap(14, 5, 360),
    gap(14, 20, 360),
    gap(14, 40, 360),
    gap(15, 5, 360),
    gap(15, 30, 320),
    gap(16, 0, 320),
    gap(16, 20, 320),
    // Fuera de ambos períodos: 3 gaps, neto 1140 s (19′).
    gap(8, 0, 540),
    gap(8, 30, 540),
    gap(17, 30, 420),
  ]
}

function timelineOf(gaps: readonly DayTimelineGap[]): DayTimeline {
  return {
    intervals: [],
    gaps: [...gaps],
    lunchWindows: [],
    breakWindows: [],
    coverage: { startIso: artIso(7, 30), endIso: artIso(18, 0) },
    totals: { workSeconds: 0, gapSeconds: gaps.reduce((s, g) => s + g.seconds, 0), activePct: 0 },
    switches: [],
  } as unknown as DayTimeline
}

function bucket(over: Partial<BacheExcessWindow> = {}): BacheExcessWindow {
  return {
    date: DAY,
    period: "morning",
    seconds: 840,
    justifiedMinutes: 0,
    pendingMinutes: 14,
    canJustify: true,
    canVoid: false,
    justifications: [],
    ...over,
  } as BacheExcessWindow
}

describe("caso usuario 85 vs 66: el modal rinde el fuera de período y cierra el total", () => {
  it("header 1 h 55 = baches 26 + exceso 64 + fuera 25 (segundos exactos)", () => {
    const timeline = timelineOf(userGaps())
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.counted.bacheSeconds, 1560, "baches 11+15 = 26′")
    assert.equal(r.counted.excessNetSeconds, 3840, "exceso en período 64′ (G completo)")
    assert.equal(r.offPeriodSeconds, 1500, "fuera de período 25′ (G completo)")
    assert.equal(r.counted.seconds, 6900, "libres = 115 min")
    assert.equal(r.counted.excessCount, 15, "15 excesos = 12 en bucket + 3 fuera")
    assert.equal(r.counted.bacheCount, 2)
  })

  it("el audit lista 5 + 7 en buckets y 3 fuera de período", () => {
    const audit = groupTimelineGapsByExcessBucket(userGaps(), DAY, TOL)
    const morning = audit.get(excessBucketFormKey(DAY, "morning")) ?? []
    const afternoon = audit.get(excessBucketFormKey(DAY, "afternoon")) ?? []
    const outside = audit.get(`excess-${DAY}-fuera-de-periodo`) ?? []
    assert.equal(morning.length, 5)
    assert.equal(afternoon.length, 7)
    assert.equal(outside.length, 3)
    assert.equal(morning.reduce((s, g) => s + g.excessSeconds, 0), 1440)
    assert.equal(afternoon.reduce((s, g) => s + g.excessSeconds, 0), 2400)
    assert.equal(outside.reduce((s, g) => s + g.excessSeconds, 0), 1500)
  })

  it("el modal SSR pinta la sección fuera con su total (25′) y el total de cierre (1 h 55)", () => {
    const r = timelinePauseReconcile(timelineOf(userGaps()), TOL)
    const audit = groupTimelineGapsByExcessBucket(userGaps(), DAY, TOL)
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [
          bucket({ seconds: 1440, pendingMinutes: 24 }),
          bucket({ period: "afternoon", seconds: 2400, pendingMinutes: 40 }),
        ],
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "ana" },
        onChanged: () => {},
        readOnly: true,
        showDate: false,
        auditByBucket: audit,
        reconcile: {
          pendingBacheSeconds: r.pendingBacheSeconds,
          pendingExcessSeconds: r.pendingExcessSeconds,
          justifiedBacheSeconds: r.justifiedBacheSeconds,
          justifiedExcessSeconds: r.justifiedExcessSeconds,
          offPeriodSeconds: r.offPeriodSeconds,
        },
      }),
    )
    assert.match(html, /Exceso fuera de período \(3\)/, "la sección que hoy no renderiza")
    assert.match(html, /Total fuera de período:[\s\S]*?25 min/, "total de la sección")
    assert.match(html, /· 5 gaps/, "cortitos de Mañana")
    assert.match(html, /· 7 gaps/, "cortitos de Tarde")
    assert.match(
      html,
      /Total[\s\S]*?1 h 55 min<\/span> libres[\s\S]*?justificados[\s\S]*?1 h 55 min<\/span> pendientes/,
      "total de cierre = header (sin justificados)",
    )
    assert.doesNotMatch(
      html,
      /Baches 26 min · Exceso 40 min · Fuera de período 19 min/,
      "el detalle por categoría se eliminó (solo cierra el Total)",
    )
  })

  it("el header de la barra muestra el mismo 1 h 55", () => {
    const timeline = timelineOf(userGaps())
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline, artDate: DAY, toleranceSeconds: TOL }),
    )
    assert.match(html, /1 h 55 min libres · 17 pausas \(15 excesos · 2 baches\)/)
  })
})

describe("invariante: header.libres == Σ(secciones del modal) en varios casos", () => {
  function check(gaps: readonly DayTimelineGap[], justifiedExcessSeconds = 0): void {
    const timeline = timelineOf(gaps)
    const r = timelinePauseReconcile(timeline, TOL, justifiedExcessSeconds)
    const audit = groupTimelineGapsByExcessBucket(gaps, DAY, TOL)
    let bucketSum = 0
    let outsideSum = 0
    for (const [key, list] of audit) {
      const total = list.reduce((s, g) => s + g.excessSeconds, 0)
      if (key.endsWith("-fuera-de-periodo")) outsideSum += total
      else bucketSum += total
    }
    // Header display (mismo ternario que `MemberTimeline`).
    const headerSeconds = r.hasJustified ? r.pendingCountedSeconds : r.counted.seconds
    // Suma del modal, reconstruida de forma INDEPENDIENTE del resultado `r`:
    // el término baches se re-deriva de los gaps crudos con la regla
    // documentada (unidad TRAMO: bache solo si el tramo llega a 10 min, el
    // mismo filtro que lista las ventanas del modal; el tramo sub-10 de un
    // padre bache no suma) y descuenta SOLO la justificación de tramos bache;
    // el exceso sale del audit (`groupTimelineGapsByExcessBucket`), no del
    // header. Así el test no es tautológico: si el motor sobre-suma (el bug
    // 21 vs 17), la reconstrucción no cierra.
    let modalBache = 0
    for (const gap of gaps) {
      if (gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0) continue
      // Unidad TRAMO (2026-09-28): el término bache incluye el tramo solo si
      // ÉL clasifica bache. Un tramo sub-10 de un padre bache no es exceso
      // (gate R4.3, igual que el audit) ni bache: queda fuera de ambos.
      if (classifyPieceSeconds(gap.seconds, TOL) !== "bache") continue
      const justified = gap.justified === true ? gap.seconds : 0
      modalBache += Math.max(0, gap.seconds - justified)
    }
    const modalExcess = bucketSum - r.justifiedExcessSeconds
    const modalSum = modalBache + modalExcess + outsideSum
    assert.equal(modalSum, headerSeconds, `header ${headerSeconds} != modal ${modalSum}`)
    assert.equal(modalBache, r.pendingBacheSeconds, "el bache pendiente del header == re-derivación cruda")
    assert.equal(
      r.pendingCountedSeconds,
      r.pendingBacheSeconds + r.pendingExcessSeconds + r.offPeriodSeconds,
      "el total del footer es la suma de sus tres términos",
    )
  }

  it("caso base sin justificados (85)", () => {
    check(userGaps())
  })

  it("con un bache justificado (ventana) el header y el modal bajan juntos", () => {
    const gaps = userGaps().map((g, i) => (i === 0 ? { ...g, justified: true } : g))
    const timeline = timelineOf(gaps)
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.hasJustified, true)
    assert.equal(r.pendingBacheSeconds, 900, "26′ − 11′ justificados")
    assert.equal(r.pendingCountedSeconds, 6240, "1 h 44 min pendientes")
    check(gaps)
  })

  it("con exceso justificado por período el término exceso baja", () => {
    const r = timelinePauseReconcile(timelineOf(userGaps()), TOL, 600)
    assert.equal(r.pendingExcessSeconds, 3240, "64′ − 10′ justificados")
    assert.equal(r.offPeriodSeconds, 1500, "fuera no es justificable")
    check(userGaps(), 600)
  })

  it("gaps cubiertos por otra iniciativa no ensucian la cuenta", () => {
    const covered = gap(10, 30, 660, { coveredBySwitch: true, coveredByInitiative: ["Otra"] })
    check([...userGaps(), covered])
  })

  it("un tramo sub-10 de un padre bache no suma a ningún término (unidad tramo, igual que el modal)", () => {
    const piece = gap(10, 30, 300, { parentNetSeconds: 600 })
    check([...userGaps(), piece])
  })
})

describe("azul del justificado en la barra del timeline", () => {
  it("timelineGapPaint: justified pisa severidad y devuelve la clase azul", () => {
    const paint = timelineGapPaint({ severity: "descanso-largo", seconds: 660, toleranceSeconds: TOL, justified: true })
    assert.match(paint.bar, /bg-blue-500/, "barra azul")
    assert.equal(paint.label, "Justificado")
    const pending = timelineGapPaint({ severity: "descanso-largo", seconds: 660, toleranceSeconds: TOL })
    assert.doesNotMatch(pending.bar, /bg-blue-500/, "sin justificar sigue el color de severidad")
  })

  it("MemberTimeline pinta el gap justificado con la clase azul de la barra", () => {
    const gaps = userGaps().map((g, i) => (i === 0 ? { ...g, justified: true } : g))
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline: timelineOf(gaps), artDate: DAY, toleranceSeconds: TOL }),
    )
    assert.match(html, /bg-blue-500\/60 dark:bg-blue-400\/60/, "barra azul en el markup")
  })
})

describe("planilla: los gaps ya cargados rinden la sección fuera de período", () => {
  it("groupSheetGapsByExcessBucket convierte stamps ART y excluye cubiertos", () => {
    const audit = groupSheetGapsByExcessBucket(
      [
        { from: `${DAY} 10:00:00`, to: `${DAY} 10:05:00`, seconds: 300 },
        { from: `${DAY} 08:00:00`, to: `${DAY} 08:09:00`, seconds: 540 },
        { from: `${DAY} 09:00:00`, to: `${DAY} 09:05:00`, seconds: 300, coveredBy: ["Otra"] },
      ],
      DAY,
      TOL,
    )
    assert.equal((audit.get(excessBucketFormKey(DAY, "morning")) ?? []).length, 1)
    const outside = audit.get(`excess-${DAY}-fuera-de-periodo`) ?? []
    assert.equal(outside.length, 1, "08:00 cae fuera de período")
    assert.equal(outside[0]!.excessSeconds, 540, "G completo (la tolerancia no se resta)")
  })
})

describe("audit del exceso: origen en/entre tarea + marca de tope", () => {
  it("cada cortito lleva su origen y si el tope quedó descontado", () => {
    const audit = groupTimelineGapsByExcessBucket(
      [
        gap(10, 0, 240),
        gap(14, 0, 480, { kind: "self", alreadyNetted: true }),
      ],
      DAY,
      TOL,
    )
    const all = [...audit.values()].flat()
    const inter = all.find((g) => g.fromIso === artIso(10, 0))
    const intra = all.find((g) => g.fromIso === artIso(14, 0))
    assert.ok(inter, "hueco entre tareas presente")
    assert.ok(intra, "remanente intra presente")
    assert.equal(inter!.kind, "gap")
    assert.equal(inter!.netted, undefined, "entre tareas: el tope NO se descuenta")
    assert.equal(intra!.kind, "self")
    assert.equal(intra!.netted, true, "en tarea: remanente con tope descontado")
  })
})

describe("paridad planilla: la timeline unificada pinta azul el bache justificado", () => {
  it("buildSheetRangeReport propaga las ventanas justificadas a los gaps", () => {
    const date = DAY
    const source: SheetReportSource = {
      taskId: "task-1",
      taskTitle: "Planilla",
      members: [{ memberId: "m-1", memberName: "Ana" }],
      doneByMemberDate: new Map([["m-1", new Map([[date, 2]])]]),
      elapsedByMemberDate: new Map(),
      ultimaByMemberDate: new Map(),
      windowsByMemberDate: new Map([
        [
          "m-1",
          new Map([
            [
              date,
              [
                { start: `${date} 10:00:00`, end: `${date} 10:05:00` },
                { start: `${date} 10:15:00`, end: `${date} 10:20:00` },
              ],
            ],
          ]),
        ],
      ]),
      bachesByMemberDate: new Map(),
      excessByMemberDate: new Map(),
      windowJustified: new Map([[`${date}|10:05|10:15`, 10]]),
      excessJustified: new Map(),
      holidays: new Map(),
      desde: date,
      hasta: date,
    }
    const report = buildSheetRangeReport(source)
    const timeline = report.days[0]!.timelines["m-1"]
    assert.ok(timeline, "timeline unificada del miembro")
    const justified = timeline!.gaps.filter((g) => g.justified === true)
    assert.equal(justified.length, 1, "el gap justificado viaja marcado (antes se perdía)")
    assert.equal(justified[0]!.seconds, 600, "bache 10:05→10:15")
  })
})

describe("caso usuario exacto (unidad tramo 2026-09-28): 109 = 45 baches (19 just + 26 pend) + 64 exceso + 0 fuera", () => {
  /**
   * Fixture autoritativo del reporte con la unidad TRAMO (header == modal).
   * La ventana justificada 15:41→16:21 (40' wall / 25' netos) partida por el
   * break 16:00–16:15 en 19' + 6' aporta al término bache SOLO su tramo
   * superviviente (19', la ventana que el modal lista); el tramo de 6' queda
   * oculto en ambas superficies (no es ventana ≥10' ni exceso: gate R4.3).
   *
   * Números correctos (modelo 2026-09-30, aporte = G completo): bache bruto 45'
   * (19' justificado + 26' pendiente), exceso 64', fuera 0 → libres 109'
   * (1 h 49); header pendiente 90' (1 h 30), justificado 19'.
   */
  function exactUserGaps(): DayTimelineGap[] {
    return [
      // Ventana padre justificada 15:41→16:21 (40' wall / 25' net), partida
      // por el break 16:00–16:15 en 19' + 6'. Solo el tramo de 19' entra al
      // término bache y a su justificado (parentNetSeconds = 1500 viaja por
      // tramo para el gate R4.3 del exceso, no para sumar bache).
      gap(15, 41, 1140, { justified: true, parentNetSeconds: 1500 }),
      gap(16, 15, 360, { justified: true, parentNetSeconds: 1500 }),
      // Baches PENDIENTES 15' + 11' = 26'.
      gap(16, 17, 900),
      gap(14, 51, 660),
      // Mañana (09:15–13:00): 5 gaps, neto 840 s (14').
      gap(9, 30, 300),
      gap(10, 0, 300),
      gap(10, 30, 280),
      gap(11, 20, 280),
      gap(12, 0, 280),
      // Tarde (14:00–17:00): 7 gaps, neto 1560 s (26').
      gap(14, 5, 360),
      gap(14, 20, 360),
      gap(14, 40, 360),
      gap(15, 5, 360),
      gap(15, 30, 320),
      gap(16, 30, 320),
      gap(16, 40, 320),
    ]
  }

  function exactReconcile() {
    const r = timelinePauseReconcile(timelineOf(exactUserGaps()), TOL)
    return {
      r,
      reconcile: {
        pendingBacheSeconds: r.pendingBacheSeconds,
        pendingExcessSeconds: r.pendingExcessSeconds,
        justifiedBacheSeconds: r.justifiedBacheSeconds,
        justifiedExcessSeconds: r.justifiedExcessSeconds,
        offPeriodSeconds: r.offPeriodSeconds,
      },
    }
  }

  it("los términos cierran: 45 baches (19 just + 26 pend) + 64 exceso + 0 fuera = 109", () => {
    const { r } = exactReconcile()
    assert.equal(r.counted.bacheSeconds, 2700, "baches bruto 45' (19' just + 26' pend)")
    assert.equal(r.justifiedBacheSeconds, 1140, "justificado 19' (el tramo superviviente)")
    assert.equal(r.pendingBacheSeconds, 1560, "pendiente 26' (15' + 11', lo que listan las filas)")
    assert.equal(r.counted.excessNetSeconds, 3840, "exceso neto 64' (G completo)")
    assert.equal(r.pendingExcessSeconds, 3840, "sin exceso justificado")
    assert.equal(r.offPeriodSeconds, 0, "fuera de período 0")
    assert.equal(r.justifiedTotalSeconds, 1140, "total justificado 19'")
    assert.equal(r.pendingCountedSeconds, 5400, "header pendiente 1 h 30 min (90')")
    assert.equal(r.counted.seconds, 6540, "total libres 1 h 49 (109')")
    assert.equal(
      r.justifiedTotalSeconds + r.pendingCountedSeconds,
      r.counted.seconds,
      "justificados + pendientes = total",
    )
  })

  it("reconcileFooterTotals reconstruye el bruto, el justificado y el pendiente", () => {
    const { reconcile } = exactReconcile()
    const footer = reconcileFooterTotals(reconcile)
    assert.equal(footer.libresSeconds, 6540)
    assert.equal(footer.justifiedSeconds, 1140)
    assert.equal(footer.pendingSeconds, 5400)
    assert.equal(footer.bacheTotalSeconds, 2700, "el término baches es el bruto (45')")
    assert.equal(footer.bacheJustifiedSeconds, 1140)
    assert.equal(footer.bachePendingSeconds, 1560)
    assert.equal(footer.excessTotalSeconds, 3840)
    assert.equal(footer.offPeriodSeconds, 0)
    assert.equal(footer.libresSeconds, footer.justifiedSeconds + footer.pendingSeconds)
  })

  it("el footer único cierra con el header (Total libres · justificados · pendientes)", () => {
    const { r, reconcile } = exactReconcile()
    const audit = groupTimelineGapsByExcessBucket(exactUserGaps(), DAY, TOL)
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [
          bucket({ seconds: 1440, pendingMinutes: 24 }),
          bucket({ period: "afternoon", seconds: 2400, pendingMinutes: 40 }),
        ],
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "ana" },
        onChanged: () => {},
        readOnly: true,
        showDate: false,
        auditByBucket: audit,
        reconcile,
      }),
    )
    assert.match(
      html,
      /Total[\s\S]*?1 h 49 min<\/span> libres[\s\S]*?19 min<\/span> justificados[\s\S]*?1 h 30 min<\/span> pendientes/,
      "total de cierre = header",
    )
    assert.doesNotMatch(html, /Baches 51 min/, "el detalle por categoría se eliminó del footer")
    assert.doesNotMatch(html, /Exceso 40 min/)
    assert.doesNotMatch(html, /Fuera de período 0 min/)
    // El header muestra exactamente la misma cuenta (1 h 30 min + 19 min).
    const header = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline: timelineOf(exactUserGaps()), artDate: DAY, toleranceSeconds: TOL }),
    )
    assert.match(header, /1 h 30 min pendientes · 19 min justificados/)
    assert.equal(r.pendingCountedSeconds, 5400, "el header pendiente es 1 h 30 min")
  })

  it("un solo footer: el pie resumido legacy se eliminó del diálogo y del render", () => {
    const { reconcile } = exactReconcile()
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [],
        anchor: { taskId: "t", memberId: "", personId: "ana" },
        onChanged: () => {},
        reconcile,
      }),
    )
    for (const legacy of [/gap\(s\) ·/, /min en el período/, /períodos? con exceso/]) {
      assert.doesNotMatch(html, legacy, `el footer único no repite "${legacy}"`)
    }
    const dialogSource = readFileSync(
      join(process.cwd(), "components/feature/pm-dashboard/detail-dialogs.tsx"),
      "utf8",
    )
    assert.doesNotMatch(dialogSource, /gap\(s\) ·/, "sin el pie 'N gap(s) · …'")
    assert.doesNotMatch(dialogSource, /min en el período/, "sin el segundo footer")
    assert.doesNotMatch(dialogSource, /período con exceso/, "sin el conteo duplicado de exceso")
    assert.match(dialogSource, /<ExcessJustifyList/, "el footer único vive en el bloque compartido")
    assert.match(dialogSource, /reconcile=\{reconcile\}/, "el diálogo alimenta el cierre")
  })
})
