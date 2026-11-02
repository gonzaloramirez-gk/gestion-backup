/**
 * Regresión del caso reportado 2026-10-20 (Search 1P Legacy / Maria del Carmen
 * Nicole Fernandez): una entrega de 6441 s (15:25:20→17:12:41 ART) genera un
 * self-bache de 92′ (5541 s post-break). Dentro del hueco hay UNA sesión de
 * captcha de 14.5′ (15:44:57→15:59:27). Antes el supervisor descartaba los 92′
 * enteros (incluso el tramo 16:15→17:12 sin captcha); el PM no veía captcha.
 * Con el prorrateo (decisión usuario 2026-10-20) ambas superficies deben
 * mostrar 77′ de bache + 14.5′ de "Cambio de iniciativa".
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import type { ExternalWorkInterval } from "@/lib/domain/seguimiento"
import { buildDayTimeline } from "@/lib/domain/seguimiento"
import { aggregateBachesOverview } from "@/lib/services/baches-overview"
import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import { timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"

const DAY = "2026-10-20"
const TOL = 120

/** 2026-10-20 20:12:41Z = 17:12:41 ART, duración 6441 s (1 h 47′ 21″). */
function rows(): InitiativeDeliveryRow[] {
  return [
    {
      task_id: "search-1p",
      schema_id: "sch-search",
      initiative_name: "Search 1P Legacy",
      submitted_at: "2026-10-20T20:12:41.051320+00:00",
      duration_seconds: 6441,
      attempt_number: 1,
      rpc_username: "ext_carmfern",
      rpc_full_name: "María del Carmen Fernandez",
      art_date: DAY,
    } as unknown as InitiativeDeliveryRow,
  ]
}

/** Sesión de captcha 15:44:57→15:59:27 ART (14.5′, 870 s). */
function captcha(): ExternalWorkInterval[] {
  return [
    {
      startMs: Date.UTC(2026, 9, 20, 18, 44, 57),
      endMs: Date.UTC(2026, 9, 20, 18, 59, 27),
      initiativeName: "Captcha",
    },
  ]
}

describe("2026-10-20: captcha prorrateado (PM ≡ supervisor)", () => {
  it("timeline: 77′ de bache + 14.5′ de captcha, no 0 baches", () => {
    const timeline = buildDayTimeline(rows(), { externalWork: captcha() })
    const bache = timeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) === 0)
    const covered = timeline.gaps.filter((gap) => (gap.coveredByInitiative?.length ?? 0) > 0)
    assert.ok(bache, "el bache sigue existiendo")
    assert.equal(bache!.seconds, 4671, "5541 s netos − 870 s de captcha")
    assert.equal(covered.length, 1)
    assert.deepEqual(covered[0]!.coveredByInitiative, ["Captcha"])
    assert.equal(covered[0]!.seconds, 870)
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.pendingBacheSeconds, 4671, "header: 77′ pendientes")
    assert.equal(r.counted.bacheCount, 1)
    assert.equal(timeline.totals.coveredGapSeconds, 870)
    assert.equal(timeline.totals.gapSeconds, 4671)
  })

  it("el tramo 16:15→17:12 (sin captcha) NUNCA se cubre", () => {
    const timeline = buildDayTimeline(rows(), { externalWork: captcha() })
    const bache = timeline.gaps.find((gap) => (gap.coveredByInitiative?.length ?? 0) === 0)!
    assert.ok(bache.pieces && bache.pieces.length >= 2, "el self queda partido en los tramos no cubiertos")
    const tail = bache.pieces!.find(
      (piece) => new Date(piece.fromIso).getTime() === Date.UTC(2026, 9, 20, 19, 15, 0),
    )
    assert.ok(tail, "pieza que arranca 16:15 ART")
    assert.ok(
      Math.abs(new Date(tail!.toIso).getTime() - Date.UTC(2026, 9, 20, 20, 12, 41)) < 200,
      "17:12:41 ART",
    )
    assert.ok(tail!.seconds > 3400, "≈58′ quedan como bache")
  })

  it("diálogo del supervisor: mismo bache y switch de 14.5′", () => {
    const result = buildSingleModalGaps(rows(), DAY, captcha(), [], [])
    assert.equal(result.gaps.length, 1)
    assert.equal(result.gaps[0]!.seconds, 4671)
    assert.equal(result.gaps[0]!.kind, "self")
    assert.equal(result.switches.length, 1)
    assert.equal(result.switches[0]!.from, "15:44")
    assert.equal(result.switches[0]!.to, "15:59")
    assert.equal(result.switches[0]!.seconds, 870)
    assert.deepEqual(result.switches[0]!.coveredBy, ["Captcha"])
    assert.equal(result.totals.pendingNetSeconds, 4671)
    assert.equal(result.totals.switchCount, 1)
  })

  it("sin captcha el bache completo es 92′ (control)", () => {
    const timeline = buildDayTimeline(rows())
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.pendingBacheSeconds, 5541)
    const modal = buildSingleModalGaps(rows(), DAY, [], [], [])
    assert.equal(modal.totals.pendingNetSeconds, 5541)
    assert.equal(modal.switches.length, 0)
  })

  it("PM overview: mismo bache prorrateado y switch de captcha", () => {
    const personKey = "maria.del.carmen.nicole.fernandez"
    const groups = aggregateBachesOverview({
      tasks: [],
      members: [
        {
          id: "member-1",
          name: "Maria del Carmen Nicole Fernandez",
          displayName: "Maria del Carmen Nicole Fernandez",
          personId: personKey,
          celula: null,
        },
      ],
      rowsByTask: new Map(),
      busy: new Map(),
      scopeCelulas: null,
      supabaseBaches: [
        {
          personKey,
          displayName: "Maria del Carmen Nicole Fernandez",
          celula: null,
          taskId: "supabase:sch-search",
          taskTitle: "Search 1P Legacy",
          baches: [
            {
              date: DAY,
              from: "15:25",
              to: "17:12",
              seconds: 5541,
              justified: false,
              justificationMotive: null,
              kind: "self",
              pieces: [
                { from: "15:25", to: "16:00", seconds: 2080 },
                { from: "16:15", to: "17:12", seconds: 3461 },
              ],
            },
          ],
          coverage: [],
        },
      ],
      captchaCoverage: [
        {
          personKey,
          date: DAY,
          startSec: 15 * 3600 + 44 * 60 + 57,
          endSec: 15 * 3600 + 59 * 60 + 27,
          name: "Captcha",
        },
      ],
    })
    const task = groups.flatMap((group) => group.persons).find((p) => p.key === personKey)?.tasks[0]
    assert.ok(task, "la persona/tarea entra al overview")
    // El overview trabaja en HH:MM (precisión heredada): el remanente difiere
    // del timeline en los segundos de los bordes, pero los MINUTOS canónicos
    // son los mismos (77.85′ → 78′).
    assert.equal(Math.round(task!.netSeconds / 60), 78, "78′ de bache, no 92′ ni 0")
    assert.equal(Math.round(task!.baches[0]!.seconds / 60), 78)
    assert.equal(task!.switches.length, 1)
    assert.equal(Math.round(task!.switches[0]!.seconds), 870)
    assert.deepEqual(task!.switches[0]!.coveredBy, ["Captcha"])
  })
})
