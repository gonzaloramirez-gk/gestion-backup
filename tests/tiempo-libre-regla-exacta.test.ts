/**
 * Regla EXACTA de "tiempo libre" (2026-09-24, autoritativa del usuario):
 *
 * 1. Todo lo ≤ tolerancia NO se cuenta — ni en conteo de pausas ni en
 *    segundos. La tolerancia NO suma a "libres".
 * 2. Lo > tolerancia y < 10 min se suma en el EXCESO con su aporte COMPLETO
 *    (modelo bache-overtime-in-tarea 2026-09-30: la tolerancia es solo el piso
 *    de clasificación, NO se resta del aporte).
 * 3. Lo ≥ 10 min es bache tradicional (duración completa).
 * 4. `libres = baches + exceso` (+ fuera de período neto, ver abajo).
 * 5. Los justificados SIEMPRE se descuentan: libres es NETO de justificados,
 *    tanto de bache como de exceso.
 *
 * Fuera de período (gaps > tolerancia y < 10 min fuera de 09:15–13:00 /
 * 14:00–17:00): cuentan como pausa y tiempo en NETO, no alimentan buckets ni
 * son justificables (decisión documentada previa, compatible con la regla
 * nueva porque el neto excluye la tolerancia).
 *
 * Puro, sin DB: `countCountedPauses` + `libresBreakdownParts` (dominio) +
 * `summarizeBacheTotals` (capa canónica del neto pendiente) + header
 * `MemberTimeline` (pendientes netos de bache Y exceso, sin término de
 * tolerancia).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { countCountedPauses, libresBreakdownParts } from "@/lib/domain/baches"
import { summarizeBacheTotals } from "@/lib/domain/bache-summary"
import { MemberTimeline } from "@/components/feature/seguimiento/member-timeline"
import type { DayTimeline } from "@/lib/domain/seguimiento"

const TOL_3MIN = 180

describe("regla exacta: la tolerancia nunca suma", () => {
  it("gap de 3 min con tolerancia 3 → 0 en conteo Y en segundos", () => {
    const counted = countCountedPauses([{ seconds: 180 }], TOL_3MIN)
    assert.equal(counted.count, 0)
    assert.equal(counted.seconds, 0)
    assert.deepEqual(libresBreakdownParts(counted), [])
  })

  it("gap de 8 min con tolerancia 3 → 1 pausa y 8 min de exceso (G completo)", () => {
    const counted = countCountedPauses([{ seconds: 480 }], TOL_3MIN)
    assert.equal(counted.count, 1)
    assert.equal(counted.excessCount, 1)
    assert.equal(counted.bacheCount, 0)
    assert.equal(counted.seconds, 480)
    assert.equal(counted.excessNetSeconds, 480)
    assert.deepEqual(libresBreakdownParts(counted), ["8 min exceso"])
  })

  it("gap de 12 min → 1 bache de 12 min", () => {
    const counted = countCountedPauses([{ seconds: 720 }], TOL_3MIN)
    assert.equal(counted.count, 1)
    assert.equal(counted.bacheCount, 1)
    assert.equal(counted.seconds, 720)
    assert.equal(counted.bacheSeconds, 720)
  })

  it("fuera de período: gap de 8 min cuenta su aporte completo (8 min), sin bucket", () => {
    const counted = countCountedPauses([{ seconds: 480, period: null }], TOL_3MIN)
    assert.equal(counted.count, 1)
    assert.equal(counted.seconds, 480)
    assert.equal(counted.offPeriodSeconds, 480)
    assert.equal(counted.excessNetSeconds, 0)
  })
})

describe("regla exacta: libres es NETO de justificados", () => {
  it("bache justificado de 25 min → resta 25 de libres", () => {
    const totals = summarizeBacheTotals({
      baches: [{ seconds: 1500, justifiedSeconds: 1500, justified: true }],
      excessByPeriod: [],
      justifiedExcessSeconds: 0,
    })
    assert.equal(totals.bacheSeconds, 1500)
    assert.equal(totals.justifiedSeconds, 1500)
    assert.equal(totals.netSeconds, 0)
  })

  it("exceso justificado resta del neto", () => {
    const totals = summarizeBacheTotals({
      baches: [],
      excessByPeriod: [{ seconds: 2400 }],
      justifiedExcessSeconds: 600,
    })
    assert.equal(totals.excessSeconds, 2400)
    assert.equal(totals.justifiedExcessSeconds, 600)
    assert.equal(totals.netSeconds, 1800)
  })

  it("caso del usuario: baches 26 + exceso 40 − justificados = libres (sin tolerancia)", () => {
    // Baches 26 min (1560 s) + exceso 40 min (2400 s); justificados: 5 min de
    // bache + 10 min de exceso → libres pendientes 51 min (3060 s).
    const totals = summarizeBacheTotals({
      baches: [{ seconds: 1560, justifiedSeconds: 300, justified: true }],
      excessByPeriod: [{ seconds: 2400 }],
      justifiedExcessSeconds: 600,
    })
    assert.equal(totals.bacheSeconds + totals.excessSeconds, 3960)
    assert.equal(totals.netSeconds, 3060)
    // Y el desglose del header no tiene término de tolerancia:
    assert.deepEqual(
      libresBreakdownParts({ bacheSeconds: 1560, excessNetSeconds: 2400, offPeriodSeconds: 0 }),
      ["26 min baches", "40 min exceso"],
    )
    // Misma identidad a través de `countCountedPauses` (bache 26 min + exceso
    // 9 min con tol 2 → aporte 9 min): sin término de tolerancia.
    const counted = countCountedPauses([{ seconds: 1560 }, { seconds: 540 }], 120)
    assert.equal(counted.seconds, 1560 + 540)
    assert.deepEqual(libresBreakdownParts(counted), ["26 min baches", "9 min exceso"])
  })
})

/** Timeline mínima a mano: bache 25 min justificado + exceso 8 min (tol 3). */
function justifiedTimeline(): DayTimeline {
  return {
    intervals: [],
    gaps: [
      {
        fromIso: "2026-09-24T13:00:00.000Z",
        toIso: "2026-09-24T13:25:00.000Z",
        seconds: 1500,
        minutes: 25,
        severity: "descanso-largo",
        coveredBySwitch: false,
        justified: true,
      },
      {
        fromIso: "2026-09-24T13:30:00.000Z",
        toIso: "2026-09-24T13:38:00.000Z",
        seconds: 480,
        minutes: 8,
        severity: "descanso",
        coveredBySwitch: false,
      },
    ],
    lunchWindows: [],
    breakWindows: [],
    coverage: { startIso: "2026-09-24T12:00:00.000Z", endIso: "2026-09-24T17:00:00.000Z" },
    totals: { workSeconds: 3600, gapSeconds: 1980, activePct: 64 },
    switches: [],
  }
}

describe("regla exacta: el header es neto y sin tolerancia", () => {
  it("bache justificado + exceso pendiente: 'pendientes · justificados', sin término de tolerancia", () => {
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, {
        timeline: justifiedTimeline(),
        artDate: "2026-09-24",
        toleranceSeconds: TOL_3MIN,
      }),
    )
    // Libres brutos 1500 + 480 = 1980 (33 min); pendiente 480 (8 min, el
    // aporte completo del cortito).
    assert.match(html, /8 min pendientes · 25 min justificados · 2 pausas \(1 exceso · 1 bache\)/)
    assert.match(html, /title="Desglose pendiente: 8 min exceso/)
    assert.doesNotMatch(html, /title="Desglose[^"]*tolerancia/)
  })

  it("exceso justificado también resta del header", () => {
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, {
        timeline: justifiedTimeline(),
        artDate: "2026-09-24",
        toleranceSeconds: TOL_3MIN,
        justifiedExcessSeconds: 300,
      }),
    )
    assert.match(html, /3 min pendientes · 30 min justificados/)
    assert.doesNotMatch(html, /title="Desglose[^"]*tolerancia/)
  })
})
