/**
 * Regresión caso Mai (Mailén Sol Cabero 11:56→12:46).
 *
 * Desfasaje /seguimiento: la tarea corta (60-80 s, 11:55:xx→11:56:xx) + espera
 * hasta las 12:46:xx pintaba barra roja FULL de 50' en la timeline, mientras
 * cards/dialog neteaban el break flexible (35' neto + 15' auto). Causa: la
 * timeline visual pintaba `gap.seconds` crudo e ignoraba `autoBreakSeconds`
 * (divergencia presentación cruda vs neta + ancla + truncado HH:MM, no error
 * de cálculo: gap único, sin merge fusionado).
 *
 * Fija (solo presentación, regla flex intacta):
 * - La barra parte neto (severidad por neto) + tramo auto gris lunch/break.
 * - `timelineGapSplit` expone neto + auto (paridad timeline↔dialog↔cards).
 * - El diálogo conserva el ancla y aclara que la corta no es el bache.
 *
 * Patrón node:test puro (sin BD), como tests/seguimiento-flex.test.ts:
 * `buildDayTimeline` + `timelineFlexAutoBreak` + `timelineGapSplit` +
 * `toTaskViews` con tolerancia <60 s por truncado HH:MM (`toArgTime` pisa
 * segundos: la ventana flex ve "11:56"→"12:46" = 3000 s exactos).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import { bacheMinutes, formatBacheMinutes, FLEX_BREAK_ALLOWANCE_SEC, LONG_BACHE_MINUTES } from "@/lib/domain/baches"
import {
  buildDayTimeline,
  buildNetGaps,
  getDayTimelineSeverity,
  timelineFlexAutoBreak,
  timelineGapAutoSeconds,
  timelineGapNetSeconds,
  toInterval,
} from "@/lib/domain/seguimiento"
import { formatDuration } from "@/components/feature/seguimiento/format"
import { timelineGapSplit } from "@/components/feature/seguimiento/member-timeline"
import { isBacheDuration, buildSingleModalGaps, toTaskViews } from "@/components/feature/seguimiento/member-dialog"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import type { JustifiedBacheWindow } from "@/lib/actions/pm-dashboard"

const DATE = "2026-09-15"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 15, hour + 3, minute, second)).toISOString()
}

function maiRow(taskId: string, endH: number, endM: number, endS: number, durationSeconds: number): InitiativeDeliveryRow {
  return {
    task_id: taskId,
    submitted_at: artIso(endH, endM, endS),
    duration_seconds: durationSeconds,
    attempt_number: 1,
    schema_id: "s-mai",
    initiative_name: "Iniciativa Mai",
  } as InitiativeDeliveryRow
}

// Tarea corta 11:55:10→11:56:20 (70 s) + siguiente inicio 12:46:10:
// espera wall 2990 s ≈ 3000 (pre-almuerzo, sin lunch).
function maiRows(): InitiativeDeliveryRow[] {
  return [maiRow("t-mai", 11, 56, 20, 70), maiRow("t-next", 12, 47, 10, 60)]
}

describe("caso Mai — gap wall ≈3000 s con auto 900 vía fuente única", () => {
  it("buildDayTimeline detecta el gap crudo; timelineFlexAutoBreak otorga 900", () => {
    const tl = buildDayTimeline(maiRows())
    assert.equal(tl.gaps.length, 1)
    const gap = tl.gaps[0]
    assert.ok(gap)
    // Wall ≈ 50' (tolerancia <60 s por truncado HH:MM).
    assert.ok(Math.abs(gap.seconds - 3000) < 60, `gap.seconds=${gap.seconds}`)
    // El builder sigue lunch-only: totales crudos, auto ausente.
    assert.equal(tl.totals.gapSeconds, gap.seconds)
    assert.equal(gap.autoBreakSeconds, undefined)

    const auto = timelineFlexAutoBreak(tl.gaps, DATE)
    assert.equal(auto.length, 1)
    assert.equal(auto[0], FLEX_BREAK_ALLOWANCE_SEC)
    assert.equal(auto[0], 900)
  })
})

describe("caso Mai — timeline split parte neto ≈2100 + auto 900", () => {
  it("gapSeconds neto + autoBreakSeconds, severidad por neto", () => {
    const tl = buildDayTimeline(maiRows())
    // Neteo como el servicio (buildDailyReport/getMemberDayTimeline): el auto
    // viaja en gaps[].autoBreakSeconds, seconds sigue crudo.
    const auto = timelineFlexAutoBreak(tl.gaps, DATE)
    for (let i = 0; i < tl.gaps.length; i++) {
      const granted = auto[i] ?? 0
      if (granted > 0) tl.gaps[i].autoBreakSeconds = granted
    }
    const split = timelineGapSplit(tl)
    assert.equal(split.autoBreakSeconds, 900)
    assert.equal(split.autoBreakCount, 1)
    // Neto ≈ 35' (tolerancia <60 s por truncado HH:MM).
    assert.ok(Math.abs(split.gapSeconds - 2100) < 60, `net=${split.gapSeconds}`)
    assert.ok(Math.abs(split.pendingSeconds - 2100) < 60)
    // Helpers de fuente única: neto = max(0, seconds − auto).
    const gap = tl.gaps[0]
    assert.ok(gap)
    assert.equal(timelineGapAutoSeconds(gap.seconds, gap.autoBreakSeconds), 900)
    assert.equal(timelineGapNetSeconds(gap.seconds, gap.autoBreakSeconds), split.gapSeconds)
    // El neto sigue rojo (35' > 30'): la barra es rojo-neto + gris-auto,
    // nunca roja full de 50'.
    assert.equal(getDayTimelineSeverity(split.gapSeconds), "descanso-largo")
  })
})

describe("caso Mai — diálogo conserva el ancla con gapAfter ≈3000 ±60 y auto 900", () => {
  it("contrato histórico intacto + ancla portadora no-bache con flex", () => {
    const rows = maiRows()
    assert.deepEqual(toTaskViews(rows, DATE), [])
    const views = toTaskViews(rows, DATE, [], { includeAnchors: true })
    assert.equal(views.length, 1)
    const anchor = views[0]
    assert.ok(anchor)
    // La fila NO es bache (corta) pero su espera SÍ (≥10 min).
    assert.ok(anchor.durationSeconds < 600)
    assert.equal(isBacheDuration(anchor.durationSeconds), false)
    assert.ok(Math.abs(anchor.gapAfterSeconds - 3000) < 60, `gapAfter=${anchor.gapAfterSeconds}`)
    assert.equal(anchor.gapAfterFromHM, "11:56")
    assert.equal(anchor.gapAfterToHM, "12:46")
    assert.equal(anchor.gapAfterAutoBreakSeconds, 900)
  })
})

describe("caso Mai — paridad timeline neta == dialog neta (<60 s), stacked/donut mismo neto", () => {
  it("una sola matemática en las cuatro superficies", () => {
    const tl = buildDayTimeline(maiRows())
    const auto = timelineFlexAutoBreak(tl.gaps, DATE)
    for (let i = 0; i < tl.gaps.length; i++) {
      const granted = auto[i] ?? 0
      if (granted > 0) tl.gaps[i].autoBreakSeconds = granted
    }
    const split = timelineGapSplit(tl)
    const timelineNet = split.gapSeconds

    const views = toTaskViews(maiRows(), DATE, [], { includeAnchors: true })
    const anchor = views[0]
    assert.ok(anchor)
    const dialogNet = Math.max(
      0,
      anchor.gapAfterSeconds - Math.min(anchor.gapAfterSeconds, anchor.gapAfterAutoBreakSeconds ?? 0),
    )
    assert.ok(Math.abs(timelineNet - dialogNet) < 60, `timeline=${timelineNet} dialog=${dialogNet}`)

    // Stacked (misma vía que seguimiento-view: auto servido o recompute
    // idempotente en timelines viejas, cubiertos fuera).
    const gaps = tl.gaps
    const hasAuto = gaps.some((gap) => (gap.autoBreakSeconds ?? 0) > 0)
    const autoArr = hasAuto ? gaps.map((gap) => gap.autoBreakSeconds ?? 0) : timelineFlexAutoBreak(gaps, DATE)
    let stacked = 0
    for (let i = 0; i < gaps.length; i++) {
      const gap = gaps[i]
      if (!gap || (gap.coveredByInitiative?.length ?? 0) > 0) continue
      stacked += timelineGapNetSeconds(gap.seconds, autoArr[i])
    }
    assert.equal(stacked, timelineNet)

    // Donut: el neto vive en descanso-largo (100 % a break ya fuera).
    const buckets = { micro: 0, descanso: 0, "descanso-largo": 0 } as Record<string, number>
    for (let i = 0; i < gaps.length; i++) {
      const gap = gaps[i]
      if (!gap || (gap.coveredByInitiative?.length ?? 0) > 0) continue
      const net = timelineGapNetSeconds(gap.seconds, autoArr[i])
      if (net <= 0) continue
      buckets[gap.severity] = (buckets[gap.severity] ?? 0) + net
    }
    assert.equal(buckets["descanso-largo"], timelineNet)
    assert.equal(buckets["descanso"], 0)
    assert.equal(buckets["micro"], 0)
  })
})

/**
 * Doble-modal Mai unificado (2026-09-16, solo display, regla flex intacta).
 *
 * Fixture: ancla corta 11:55:10→11:56:20 (70 s) + espera 11:56:20→12:45:20
 * (2940 s = 49′) con auto 900 (neto 2040 s = 34′) + mid 12:45:20→12:50:10
 * (290 s, su hueco a 14:09 es neto 540 s <600 y no cuenta) + self
 * 14:09:10→14:34:00 (1490 s). El mid se filtra (no es bache ni ancla);
 * quedan ancla + self. Total neto flex 2040+1490 = 3530 s = 59′.
 */
function maiDoubleModalRows(): InitiativeDeliveryRow[] {
  return [
    maiRow("t-anchor", 11, 56, 20, 70),
    maiRow("t-mid", 12, 50, 10, 290),
    maiRow("t-self", 14, 34, 0, 1490),
  ]
}

describe("doble-modal Mai — display unificado round (1490 s = 25 en M1 y M2)", () => {
  it("toTaskViews minutes === getBacheWindows minutes (clava 24==25 → 25)", () => {
    const views = toTaskViews(maiDoubleModalRows(), DATE, [], { includeAnchors: true })
    assert.equal(views.length, 2)
    const self = views.find((v) => v.taskId === "t-self")
    assert.ok(self)
    assert.equal(self.durationSeconds, 1490)
    // El floor viejo diverge (24) — los baches usan round canónico (25).
    assert.equal(formatDuration(1490), "24 min")
    assert.equal(formatBacheMinutes(1490), "25 min")
    assert.equal(bacheMinutes(self.durationSeconds), 25)

    // M2 = buildNetGaps canónico + round (misma fuente que
    // getBacheWindowsCore: minutes = Math.round(seconds/60) → bacheMinutes).
    const intervals = maiDoubleModalRows()
      .map((r) => {
        const iv = toInterval(r.submitted_at, r.duration_seconds)
        assert.ok(iv)
        return { ...iv, key: "supabase:s-mai" }
      })
      .sort((a, b) => a.startMs - b.startMs)
    const net = buildNetGaps(intervals, { thresholdSeconds: 600 })
    const m2Self = net.counted.find((g) => g.kind === "self")
    assert.ok(m2Self)
    assert.equal(m2Self.seconds, 1490)
    assert.equal(bacheMinutes(m2Self.seconds), bacheMinutes(self.durationSeconds))
    assert.equal(bacheMinutes(m2Self.seconds), 25)
  })
})

describe("doble-modal Mai — etiqueta largo compartida M1 ⟺ M2", () => {
  it("gap 49′ es largo en ambas (ancla 1 min sigue tarea corta)", () => {
    const views = toTaskViews(maiDoubleModalRows(), DATE, [], { includeAnchors: true })
    const anchor = views.find((v) => v.taskId === "t-anchor")
    assert.ok(anchor)
    // El ancla sigue "(tarea corta)" pero su espera se etiqueta largo.
    assert.ok(anchor.durationSeconds < 600)
    assert.equal(isBacheDuration(anchor.durationSeconds), false)
    assert.equal(bacheMinutes(anchor.gapAfterSeconds), 49)
    assert.equal(formatBacheMinutes(anchor.gapAfterSeconds), "49 min")
    // M1 (member-dialog) ⟺ M2 (detail-dialogs: minutes >= LONG_BACHE_MINUTES).
    const m1Long = bacheMinutes(anchor.gapAfterSeconds) >= LONG_BACHE_MINUTES
    const m2Long = bacheMinutes(anchor.gapAfterSeconds) >= LONG_BACHE_MINUTES
    assert.equal(m1Long, true)
    assert.equal(m2Long, true)
    assert.equal(m1Long, m2Long)
    // El self de 25′ no es largo en ninguna.
    const self = views.find((v) => v.taskId === "t-self")
    assert.ok(self)
    assert.equal(bacheMinutes(self.durationSeconds) >= LONG_BACHE_MINUTES, false)
  })
})

describe("doble-modal Mai — header pendiente 34 + total 59 (self justificado)", () => {
  it("pendiente neto + total neto flex en minutos canónicos", () => {
    const views = toTaskViews(maiDoubleModalRows(), DATE, [], { includeAnchors: true })
    const anchor = views.find((v) => v.taskId === "t-anchor")
    const self = views.find((v) => v.taskId === "t-self")
    assert.ok(anchor)
    assert.ok(self)
    assert.equal(anchor.gapAfterAutoBreakSeconds, 900)
    assert.equal(self.autoBreakSeconds ?? 0, 0)
    // Header M1 con el self justificado: pendiente = solo gap neto,
    // total = gap neto + self (segundos exactos, copy en minutos).
    const gapNet = Math.max(0, anchor.gapAfterSeconds - anchor.gapAfterAutoBreakSeconds)
    const selfNet = Math.max(0, self.durationSeconds - (self.autoBreakSeconds ?? 0))
    assert.equal(gapNet, 2040)
    assert.equal(selfNet, 1490)
    assert.equal(bacheMinutes(gapNet), 34)
    assert.equal(bacheMinutes(gapNet + selfNet), 59)
    assert.equal(formatBacheMinutes(gapNet), "34 min")
    assert.equal(formatBacheMinutes(gapNet + selfNet), "59 min")
  })
})

/**
 * Modal único Mai (2026-09-16, sin encadenado): UN solo modal con TODO ≥10′
 * del día, incluidos justificados con badge. Misma fixture día completo
 * (ancla 11:56 + mid + self 14:09 1490 s justificado): la lista pura
 * (buildSingleModalGaps, sin segundo fetch) trae 2 items, total neto 59 =
 * pendiente 34 + justificado 25, break 15. El botón Ver encadenado no existe:
 * justificar/anular es inline por fila con estos mismos datos.
 */
describe("modal único Mai — día completo ≥10′ incl. justificados, sin segundo fetch", () => {
  it("2 items (gap 49′ + self 25′ justificado), total 59 = 34 + 25, break 15", () => {
    const rows = maiDoubleModalRows()
    const justifyWindows: JustifiedBacheWindow[] = [
      {
        date: DATE,
        from: "11:56",
        to: "12:45",
        minutes: 49,
        autoBreak: false,
        justification: null,
        justifications: [],
        justifiedMinutes: 0,
        pendingMinutes: 49,
        voidedJustifications: [],
        canJustify: true,
        canVoid: false,
      },
      {
        date: DATE,
        from: "14:09",
        to: "14:34",
        minutes: 25,
        autoBreak: false,
        justification: {
          id: "j-self",
          motive: "Guardia acordada",
          link: null,
          authorUserId: "u-sup",
          authorName: "supervisor",
          createdAt: `${DATE}T15:00:00.000Z`,
          minutes: 25,
        },
        justifications: [
          {
            id: "j-self",
            motive: "Guardia acordada",
            link: null,
            authorUserId: "u-sup",
            authorName: "supervisor",
            createdAt: `${DATE}T15:00:00.000Z`,
            minutes: 25,
          },
        ],
        justifiedMinutes: 25,
        pendingMinutes: 0,
        voidedJustifications: [],
        canJustify: false,
        canVoid: false,
      },
    ]
    // Una sola llamada pura con lo de la carga inicial (filas + justificados).
    const single = buildSingleModalGaps(rows, DATE, [], justifyWindows)
    assert.equal(single.gaps.length, 2)
    for (const gap of single.gaps) {
      assert.ok(gap.seconds >= 600, `${gap.from}→${gap.to} seconds=${gap.seconds}`)
    }
    const byFrom = new Map(single.gaps.map((gap) => [gap.from, gap]))
    const gapWait = byFrom.get("11:56")
    const self = byFrom.get("14:09")
    assert.ok(gapWait)
    assert.ok(self)
    assert.equal(gapWait.kind, "gap")
    assert.equal(self.kind, "self")
    // Incluye el justificado con badge + auto-break con badge.
    assert.equal(self.isJustified, true)
    assert.equal(gapWait.isJustified, false)
    assert.equal(gapWait.autoBreakSeconds, 900)
    assert.equal(self.autoBreakSeconds ?? 0, 0)
    // Bache largo solo el gap de 49′ (canónico en ambas).
    assert.equal(bacheMinutes(gapWait.seconds) >= LONG_BACHE_MINUTES, true)
    assert.equal(bacheMinutes(self.seconds) >= LONG_BACHE_MINUTES, false)
    // Header único en minutos canónicos: total = pendientes + justificados.
    assert.equal(bacheMinutes(single.totals.totalNetSeconds), 59)
    assert.equal(bacheMinutes(single.totals.pendingNetSeconds), 34)
    assert.equal(bacheMinutes(single.totals.justifiedNetSeconds), 25)
    assert.equal(bacheMinutes(single.totals.breakSeconds), 15)
    assert.equal(
      single.totals.totalNetSeconds,
      single.totals.pendingNetSeconds + single.totals.justifiedNetSeconds,
    )
    // El ancla corta conserva su explainer (no es bache propio).
    assert.equal(gapWait.anchorTaskId, "t-anchor")
    assert.ok((gapWait.anchorSeconds ?? 0) < 600)
    assert.equal(single.switches.length, 0)
  })
})
