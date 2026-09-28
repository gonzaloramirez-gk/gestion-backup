/**
 * % activo del header (decisión 2026-09-25) = `trabajo / (trabajo + libres
 * PENDIENTES del modelo de pausas)`:
 * - el denominador es el MISMO "pendientes" que cierra el header/footer
 *   (`pendingCountedSeconds`), no los `gapSeconds` crudos;
 * - los justificados NO penalizan (no entran a ninguno de los dos términos);
 * - los micro-huecos bajo la tolerancia de la vista tampoco cuentan.
 *
 * Caso real (Santiago Salinas, planilla M6 2026-09-16): 177' de trabajo con
 * 1 h 6 min pendientes (2 baches 15'+11' + exceso 14'+26', 25' justificados
 * afuera) → 73%.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { MemberTimeline } from "@/components/feature/seguimiento/member-timeline"
import { activePctOfPending } from "@/lib/domain/baches"
import type { DayTimeline, DayTimelineGap } from "@/lib/domain/seguimiento"

const DAY = "2026-09-25"
const TOL = 180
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

function timelineOf(gaps: readonly DayTimelineGap[], workSeconds: number): DayTimeline {
  return {
    intervals: [],
    gaps: [...gaps],
    lunchWindows: [],
    breakWindows: [],
    coverage: { startIso: artIso(8, 0), endIso: artIso(18, 0) },
    totals: { workSeconds, gapSeconds: gaps.reduce((s, g) => s + g.seconds, 0), activePct: 0 },
    switches: [],
  } as unknown as DayTimeline
}

function header(gaps: readonly DayTimelineGap[], workSeconds: number): string {
  return renderToStaticMarkup(
    createElement(MemberTimeline, { timeline: timelineOf(gaps, workSeconds), artDate: DAY, toleranceSeconds: TOL }),
  )
}

describe("% activo: trabajo / (trabajo + libres pendientes)", () => {
  it("caso real: 177' de trabajo con 66' pendientes = 73%", () => {
    assert.equal(activePctOfPending(177 * 60, 66 * 60), 73)
  })

  it("sin pendientes el % es 100; sin trabajo es 0; sin nada es 100", () => {
    assert.equal(activePctOfPending(3600, 0), 100)
    assert.equal(activePctOfPending(0, 900), 0)
    assert.equal(activePctOfPending(0, 0), 100)
  })

  it("un micro-hueco bajo tolerancia NO baja el %: solo el bache entra al denominador", () => {
    // 59' de trabajo + 100 s de micro (≤180 s, ignorado) + 15' de bache.
    // Denominador = 15' → 59/(59+15) = 80%. El ratio legacy con gapSeconds
    // crudos daría 78%.
    const html = header([gap(10, 0, 100), gap(11, 0, 900)], 3540)
    assert.match(html, /80% activo/, "el micro-hueco no penaliza")
    assert.equal(activePctOfPending(3540, 900), 80)
    assert.equal(activePctOfPending(3540, 1000), 78, "el ratio legacy (todos los gaps) diferiría")
  })

  it("un bache justificado no penaliza: pendientes 0 → 100% y el header lo lista aparte", () => {
    const html = header([gap(10, 0, 1500, { justified: true })], 3600)
    assert.match(html, /100% activo/, "justificado no baja el %")
    assert.match(html, /0 min pendientes · 25 min justificados/, "el justificado vive en su propio término")
  })

  it("el % cierra con las libres del header: pendiente 0 ⟺ 100%", () => {
    const gaps = [gap(9, 30, 900, { justified: true }), gap(14, 0, 600)]
    const html = header(gaps, 3600)
    // pendientes = 600 s (10') → 3600/(3600+600) = 86%
    assert.match(html, /86% activo/)
    assert.match(html, /10 min pendientes · 15 min justificados/)
  })
})
