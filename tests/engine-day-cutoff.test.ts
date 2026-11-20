/**
 * Corte de jornada del MOTOR (regla del usuario 2026-11-20): todo lo que pasa
 * de las 17:30 ART no cuenta — ni trabajo, ni bache, ni exceso. Cubre además
 * el colapso de la MISMA ventana visible (dos task_id de la misma sesión que
 * truncan al mismo HH:MM) y el formato exacto de segundos sin floats.
 *
 * Caso real de referencia: Mayra Tabare 2026-11-17 (iniciativa 482519d6):
 * una entrega con `submitted_at` 21:00 y `duration` 3 h 57 min derivaba un
 * self-bache "En tarea" 17:03→21:00 de 3 h 55 min, dos veces.
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"

import {
  ENGINE_DAY_END_SEC,
  accumulateCortitoBucketsByMemberDate,
  bacheMinutes,
  clipToEngineDay,
  formatSecondsExact,
  netSecondsOfWindowHM,
  summarizePauseSplit,
} from "@/lib/domain/baches"
import { platformDayExcessGapRanges } from "@/lib/domain/delivery-daily"
import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import { buildIntraBacheDetails, effectiveGapSeconds } from "@/lib/services/task-sheets"
import {
  buildDayTimeline,
  buildNetGaps,
  collapseSameDisplayWindow,
  dedupeDeliveries,
  msToArtDaySeconds,
  toInterval,
  type DeliveryLike,
  type DayTimelineGap,
} from "@/lib/domain/seguimiento"

const DAY = "2026-11-17"
const SCHEMA = "482519d6-151b-42dd-aa83-a3f9d3169575"
const USER = "ext_mtabare"

/** 2026-11-17 21:00 ART = 2026-11-18T00:00:00Z. */
const END_2100 = "2026-11-18T00:00:00Z"
const THREE_H_57 = 3 * 3600 + 57 * 60

function delivery(overrides: Partial<DeliveryLike> & { task_id: string }): DeliveryLike {
  return {
    submitted_at: END_2100,
    duration_seconds: THREE_H_57,
    attempt_number: 1,
    schema_id: SCHEMA,
    rpc_username: USER,
    initiative_name: "Iniciativa",
    ...overrides,
  }
}

describe("corte de jornada 17:30 — dominio", () => {
  it("clipToEngineDay recorta la cola y descarta lo que arranca después", () => {
    assert.deepEqual(clipToEngineDay(17 * 3600, 21 * 3600), {
      fromSec: 17 * 3600,
      toSec: ENGINE_DAY_END_SEC,
    })
    assert.equal(clipToEngineDay(18 * 3600, 21 * 3600), null)
    assert.deepEqual(clipToEngineDay(10 * 3600, 11 * 3600), {
      fromSec: 10 * 3600,
      toSec: 11 * 3600,
    })
  })

  it("una ventana justificable 17:00→21:00 se capa a 17:30", () => {
    assert.equal(netSecondsOfWindowHM("17:00", "21:00"), 30 * 60)
    // 16:00→18:00: break 16:00–16:15 + cola hasta 17:30 = 75 min.
    assert.equal(netSecondsOfWindowHM("16:00", "18:00"), 75 * 60)
  })

  it("formatSecondsExact redondea y nunca imprime floats", () => {
    assert.equal(formatSecondsExact(41.19999999999999), "41 s")
    assert.equal(formatSecondsExact(59.6), "60 s")
    assert.equal(formatSecondsExact(null), "—")
  })
})

describe("corte de jornada 17:30 — motor de baches de plataforma", () => {
  it("una tarea 17:03→21:00 se recorta y deja 25 min, no 3 h 55", () => {
    const interval = toInterval(END_2100, THREE_H_57)
    assert.ok(interval)
    const net = buildNetGaps(
      [{ ...interval!, key: SCHEMA, source: "supabase", initiativeName: "Iniciativa" }],
      { intraToleranceSeconds: 120 },
    )
    const counted = net.counted
    assert.equal(counted.length, 1)
    const gap = counted[0]
    assert.equal(gap.kind, "self")
    // 17:03→17:30 = 27 min; menos la tolerancia de 2 min = 25 min.
    assert.equal(gap.seconds, 25 * 60)
  })

  it("una tarea que arranca después del corte no aporta nada", () => {
    const interval = toInterval("2026-11-18T00:00:00Z", 30 * 60) // 20:30→21:00 ART
    assert.ok(interval)
    const net = buildNetGaps([{ ...interval!, key: SCHEMA, source: "supabase" }], {
      intraToleranceSeconds: 120,
    })
    assert.equal(net.counted.length, 0)
    assert.equal(net.totalSeconds, 0)
  })
})

describe("colapso de la MISMA ventana visible", () => {
  it("dos task_id con el mismo HH:MM y arranques a 30 s se cuentan una vez", () => {
    const rows = [
      delivery({ task_id: "a", submitted_at: END_2100, duration_seconds: THREE_H_57 }),
      // Mismo display (17:03→21:00) pero arranca 30 s más tarde: fuera del
      // épsilon de ±2 s del colapso por mismo arranque.
      delivery({
        task_id: "b",
        submitted_at: "2026-11-18T00:00:30Z",
        duration_seconds: THREE_H_57 + 30,
      }),
    ]
    assert.equal(rows.length, 2)
    const deduped = dedupeDeliveries(rows)
    assert.equal(deduped.length, 1)
    // Sobrevive la de mayor submitted_at (la envolvente).
    assert.equal(deduped[0].task_id, "b")
  })

  it("dos tareas con ventanas distintas NO se colapsan", () => {
    const rows = [
      delivery({ task_id: "a", submitted_at: END_2100, duration_seconds: THREE_H_57 }),
      delivery({
        task_id: "b",
        submitted_at: "2026-11-18T00:10:00Z",
        duration_seconds: THREE_H_57,
      }),
    ]
    assert.equal(collapseSameDisplayWindow([...rows]).length, 2)
  })
})

describe("una sola cuenta: header, cards y buckets dicen lo mismo", () => {
  // Día sintético 10:00–10:35 ART con cobertura parcial (7 min) en el hueco.
  const DAY2 = "2026-09-24"
  const rows: DeliveryLike[] = [
    {
      task_id: "a",
      submitted_at: "2026-09-24T13:05:00.000Z", // 10:05 ART
      duration_seconds: 300, // 10:00→10:05
      attempt_number: 1,
      schema_id: SCHEMA,
      rpc_username: USER,
    },
    {
      task_id: "b",
      submitted_at: "2026-09-24T13:25:00.000Z", // 10:25 ART
      duration_seconds: 300, // 10:20→10:25
      attempt_number: 1,
      schema_id: SCHEMA,
      rpc_username: USER,
    },
  ]
  const coverage = [
    {
      startMs: Date.parse("2026-09-24T13:05:00.000Z"),
      endMs: Date.parse("2026-09-24T13:12:00.000Z"),
      initiativeName: "Otra",
    },
  ]
  const TOL = 120

  it("el exceso prorrateado del bucket es el mismo que el de la timeline", () => {
    const timeline = buildDayTimeline(rows, {
      date: DAY2,
      intraToleranceSeconds: TOL,
      externalWork: coverage,
    })
    const header = summarizePauseSplit(
      timeline.gaps.map((gap) => ({
        seconds: gap.seconds,
        covered: gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0,
        period: periodOfGap(gap),
        ...(gap.parentNetSeconds !== undefined ? { parentNetSeconds: gap.parentNetSeconds } : null),
        ...(gap.alreadyNetted === true ? { alreadyNetted: true } : null),
      })),
      TOL,
    )
    const intervals = rows.map((row) => toInterval(row.submitted_at, row.duration_seconds)!)
    const ranges = platformDayExcessGapRanges(intervals, [], TOL, coverage)
    const buckets = accumulateCortitoBucketsByMemberDate(
      new Map([[USER, new Map([[DAY2, ranges]])]]),
      { maxToleranceSeconds: TOL },
    ).get(USER)?.get(DAY2) ?? []
    const bucketSeconds = buckets.reduce((sum, bucket) => sum + bucket.excessSeconds, 0)
    assert.equal(bucketSeconds, header.counted.excessNetSeconds, "bucket == término exceso del header")
  })

  it("las cards del modal suman el mismo pendiente de baches que el header", () => {
    const timeline = buildDayTimeline(rows, {
      date: DAY2,
      intraToleranceSeconds: TOL,
      externalWork: coverage,
    })
    const header = summarizePauseSplit(
      timeline.gaps.map((gap) => ({
        seconds: gap.seconds,
        covered: gap.coveredBySwitch === true || (gap.coveredByInitiative?.length ?? 0) > 0,
        period: periodOfGap(gap),
        ...(gap.parentNetSeconds !== undefined ? { parentNetSeconds: gap.parentNetSeconds } : null),
        ...(gap.alreadyNetted === true ? { alreadyNetted: true } : null),
      })),
      TOL,
    )
    const modal = buildSingleModalGaps(rows as never, DAY2, coverage, [], [], [], TOL)
    const cardsBache = modal.gaps.reduce((sum, gap) => sum + gap.pendingNetSeconds, 0)
    assert.equal(bacheMinutes(cardsBache), bacheMinutes(header.pendingBacheSeconds))
  })
})

describe("corte de jornada 17:30 — planilla", () => {
  it("effectiveGapSeconds recorta la cola de la jornada", () => {
    assert.equal(
      effectiveGapSeconds("2026-11-17 17:00:00", "2026-11-17 21:00:00"),
      30 * 60,
    )
    assert.equal(effectiveGapSeconds("2026-11-17 18:00:00", "2026-11-17 21:00:00"), 0)
  })

  it("el remanente intra recorta ventana y neto en 17:30", () => {
    const rows = [
      {
        memberId: "m1",
        date: DAY,
        timestampStart: `${DAY} 17:03:00`,
        timestampEnd: `${DAY} 21:00:00`,
      },
    ]
    const intra = buildIntraBacheDetails(rows as never, 120, new Map())
    const gap = intra.get("m1")?.get(DAY)?.[0]
    assert.ok(gap)
    assert.equal(gap.from, `${DAY} 17:03:00`)
    assert.equal(gap.to, `${DAY} 17:30:00`)
    // 27 min de ventana − 2 min de tolerancia = 25 min.
    assert.equal(gap.seconds, 25 * 60)
  })
})

/** Período de exceso de una pieza de timeline (mismo criterio que el header). */
function periodOfGap(gap: DayTimelineGap): ReturnType<typeof periodOfDaySeconds> {
  return periodOfDaySeconds(msToArtDaySeconds(Date.parse(gap.fromIso)))
}

function periodOfDaySeconds(seconds: number): "morning" | "afternoon" | null {
  if (seconds >= 9 * 3600 + 15 * 60 && seconds < 13 * 3600) return "morning"
  if (seconds >= 14 * 3600 && seconds < 17 * 3600) return "afternoon"
  return null
}
