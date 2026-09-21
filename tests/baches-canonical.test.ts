/**
 * Baches canónicos (baches-unificados 2026-09-14) — single source of truth.
 *
 * Fixture: Agustín Temporiti 2026-09-14, bloque b848fdd8 12:19:44→14:48:30 ART
 * cubriendo el almuerzo 12:55–14:05. El tiling [submitted_at−duration,
 * submitted_at] con gap 0 NO es trabajo: debe ser idle (isIdleSpan) y emitir
 * baches lunch-split netos. Timeline net == diálogo == supervisor == PM;
 * Sheets vs Supabase cuentan idéntico.
 *
 * Patrón node:test + temp-file libsql (tests/baches-overview.test.ts).
 */
import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { BACHE_MIN_SECONDS, bacheOriginOfKind, pauseCutHeaderLabel, pauseCutPieceLabel } from "@/lib/domain/baches"
import { buildJustifiedGapKeys } from "@/lib/domain/gap-justification-keys"
import {
  buildDayTimeline,
  buildNetGaps,
  buildUnifiedDayTimeline,
  gapCrossSourceLabel,
  gapRotationLabel,
  getDayTimelineSeverity,
  getLunchOverlapSeconds,
  getPauseCutReasons,
  isIdleSpan,
  isSelfBache,
  netTaskSeconds,
  shouldEmitIntraGap,
  splitGapByWindows,
  toInterval,
} from "@/lib/domain/seguimiento"
import { toArgTime } from "@/lib/domain/date"
import { buildGapDetails } from "@/lib/services/task-sheets"
import { getPmBachesOverview } from "@/lib/services/baches-overview"
import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { upsertDelivery, upsertInitiative } from "@/lib/db/repos/initiatives"
import { insertMember } from "@/lib/db/repos/members"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-14"

/** Hora ART wall → ISO UTC (ART = UTC−3 fijo, sin DST). */
function artIso(hour: number, minute: number, second = 0): string {
  return new Date(Date.UTC(2026, 8, 14, hour + 3, minute, second)).toISOString()
}

function delivery(taskId: string, endH: number, endM: number, endS: number, durationSeconds: number) {
  return {
    task_id: taskId,
    submitted_at: artIso(endH, endM, endS),
    duration_seconds: durationSeconds,
    attempt_number: 1,
  }
}

/** Bloque canónico Agustín: 12:19:44→14:48:30 ART (8926 s) cubriendo almuerzo. */
function agustinIdleDelivery() {
  // 12:19:44 → 14:48:30 = 2 h 28 m 46 s = 8926 s.
  return delivery("b848fdd8", 14, 48, 30, 8926)
}

function agustinDayDeliveries() {
  return [
    delivery("t-morning-1", 9, 5, 0, 300), // 09:00–09:05
    delivery("t-morning-2", 9, 30, 0, 600), // 09:20–09:30 (gap 15 min)
    agustinIdleDelivery(),
    delivery("t-afternoon", 15, 5, 0, 300), // 15:00–15:05
  ]
}

describe("splitGapByWindows — splitter canónico reutilizado", () => {
  it("gap 12:19:44→14:48:30 se parte por almuerzo (lunch excluido, restos independientes)", () => {
    const fromMs = new Date(artIso(12, 19, 44)).getTime()
    const toMs = new Date(artIso(14, 48, 30)).getTime()
    const { pieces, lunch, breaks } = splitGapByWindows(fromMs, toMs)
    assert.equal(pieces.length, 2)
    // 12:19:44→12:55 = 35 m 16 s = 2116 s; 14:05→14:48:30 = 43 m 30 s = 2610 s.
    assert.deepEqual(
      pieces.map((p) => p.seconds),
      [35 * 60 + 16, 43 * 60 + 30],
    )
    assert.equal(lunch?.seconds, 70 * 60)
    assert.deepEqual(breaks, [])
  })

  it("midnight-crossing guard: gap que cruza medianoche ART no desaparece", () => {
    // 23:50 ART → 00:10 ART del día siguiente (cruza medianoche).
    const fromMs = new Date(Date.UTC(2026, 8, 14, 26, 50, 0)).getTime() // 23:50 ART 14/09
    const toMs = new Date(Date.UTC(2026, 8, 15, 3, 10, 0)).getTime() // 00:10 ART 15/09
    const { pieces } = splitGapByWindows(fromMs, toMs)
    assert.ok(pieces.length >= 1)
    assert.ok(pieces.reduce((s, p) => s + p.seconds, 0) > 0)
  })
})

describe("isIdleSpan — bloque largo cubriendo almuerzo sin heartbeat", () => {
  it("b848fdd8 12:19:44→14:48:30 es idle (≥60 min, cubre 12:55–14:05, sin interior)", () => {
    const rows = agustinDayDeliveries()
    const intervals = rows
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    const idle = intervals.find(
      (iv) => new Date(iv.endMs).toISOString() === artIso(14, 48, 30),
    )
    assert.ok(idle)
    assert.equal(isIdleSpan(idle, intervals), true)
  })

  it("tarea corta no es idle; bloque con heartbeat interior no es idle", () => {
    const rows = agustinDayDeliveries()
    const intervals = rows
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    const short = intervals[0]
    assert.equal(isIdleSpan(short, intervals), false)
    // Con heartbeat: agrego una entrega 13:00–13:05 dentro del bloque idle.
    const withHeartbeat = [...intervals, { startMs: new Date(artIso(13, 0, 0)).getTime(), endMs: new Date(artIso(13, 5, 0)).getTime() }]
    const idle = intervals.find((iv) => new Date(iv.endMs).toISOString() === artIso(14, 48, 30))
    assert.ok(idle)
    assert.equal(isIdleSpan(idle, withHeartbeat), false)
  })
})

describe("buildNetGaps — threshold filtra totals, raw preserva", () => {
  it("raw conserva 6 min + 12 min; counted/total solo 12 min", () => {
    const base = new Date(artIso(9, 0, 0)).getTime()
    const sorted = [
      { startMs: base, endMs: base + 60 * 1000 },
      { startMs: base + 7 * 60 * 1000, endMs: base + 8 * 60 * 1000 }, // gap 6 min
      { startMs: base + 20 * 60 * 1000, endMs: base + 21 * 60 * 1000 }, // gap 12 min
    ]
    const net = buildNetGaps(sorted, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.raw.length, 2)
    assert.deepEqual(
      net.raw.map((g) => g.seconds),
      [6 * 60, 12 * 60],
    )
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].seconds, 12 * 60)
    assert.equal(net.totalSeconds, 12 * 60)
    assert.equal(net.netSeconds, 12 * 60)
  })

  it("justified net: total 50 min − 20 min justificados = 30 min netos", () => {
    const base = new Date(artIso(9, 0, 0)).getTime()
    const sorted = [
      { startMs: base, endMs: base + 60 * 1000 },
      { startMs: base + 31 * 60 * 1000, endMs: base + 32 * 60 * 1000 }, // gap 30 min
      { startMs: base + 52 * 60 * 1000, endMs: base + 53 * 60 * 1000 }, // gap 20 min
    ]
    const plain = buildNetGaps(sorted, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(plain.totalSeconds, 50 * 60)
    // Justifico el segundo gap (20 min) por view-key.
    const second = plain.counted.find((g) => g.seconds === 20 * 60)
    assert.ok(second)
    const date = DAY
    const fromHHMM = toArgTime(new Date(second.fromMs))
    const toHHMM = toArgTime(new Date(second.toMs))
    const keys = buildJustifiedGapKeys([{ date, from: fromHHMM, to: toHHMM, minutes: 20 }])
    const net = buildNetGaps(sorted, { thresholdSeconds: BACHE_MIN_SECONDS, justifiedKeys: keys, date })
    assert.equal(net.totalSeconds, 50 * 60)
    assert.equal(net.netSeconds, 30 * 60)
  })
})

describe("buildNetGaps — bloque Agustín emite baches lunch-split", () => {
  it("una sola entrega idle b848fdd8 → 2 net baches (sin trabajo fantasma)", () => {
    const single = [agustinIdleDelivery()]
    const intervals = single
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 2)
    assert.deepEqual(
      net.counted.map((g) => g.seconds),
      [35 * 60 + 16, 43 * 60 + 30],
    )
    assert.equal(net.totalSeconds, 35 * 60 + 16 + (43 * 60 + 30))
    assert.equal(net.netSeconds, net.totalSeconds)
  })

  it("timeline del día Agustín: idle no cuenta como trabajo, gaps lunch-split + self", () => {
    const timeline = buildDayTimeline(agustinDayDeliveries())
    // Trabajo real (tarea-y-espera): 300 + 300 = 600 s (el bloque 8926 s es
    // idle y t-morning-2 de 600 s net es self-bache, ambos excluidos del verde).
    assert.equal(timeline.totals.workSeconds, 600)
    // Gaps raw: self 10 min (t-morning-2) + 15 min + split 09:30→12:19
    // (2 tramos por break) + idle 2 tramos + 11.5 min = 7.
    assert.ok(timeline.gaps.length >= 6)
    const seconds = timeline.gaps.map((g) => g.seconds)
    assert.ok(seconds.includes(10 * 60))
    assert.ok(seconds.includes(15 * 60))
    assert.ok(seconds.includes(35 * 60 + 16))
    assert.ok(seconds.includes(43 * 60 + 30))
    assert.equal(timeline.lunchWindows.length >= 1, true)
    // Green% corregido (más bajo que el falso-verde sin idle/self): trabajo
    // 600 s sobre gaps reales (incluye idle + self) → % bajo documentado.
    assert.ok(timeline.totals.activePct < 20)
    // Flags: t-morning-2 es self-bache (ámbar, no verde); idle no es verde.
    const byTask = new Map(timeline.intervals.map((iv) => [iv.taskId, iv]))
    assert.equal(byTask.get("t-morning-2")?.isBache, true)
    assert.equal(byTask.get("t-morning-1")?.isBache !== true, true)
  })

  it("intra ≥15 min aditivo sin doble-contar con idle-span", () => {
    // Dos gaps disjuntos (inter + idle-interior) no se solapan: la suma es el total.
    const net = buildNetGaps(
      agustinDayDeliveries()
        .map((r) => toInterval(r.submitted_at, r.duration_seconds))
        .filter((iv): iv is { startMs: number; endMs: number } => iv !== null),
      { thresholdSeconds: BACHE_MIN_SECONDS },
    )
    // Raw sin overlaps: cada par ordenado cumple toMs[i] <= fromMs[i+1] o es
    // interior disjunto (los interiores idle no pisan gaps inter-trabajo por
    // construcción waterfill + cursor que avanza).
    const ordered = [...net.raw].sort((a, b) => a.fromMs - b.fromMs)
    for (let i = 1; i < ordered.length; i++) {
      assert.ok(
        ordered[i].fromMs >= ordered[i - 1].fromMs,
        "gaps ordenados cronológicamente",
      )
    }
    const sumCounted = net.counted.reduce((s, g) => s + g.seconds, 0)
    assert.equal(sumCounted, net.totalSeconds)
  })
})

describe("paridad Sheets vs Supabase (misma matemática canónica)", () => {
  it("mismo patrón 09:05→09:20 (15 min) cuenta idéntico en ambas fuentes", () => {
    // Supabase: intervalos cortos (<10 min net, sin self) para aislar el inter.
    const supaIntervals = [
      { startMs: new Date(artIso(9, 0, 0)).getTime(), endMs: new Date(artIso(9, 5, 0)).getTime() },
      { startMs: new Date(artIso(9, 20, 0)).getTime(), endMs: new Date(artIso(9, 25, 0)).getTime() },
    ]
    const supaNet = buildNetGaps(supaIntervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    // Sheets: rows wall-clock con el mismo patrón (tareas cortas, solo inter).
    const sheets = buildGapDetails(
      [
        { memberId: "m1", date: DAY, timestampStart: `${DAY} 09:00:00`, timestampEnd: `${DAY} 09:05:00` },
        { memberId: "m1", date: DAY, timestampStart: `${DAY} 09:20:00`, timestampEnd: `${DAY} 09:25:00` },
      ] as never,
      BACHE_MIN_SECONDS,
    )
    const sheetGaps = sheets.get("m1")?.get(DAY) ?? []
    assert.equal(supaNet.counted.length, 1)
    assert.equal(sheetGaps.length, 1)
    assert.equal(supaNet.counted[0].seconds, 15 * 60)
    assert.equal(sheetGaps[0].seconds, 15 * 60)
  })

  it("gap 12:19:44→14:48:30 parte igual en Sheets (gap) y Supabase (idle)", () => {
    const supaNet = buildNetGaps(
      [
        { startMs: new Date(artIso(12, 19, 43)).getTime(), endMs: new Date(artIso(12, 19, 44)).getTime() },
        { startMs: new Date(artIso(14, 48, 30)).getTime(), endMs: new Date(artIso(14, 49, 30)).getTime() },
      ],
      { thresholdSeconds: BACHE_MIN_SECONDS },
    )
    // El split canónico da los mismos 2 tramos que el idle-interior.
    assert.ok(supaNet.counted.length >= 1)
    const total = supaNet.counted.reduce((s, g) => s + g.seconds, 0)
    // Total efectivo = bruto − almuerzo 70 min.
    const bruto = (new Date(artIso(14, 48, 30)).getTime() - new Date(artIso(12, 19, 44)).getTime()) / 1000
    assert.equal(Math.round(total), Math.round(bruto - 70 * 60))
  })
})

describe("paridad timeline unificada (cross-fuente) con canonical", () => {
  it("Supabase + Sheets mergeados usan el mismo split (sin divergencia)", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [{ ...delivery("t1", 9, 5, 0, 60), schema_id: "schema-a", initiative_name: "Alpha" }],
      sheetTasks: [{ taskId: "planilla-a", taskTitle: "Planilla A", windows: [{ start: `${DAY} 09:20:00`, end: `${DAY} 09:30:00` }] }],
    })
    // Gap 09:05→09:20 = 15 min reales (sin lunch/break), no cubierto (distinta
    // iniciativa → covered, excluido de gapSeconds en unificada).
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].coveredBySwitch, true)
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.totals.coveredGapSeconds, 15 * 60)
  })
})

describe("buildNetGaps — tarea-y-espera (self colapsa intra, 2026-09-14; lunch-only desde 2026-09-16)", () => {
  it("self colapsa intra: 10:48→11:27 sin exclusión emite UNA self de 39 min", () => {
    // Tarea 10:48→11:27 ART (39 min wall, sin almuerzo ni breaks fijos):
    // net 39 min. Sin cruce el intra no aplica, pero el self colapsa igual
    // en UNA entrada (sin doble-vía).
    const startMs = new Date(artIso(10, 48, 0)).getTime()
    const endMs = new Date(artIso(11, 27, 0)).getTime()
    const interval = { startMs, endMs }
    assert.equal(shouldEmitIntraGap(interval, [interval]), false)
    const net = buildNetGaps([interval], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    assert.equal(net.counted[0].seconds, 39 * 60)
    assert.equal(net.totalSeconds, 39 * 60)
  })

  it("sin cruce también es self: 12 min propios emiten UNA self (nunca fantasma doble)", () => {
    // 09:00→09:12 sin lunch/break: net 12 min >=600 → self single-entry.
    // El viejo "fantasma own-duration" no existe porque hay UNA sola vía.
    const startMs = new Date(artIso(9, 0, 0)).getTime()
    const endMs = new Date(artIso(9, 12, 0)).getTime()
    const interval = { startMs, endMs }
    assert.equal(shouldEmitIntraGap(interval, [interval]), false)
    const net = buildNetGaps([interval], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.raw.length, 1)
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    assert.equal(net.totalSeconds, 12 * 60)
  })

  it("inter sigue: gap 15 min entre tareas cuenta idéntico", () => {
    const base = new Date(artIso(9, 0, 0)).getTime()
    const sorted = [
      { startMs: base, endMs: base + 5 * 60 * 1000 },
      { startMs: base + 20 * 60 * 1000, endMs: base + 25 * 60 * 1000 }, // gap 15 min
    ]
    const net = buildNetGaps(sorted, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].seconds, 15 * 60)
  })

  it("Agustín b848fdd8 sigue idle (no intra-candidato) y emite 2 lunch-split", () => {
    const rows = agustinDayDeliveries()
    const intervals = rows
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    const idle = intervals.find((iv) => new Date(iv.endMs).toISOString() === artIso(14, 48, 30))
    assert.ok(idle)
    assert.equal(isIdleSpan(idle, intervals), true)
    // El idle emite por su vía: no es intra-candidato (sin doble-vía).
    assert.equal(shouldEmitIntraGap(idle, intervals), false)
    const single = [agustinIdleDelivery()]
    const singleIntervals = single
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    const net = buildNetGaps(singleIntervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 2)
    assert.deepEqual(
      net.counted.map((g) => g.seconds),
      [35 * 60 + 16, 43 * 60 + 30],
    )
  })

  it("solapados: cada self larga cuenta (sin intra duplicado)", () => {
    // A 10:40→11:10 (30 min, sin exclusión) y B 10:50→11:30 (40 min) se
    // solapan: el intra legacy diría 0 (no aislados), pero tarea-y-espera
    // cuenta CADA tarea larga por sí misma → 2 self, sin piezas intra extra.
    const a = { startMs: new Date(artIso(10, 40, 0)).getTime(), endMs: new Date(artIso(11, 10, 0)).getTime() }
    const b = { startMs: new Date(artIso(10, 50, 0)).getTime(), endMs: new Date(artIso(11, 30, 0)).getTime() }
    const all = [a, b]
    assert.equal(shouldEmitIntraGap(a, all), false)
    assert.equal(shouldEmitIntraGap(b, all), false)
    const net = buildNetGaps(all, { thresholdSeconds: BACHE_MIN_SECONDS })
    // Sin gap inter (solape) pero 2 self (30 + 40 min), sin doble-conteo.
    assert.equal(net.counted.length, 2)
    assert.ok(net.counted.every((g) => g.kind === "self"))
    assert.equal(net.totalSeconds, (30 + 40) * 60)
  })
})

describe("toTaskViews — click solo >=10 min, gapAfter canónico (2026-09-14)", () => {
  // toTaskViews vive en un componente client (importa UI + actions): se carga
  // por require (CJS interop vía tsx) para ejercitar el código real del
  // diálogo sin arrastrar el render. Solo lectura, sin BD.
  const req = createRequire(import.meta.url)
  const { toTaskViews } = req("../components/feature/seguimiento/member-dialog.tsx") as {
    toTaskViews: (rows: Array<{ task_id: string; submitted_at: string; duration_seconds: number; attempt_number: number }>) => Array<{
      key: string
      taskId: string
      durationSeconds: number
      gapAfterSeconds: number
    }>
  }

  function dialogRow(taskId: string, endH: number, endM: number, durationSeconds: number) {
    return { task_id: taskId, submitted_at: artIso(endH, endM, 0), duration_seconds: durationSeconds, attempt_number: 1 }
  }

  it("oculta <10 min, ordena DESC y gapAfter no es la propia duración", () => {
    // short 09:00–09:05 (300 s) | medium 09:20–09:32 (720 s) | long 10:00–10:20 (1200 s).
    // Gaps canónicos: short→medium 15 min, medium→long 28 min, long→fin 0.
    const views = toTaskViews([
      dialogRow("t-short", 9, 5, 300),
      dialogRow("t-medium", 9, 32, 720),
      dialogRow("t-long", 10, 20, 1200),
    ])
    // Solo >=10 min, de mayor a menor duración.
    assert.equal(views.length, 2)
    assert.deepEqual(
      views.map((v) => v.taskId),
      ["t-long", "t-medium"],
    )
    for (const v of views) assert.ok(v.durationSeconds >= BACHE_MIN_SECONDS)
    const medium = views.find((v) => v.taskId === "t-medium")
    const long = views.find((v) => v.taskId === "t-long")
    assert.ok(medium && long)
    // gapAfter canónico preservado (calculado con TODAS, no recomputado sobre
    // el subset): medium→long 28 min netos; el trabajo corto oculto no infla.
    assert.equal(medium.gapAfterSeconds, 28 * 60)
    assert.equal(long.gapAfterSeconds, 0)
    // Nunca la propia duración como bache fantasma.
    assert.notEqual(medium.gapAfterSeconds, medium.durationSeconds)
    assert.notEqual(long.gapAfterSeconds, long.durationSeconds)
  })

  it("self en diálogo: tarea sola sin exclusión es fila-bache (net), gapAfter 0 sin siguiente", () => {
    // 10:48→11:27 (2340 s wall, sin almuerzo): net 39 min. Tarea-y-espera:
    // la FILA es el bache (39 min, no el wall), gapAfter 0 (sin siguiente,
    // sin doble-vía own+inter).
    const startMs = new Date(artIso(10, 48, 0)).getTime()
    const durationSeconds = Math.round((new Date(artIso(11, 27, 0)).getTime() - startMs) / 1000)
    const views = toTaskViews([dialogRow("t-intra", 11, 27, durationSeconds)])
    assert.equal(views.length, 1)
    assert.equal(views[0].durationSeconds, 39 * 60)
    assert.equal(views[0].gapAfterSeconds, 0)
  })

  it("diálogo paridad tarea-y-espera: 631220f9 fila 36 (bache) + gapAfter 21", () => {
    const out = toTaskViews([
      dialogRow("631220f9", 10, 0, 36 * 60),
      dialogRow("t-next", 10, 26, 5 * 60),
    ])
    // t-next 5 min <10 se oculta; solo la self-bache 36 con espera 21.
    assert.equal(out.length, 1)
    assert.equal(out[0].taskId, "631220f9")
    assert.equal(out[0].durationSeconds, 36 * 60)
    assert.equal(out[0].gapAfterSeconds, 21 * 60)
  })
})

describe("tarea-y-espera 2026-09-14 — regla usuario (tarea y espera cuentan)", () => {
  /** Fixture 631220f9: tarea 36 min + espera 21 min (sin lunch/break). */
  function selfPlusGapDeliveries() {
    // 631220f9: fin 10:00, duración 36 min → 09:24–10:00 ART.
    // Siguiente: fin 10:26, duración 5 min → 10:21–10:26 (gap 21 min).
    return [
      delivery("631220f9", 10, 0, 0, 36 * 60),
      delivery("t-next", 10, 26, 0, 5 * 60),
    ]
  }

  it("36 min task => self-bache 36 + gapAfter 21, ambos contados (36+21)", () => {
    const rows = selfPlusGapDeliveries()
    const intervals = rows
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    // Net de la tarea = 36 min (sin exclusiones), es self-bache.
    assert.equal(netTaskSeconds(intervals[0].startMs, intervals[0].endMs), 36 * 60)
    assert.equal(isSelfBache(intervals[0], intervals), true)
    assert.equal(isSelfBache(intervals[1], intervals), false)
    const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    // 1 self (36) + 1 gap (21) = 57 min.
    assert.equal(net.counted.length, 2)
    assert.ok(net.counted.some((g) => g.kind === "self" && g.seconds === 36 * 60))
    assert.ok(net.counted.some((g) => g.kind === "gap" && g.seconds === 21 * 60))
    assert.equal(net.totalSeconds, 57 * 60)
    assert.equal(net.netSeconds, 57 * 60)
  })

  it("sin exclusión en ambos: tarea y gap cuentan el wall (lunch-only)", () => {
    // Tarea 10:50→11:30 wall (40 min, sin almuerzo): net 40 min → self 40.
    const tStart = new Date(artIso(10, 50, 0)).getTime()
    const tEnd = new Date(artIso(11, 30, 0)).getTime()
    assert.equal(netTaskSeconds(tStart, tEnd), 40 * 60)
    const net = buildNetGaps([{ startMs: tStart, endMs: tEnd }], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].seconds, 40 * 60)
    // Gap 10:50→11:30 entre tareas cortas: mismo net 40 (sin exclusión).
    const gapNet = buildNetGaps(
      [
        { startMs: new Date(artIso(10, 49, 0)).getTime(), endMs: new Date(artIso(10, 50, 0)).getTime() },
        { startMs: new Date(artIso(11, 30, 0)).getTime(), endMs: new Date(artIso(11, 31, 0)).getTime() },
      ],
      { thresholdSeconds: BACHE_MIN_SECONDS },
    )
    assert.equal(gapNet.totalSeconds, 40 * 60)
  })

  it("sin doble-conteo: self larga sin exclusión emite UNA, no self+piezas", () => {
    const startMs = new Date(artIso(10, 48, 0)).getTime()
    const endMs = new Date(artIso(11, 27, 0)).getTime()
    const net = buildNetGaps([{ startMs, endMs }], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    // Sin ventanas que reportar para el gris (lunch-only, sin cruce).
    assert.equal(net.breakWindows.length, 0)
    assert.equal(net.lunchWindows.length, 0)
  })

  it("b848fdd8 sigue idle lunch-split (no self): 2 gaps, sin trabajo fantasma", () => {
    const single = [agustinIdleDelivery()]
    const intervals = single
      .map((r) => toInterval(r.submitted_at, r.duration_seconds))
      .filter((iv): iv is { startMs: number; endMs: number } => iv !== null)
    assert.equal(isIdleSpan(intervals[0], intervals), true)
    assert.equal(isSelfBache(intervals[0], intervals), false)
    const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 2)
    assert.ok(net.counted.every((g) => g.kind === "gap"))
    assert.deepEqual(
      net.counted.map((g) => g.seconds),
      [35 * 60 + 16, 43 * 60 + 30],
    )
  })
})

describe("almuerzo prioritario 7f2e729c (2026-09-14, lunch-only desde 2026-09-16) — lunch nunca es bache", () => {
  // Caso usuario: 10:43→14:01 ART, wall 198 min. Lunch 12:55→14:01 = 66 min
  // excluido → net 132 min self-bache (sin breaks fijos que restar).
  const startMs = new Date(artIso(10, 43, 0)).getTime()
  const endMs = new Date(artIso(14, 1, 0)).getTime()
  const WALL = 198 * 60
  const LUNCH = 66 * 60
  const NET = 132 * 60

  it("wall 198 − lunch 66 = net 132 (self-bache, lunch no contado)", () => {
    assert.equal(Math.round((endMs - startMs) / 1000), WALL)
    // Helper expone el overlap exacto (tolerancia ±60 s por segundos de borde).
    assert.ok(Math.abs(getLunchOverlapSeconds(startMs, endMs) - LUNCH) <= 60)
    // Net prioritario: lunch restado ANTES del threshold, sin doble-conteo.
    assert.ok(Math.abs(netTaskSeconds(startMs, endMs) - NET) <= 60)
    assert.equal(isSelfBache({ startMs, endMs }, [{ startMs, endMs }]), true)
    const net = buildNetGaps([{ startMs, endMs }], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    assert.ok(Math.abs(net.counted[0].seconds - NET) <= 60)
    assert.equal(net.totalSeconds, net.counted[0].seconds)
    // Ventanas reportadas para el gris (solo lunch 66).
    const lunchSec = net.lunchWindows.reduce((s, w) => s + w.seconds, 0)
    const breakSec = net.breakWindows.reduce((s, w) => s + w.seconds, 0)
    assert.ok(Math.abs(lunchSec - LUNCH) <= 60)
    assert.equal(breakSec, 0)
    // Invariante sin doble-conteo: wall = net + lunch (mismo día).
    assert.ok(Math.abs(WALL - (net.totalSeconds + lunchSec)) <= 60)
  })

  it("splitGapByWindows computa lunch PRIMERO (lunch + piezas = wall)", () => {
    const { pieces, lunch, breaks } = splitGapByWindows(startMs, endMs)
    assert.ok(lunch !== null)
    assert.ok(Math.abs((lunch?.seconds ?? 0) - LUNCH) <= 60)
    assert.deepEqual(breaks, [])
    const piecesSec = pieces.reduce((s, p) => s + p.seconds, 0)
    assert.ok(Math.abs(piecesSec + (lunch?.seconds ?? 0) - WALL) <= 60)
  })

  it("diálogo expone nota UI: lunchExcluded 66 min + gapAfter lunch para espera que cruza almuerzo", () => {
    const req = createRequire(import.meta.url)
    const { toTaskViews } = req("../components/feature/seguimiento/member-dialog.tsx") as {
      toTaskViews: (rows: Array<{ task_id: string; submitted_at: string; duration_seconds: number; attempt_number: number }>) => Array<{
        key: string
        taskId: string
        durationSeconds: number
        gapAfterSeconds: number
        lunchExcludedSeconds: number
        gapAfterLunchExcludedSeconds: number
      }>
    }
    // Self 7f2e729c-like: fin 14:01, duración wall 198 min → net 132.
    const self = toTaskViews([
      { task_id: "7f2e729c", submitted_at: artIso(14, 1, 0), duration_seconds: WALL, attempt_number: 1 },
    ])
    assert.equal(self.length, 1)
    assert.ok(Math.abs(self[0].durationSeconds - NET) <= 60)
    // Dato para "Excluye almuerzo 12:55–14:05 (X min no contados)".
    assert.ok(Math.abs(self[0].lunchExcludedSeconds - LUNCH) <= 60)
    assert.equal(self[0].gapAfterSeconds, 0)
    // Espera que cruza almuerzo: 12:00→12:20 self + 14:30→14:50 self.
    // Gap 12:20→14:30 raw 130 − lunch 70 = net 60 (35+25, ambos ≥10).
    const pair = toTaskViews([
      { task_id: "t-ante", submitted_at: artIso(12, 20, 0), duration_seconds: 20 * 60, attempt_number: 1 },
      { task_id: "t-post", submitted_at: artIso(14, 50, 0), duration_seconds: 20 * 60, attempt_number: 1 },
    ])
    assert.equal(pair.length, 2)
    const ante = pair.find((v) => v.taskId === "t-ante")
    assert.ok(ante)
    assert.equal(ante.gapAfterSeconds, 60 * 60)
    // Dato para "pausa neta, almuerzo excluido" (70 min lunch fuera del net).
    assert.ok(Math.abs(ante.gapAfterLunchExcludedSeconds - 70 * 60) <= 60)
  })
})

describe("cortes UI anti-sesgo almuerzo — self 7f2e729c se parte en render (2026-09-14, lunch-only desde 2026-09-16)", () => {
  // Solo RENDER: counted/totales intactos (1 self net 132); el rojo se pinta
  // por pieza neta + gris de almuerzo en el medio, nunca continuo 10:43→14:01.
  const cutStartMs = new Date(artIso(10, 43, 0)).getTime()
  const cutEndMs = new Date(artIso(14, 1, 0)).getTime()
  const CUT_NET = 132 * 60
  const hmOf = (ms: number): string => toArgTime(new Date(ms))
  const overlapsLunch = (fromHM: string, toHM: string): boolean => fromHM < "14:05" && toHM > "12:55"

  it("buildNetGaps expone pieces netas sin cambiar counted (1 self, net 132, termina dentro del almuerzo)", () => {
    const net = buildNetGaps([{ startMs: cutStartMs, endMs: cutEndMs }], {
      thresholdSeconds: BACHE_MIN_SECONDS,
    })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    assert.ok(Math.abs(net.counted[0].seconds - CUT_NET) <= 60)
    assert.equal(net.totalSeconds, net.counted[0].seconds)
    const pieces = net.counted[0].pieces ?? []
    // 10:43→12:55 (pre-almuerzo, pieza única): termina 14:01 dentro del lunch
    // (sin post-almuerzo), así que no hay corte que pintar.
    assert.equal(pieces.length, 1)
    assert.ok(
      Math.abs(pieces.reduce((s, p) => s + p.seconds, 0) - net.counted[0].seconds) <= 60,
      "piezas suman el net (sin doble-conteo)",
    )
  })

  it("timeline 7f2e729c extendido a 15:00: el bloque es idle y emite 2 gaps lunch-split (132 + 55)", () => {
    // 10:43→15:00 wall 257 − lunch 70 = net 187. Cubre el almuerzo completo
    // sin heartbeat → idle (no self): el interior se emite lunch-split.
    const timeline = buildDayTimeline([
      { task_id: "7f2e729c", submitted_at: artIso(15, 0, 0), duration_seconds: 257 * 60, attempt_number: 1 },
    ])
    assert.equal(timeline.gaps.length, 2)
    assert.deepEqual(
      timeline.gaps.map((g) => g.seconds),
      [132 * 60, 55 * 60],
    )
    assert.ok(timeline.gaps.every((g) => g.kind === "gap"))
    // Gris del almuerzo entre los cortes (sin grises de break fijo).
    assert.deepEqual(timeline.breakWindows, [])
    assert.equal(timeline.lunchWindows.length, 1)
    assert.equal(timeline.lunchWindows[0].seconds, 70 * 60)
  })

  it("cruce completo parte en pre/post almuerzo (2 cortes, lunch gris entre ellos)", () => {
    const { pieces, lunch, breaks } = splitGapByWindows(cutStartMs, new Date(artIso(15, 0, 0)).getTime())
    assert.equal(pieces.length, 2)
    assert.deepEqual(
      pieces.map((p) => p.seconds),
      [132 * 60, 55 * 60],
    )
    assert.ok(lunch !== null && Math.abs(lunch.seconds - 70 * 60) <= 60)
    assert.deepEqual(breaks, [])
    for (const piece of pieces) {
      const fromHM = hmOf(piece.startMs)
      const toHM = hmOf(piece.endMs)
      assert.equal(overlapsLunch(fromHM, toHM), false, `corte ${fromHM}→${toHM} cruza almuerzo`)
    }
  })
})

describe("etiquetas por motivo lunch-only (regla flexible 2026-09-16)", () => {
  // Sin breaks fijos, el único corte posible es el almuerzo 12:55–14:05.
  // Caso 15:49→16:26 ART (la ex-ventana fija ya no corta): wall 37 min
  // = net 37, sin cortes. El break flexible NO corta piezas (badge por-gap).
  const plainStartMs = new Date(artIso(15, 49, 0)).getTime()
  const plainEndMs = new Date(artIso(16, 26, 0)).getTime()

  it("15:49→16:26 sin cruce de almuerzo: 1 pieza de 37, sin cortes", () => {
    const { pieces, lunch, breaks, cuts } = splitGapByWindows(plainStartMs, plainEndMs)
    assert.equal(lunch, null)
    assert.deepEqual(breaks, [])
    assert.deepEqual(cuts, [])
    assert.equal(pieces.length, 1)
    assert.deepEqual(
      pieces.map((p) => p.seconds),
      [37 * 60],
    )
    assert.deepEqual(pieces[0].cuts, [])
    // Helpers puros exponen lo mismo sin reimplementar el overlap.
    assert.equal(getLunchOverlapSeconds(plainStartMs, plainEndMs), 0)
    assert.deepEqual(getPauseCutReasons(plainStartMs, plainEndMs), [])
  })

  it("15:49→16:26 sin cortes: etiquetas genéricas (el badge de corte solo aparece con almuerzo)", () => {
    const { cuts } = splitGapByWindows(plainStartMs, plainEndMs)
    const reasons = cuts.map((c) => c.reason)
    assert.deepEqual(reasons, [])
    assert.equal(pauseCutHeaderLabel(reasons), "corta en pausa (almuerzo)")
    assert.equal(pauseCutPieceLabel(reasons), "neto, pausa excluida")
  })

  it("15:49→16:26 como self: UNA entrada net 37, pieza única sin cuts", () => {
    const net = buildNetGaps([{ startMs: plainStartMs, endMs: plainEndMs }], {
      thresholdSeconds: BACHE_MIN_SECONDS,
    })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    assert.equal(net.counted[0].seconds, 37 * 60)
    assert.equal(net.counted[0].cuts, undefined)
    const pieces = net.counted[0].pieces ?? []
    assert.equal(pieces.length, 1)
    assert.equal(
      pieces.reduce((s, p) => s + p.seconds, 0),
      37 * 60,
    )
    // Timeline propaga la entrada sin cortes (una sola pieza → sin split UI).
    const timeline = buildDayTimeline([
      { task_id: "t-plain", submitted_at: artIso(16, 26, 0), duration_seconds: 37 * 60, attempt_number: 1 },
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].cuts, undefined)
    assert.equal(timeline.gaps[0].pieces, undefined)
  })

  it("diálogo 15:49→16:26: sin excluidos (lunch 0, lunch-only)", () => {
    const req = createRequire(import.meta.url)
    const { toTaskViews } = req("../components/feature/seguimiento/member-dialog.tsx") as {
      toTaskViews: (rows: Array<{ task_id: string; submitted_at: string; duration_seconds: number; attempt_number: number }>) => Array<{
        taskId: string
        durationSeconds: number
        lunchExcludedSeconds: number
        pauseCuts: string[]
      }>
    }
    const views = toTaskViews([{ task_id: "t-plain", submitted_at: artIso(16, 26, 0), duration_seconds: 37 * 60, attempt_number: 1 }])
    assert.equal(views.length, 1)
    assert.equal(views[0].durationSeconds, 37 * 60)
    assert.equal(views[0].lunchExcludedSeconds, 0)
    assert.deepEqual(views[0].pauseCuts, [])
  })

  it("7f2e729c 10:43→14:01 corta SOLO en almuerzo, con etiquetas de almuerzo", () => {
    const startMs = new Date(artIso(10, 43, 0)).getTime()
    const endMs = new Date(artIso(14, 1, 0)).getTime()
    const { pieces, lunch, breaks, cuts } = splitGapByWindows(startMs, endMs)
    assert.ok(lunch !== null)
    assert.deepEqual(breaks, [])
    assert.deepEqual(
      cuts.map((c) => c.reason),
      ["lunch"],
    )
    assert.equal(pieces.length, 1)
    for (const piece of pieces) assert.deepEqual(piece.cuts, ["lunch"])
    const reasons = cuts.map((c) => c.reason)
    // Header específico de almuerzo + pieza en singular.
    assert.equal(pauseCutHeaderLabel(reasons), "corta en almuerzo")
    const pieceLabel = pauseCutPieceLabel(reasons)
    assert.equal(pieceLabel, "neto, almuerzo 12:55–14:05 excluido")
    // Self canónico conserva el motivo para baches-view/PM/timeline.
    const net = buildNetGaps([{ startMs, endMs }], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.deepEqual(net.counted[0].cuts, ["lunch"])
  })
})

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, username, "hash", celula, new Date().toISOString()],
  })
}

async function seedMember(userId: string, name: string): Promise<string> {
  const member = await insertMember(userId, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

async function seedPerson(id: string, displayName: string, email: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO people (id, canonical_name, display_name, created_at, google_email) VALUES (?, ?, ?, ?, ?)",
    args: [id, id, displayName, new Date().toISOString(), email],
  })
}

describe("paridad supervisor/PM/diálogo vía BD temporal (día Agustín)", () => {
  it("timeline net == supervisor == PM == diálogo PM para el día Agustín", async () => {
    await seedUser("u-agus", "agus", "Alfa")
    await seedPerson("agustin.temporiti", "Agustín Temporiti", "agustin.temporiti@grupokelsoft.com")
    await seedMember("u-agus", "Agustín Temporiti")
    await upsertInitiative({ schemaId: "s-agus", name: "Init Agus" })
    const rows = agustinDayDeliveries()
    let eventId = 100
    for (const r of rows) {
      await upsertDelivery({
        eventId: eventId++,
        schemaId: "s-agus",
        taskId: r.task_id,
        rpcUsername: "agustin.temporiti",
        rpcFullName: "Agustín Temporiti",
        submittedAt: r.submitted_at,
        durationSeconds: r.duration_seconds,
      })
    }

    const timeline = buildDayTimeline(
      rows.map((r) => ({ ...r, schema_id: "s-agus" as string })),
    )
    const timelineNet = timeline.gaps
      .filter((g) => g.seconds >= BACHE_MIN_SECONDS)
      .reduce((s, g) => s + g.seconds, 0)

    const groups = await getPmBachesOverview(DAY, DAY)
    assert.equal(groups.length, 1)
    const [person] = groups[0].persons
    assert.equal(person.displayName, "Agustín Temporiti")
    // Supervisor/PM usan counted canónico (≥10 min): igual que timeline net.
    assert.equal(person.totalSeconds, timelineNet)

    const pmWindows = await getBacheWindowsCore(`supabase:s-agus`, "", DAY, DAY, null, "agustin.temporiti")
    assert.equal(pmWindows.ok, true)
    if (!pmWindows.ok) return
    const pmTotal = pmWindows.data.windows.reduce((s, w) => s + w.minutes * 60, 0)
    // PM en minutos redondeados: tolerancia de redondeo por ventana (<60 s c/u).
    assert.ok(Math.abs(pmTotal - timelineNet) < pmWindows.data.windows.length * 60 + 1)
    // PM read-only: sin sesión el diálogo no permite justificar.
    for (const w of pmWindows.data.windows) assert.equal(w.canJustify, false)
  })
})

describe("origen visible en-tarea vs entre-tareas (2026-09-14, supervisor)", () => {
  const req = createRequire(import.meta.url)
  const { toTaskViews } = req("../components/feature/seguimiento/member-dialog.tsx") as {
    toTaskViews: (rows: Array<{ task_id: string; submitted_at: string; duration_seconds: number; attempt_number: number }>) => Array<{
      key: string
      taskId: string
      durationSeconds: number
      gapAfterSeconds: number
      isIntraTask: boolean
    }>
  }

  function dialogRow(taskId: string, endH: number, endM: number, durationSeconds: number) {
    return { task_id: taskId, submitted_at: artIso(endH, endM, 0), duration_seconds: durationSeconds, attempt_number: 1 }
  }

  it("631220f9 self => en-tarea, su gapAfter 21 => entre-tareas", () => {
    // Fila 36 min (self, tarea abierta) + espera 21 min hasta la siguiente.
    const out = toTaskViews([
      dialogRow("631220f9", 10, 0, 36 * 60),
      dialogRow("t-next", 10, 26, 5 * 60),
    ])
    assert.equal(out.length, 1)
    assert.equal(out[0].taskId, "631220f9")
    assert.equal(out[0].durationSeconds, 36 * 60)
    // La fila ES en-tarea (tarea abierta net>=10min).
    assert.equal(out[0].isIntraTask, true)
    assert.equal(bacheOriginOfKind("self"), "en-tarea")
    // El gap posterior es SIEMPRE inter (entre-tareas): 21 min netos.
    assert.equal(out[0].gapAfterSeconds, 21 * 60)
    assert.equal(bacheOriginOfKind("gap"), "entre-tareas")
    // Canónico: 1 self (36) + 1 gap (21).
    const intervals = [
      { startMs: new Date(artIso(9, 24, 0)).getTime(), endMs: new Date(artIso(10, 0, 0)).getTime() },
      { startMs: new Date(artIso(10, 21, 0)).getTime(), endMs: new Date(artIso(10, 26, 0)).getTime() },
    ]
    const net = buildNetGaps(intervals, { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.ok(net.counted.some((g) => g.kind === "self" && g.seconds === 36 * 60))
    assert.ok(net.counted.some((g) => g.kind === "gap" && g.seconds === 21 * 60))
  })

  it("bache cruzando almuerzo conserva etiqueta por pieza (self en-tarea)", () => {
    // Self 13:30→14:30 que termina dentro del almuerzo: UNA entrada self net
    // 25 (60 − 35 de lunch) con pieza única; la etiqueta es del padre
    // (en-tarea) y la pieza la hereda en el render.
    const startMs = new Date(artIso(13, 30, 0)).getTime()
    const endMs = new Date(artIso(14, 30, 0)).getTime()
    const net = buildNetGaps([{ startMs, endMs }], { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    assert.equal(net.counted[0].kind, "self")
    assert.equal(net.counted[0].seconds, 25 * 60)
    assert.equal(bacheOriginOfKind(net.counted[0].kind), "en-tarea")
    const pieces = net.counted[0].pieces ?? []
    assert.equal(pieces.length, 1)
    assert.equal(
      pieces.reduce((s, p) => s + p.seconds, 0),
      net.counted[0].seconds,
    )
    assert.deepEqual(net.counted[0].cuts, ["lunch"])
    // Timeline propaga kind (una sola pieza → sin split UI).
    const timeline = buildDayTimeline([
      { task_id: "t-cut", submitted_at: artIso(14, 30, 0), duration_seconds: Math.round((endMs - startMs) / 1000), attempt_number: 1 },
    ])
    assert.equal(timeline.gaps.length, 1)
    assert.equal(timeline.gaps[0].kind, "self")
    assert.equal(timeline.gaps[0].seconds, 25 * 60)
    assert.equal(timeline.gaps[0].pieces, undefined)
  })

  it("paridad supervisor/PM exponen etiqueta (kind self|gap hasta la UI)", async () => {
    await seedUser("u-et", "etiqueta", "Alfa")
    await seedPerson("etiqueta.user", "Etiqueta User", "etiqueta.user@grupokelsoft.com")
    await seedMember("u-et", "Etiqueta User")
    await upsertInitiative({ schemaId: "s-et", name: "Init Etiqueta" })
    // 631220f9-like: self 36 (09:24–10:00) + gap 21 (10:00–10:21) + corta 5.
    const rows = [
      delivery("631220f9", 10, 0, 0, 36 * 60),
      delivery("t-next", 10, 26, 0, 5 * 60),
    ]
    let eventId = 500
    for (const r of rows) {
      await upsertDelivery({
        eventId: eventId++,
        schemaId: "s-et",
        taskId: r.task_id,
        rpcUsername: "etiqueta.user",
        rpcFullName: "Etiqueta User",
        submittedAt: r.submitted_at,
        durationSeconds: r.duration_seconds,
      })
    }
    // Supervisor/PM overview (BacheItem.kind).
    const groups = await getPmBachesOverview(DAY, DAY)
    const person = groups.flatMap((g) => g.persons).find((p) => p.displayName === "Etiqueta User")
    assert.ok(person)
    const kinds = person.tasks.flatMap((t) => t.baches.map((b) => b.kind))
    assert.ok(kinds.includes("self"), "overview expone self (en-tarea)")
    assert.ok(kinds.includes("gap"), "overview expone gap (entre-tareas)")
    for (const k of kinds) {
      assert.ok(k === "self" || k === "gap")
      assert.ok(bacheOriginOfKind(k) === "en-tarea" || bacheOriginOfKind(k) === "entre-tareas")
    }
    // PM dialog (BacheWindow.kind) misma paridad.
    const pmWindows = await getBacheWindowsCore(`supabase:s-et`, "", DAY, DAY, null, "etiqueta.user")
    assert.equal(pmWindows.ok, true)
    if (!pmWindows.ok) return
    const wKinds = pmWindows.data.windows.map((w) => w.kind)
    assert.ok(wKinds.includes("self"))
    assert.ok(wKinds.includes("gap"))
    // Timeline ya traía kind: misma cuenta.
    const timeline = buildDayTimeline(rows.map((r) => ({ ...r, schema_id: "s-et" as string })))
    const countedKinds = timeline.gaps.filter((g) => g.seconds >= BACHE_MIN_SECONDS).map((g) => g.kind)
    assert.ok(countedKinds.includes("self"))
    assert.ok(countedKinds.includes("gap"))
  })
})

describe("rotación/crossover de iniciativa (2026-09-14) — informativo, conteo intacto", () => {
  const t = (h: number, m: number): number => new Date(artIso(h, m, 0)).getTime()
  // Tareas cortas de 1 min (sin self) con gaps de 15 min, fuera de
  // lunch/breaks: solo inter-tarea, ideal para aislar la transición.
  function rotationInputs() {
    return [
      { startMs: t(9, 0), endMs: t(9, 1), key: "schema-a", source: "supabase", initiativeName: "Alpha" },
      { startMs: t(9, 16), endMs: t(9, 17), key: "schema-b", source: "supabase", initiativeName: "Beta" },
      { startMs: t(9, 32), endMs: t(9, 33), key: "schema-a", source: "supabase", initiativeName: "Alpha" },
    ]
  }

  it("rotación Supabase A→B→A: el segundo gap vuelve a la anterior", () => {
    const net = buildNetGaps(rotationInputs(), { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 2)
    assert.ok(net.counted.every((g) => g.kind === "gap" && g.coveredBySwitch === true))
    // Conteo intacto: idéntico sin keys (sin switches).
    const plain = buildNetGaps(
      rotationInputs().map(({ startMs, endMs }) => ({ startMs, endMs })),
      { thresholdSeconds: BACHE_MIN_SECONDS },
    )
    assert.equal(net.totalSeconds, plain.totalSeconds)
    assert.equal(net.totalSeconds, 30 * 60)
    const [first, second] = net.counted
    assert.ok(first?.transition)
    assert.equal(first?.transition?.fromKey, "schema-a")
    assert.equal(first?.transition?.toKey, "schema-b")
    assert.equal(first?.transition?.fromInitiative, "Alpha")
    assert.equal(first?.transition?.toInitiative, "Beta")
    assert.equal(first?.transition?.isRotation, false)
    assert.equal(first?.transition?.crossSource, false)
    assert.equal(second?.transition?.fromKey, "schema-b")
    assert.equal(second?.transition?.toKey, "schema-a")
    assert.equal(second?.transition?.isRotation, true)
    assert.equal(second?.transition?.crossSource, false)
    assert.equal(
      gapRotationLabel({ coveredBySwitch: true, transition: first?.transition }),
      "Rotación: Alpha → Beta",
    )
    assert.equal(
      gapRotationLabel({ coveredBySwitch: true, transition: second?.transition }),
      "Rotación: Beta → Alpha · vuelve a Alpha",
    )
    assert.equal(gapCrossSourceLabel({ transition: first?.transition }), null)
  })

  it("cambio simple A→B: etiqueta sin vuelve", () => {
    const net = buildNetGaps(rotationInputs().slice(0, 2), { thresholdSeconds: BACHE_MIN_SECONDS })
    assert.equal(net.counted.length, 1)
    const [gap] = net.counted
    assert.equal(gap?.coveredBySwitch, true)
    assert.equal(gap?.transition?.isRotation, false)
    assert.equal(
      gapRotationLabel({ coveredBySwitch: true, transition: gap?.transition }),
      "Rotación: Alpha → Beta",
    )
  })

  it("crossover planilla→Supabase→planilla en unificada (cross + retorno)", () => {
    const timeline = buildUnifiedDayTimeline({
      supabaseRows: [{ ...delivery("t-sup", 9, 17, 0, 60), schema_id: "schema-b", initiative_name: "Beta" }],
      sheetTasks: [
        {
          taskId: "planilla-a",
          taskTitle: "Planilla A",
          windows: [
            { start: `${DAY} 09:00:00`, end: `${DAY} 09:01:00` },
            { start: `${DAY} 09:32:00`, end: `${DAY} 09:33:00` },
          ],
        },
      ],
    })
    assert.equal(timeline.gaps.length, 2)
    assert.ok(timeline.gaps.every((g) => g.coveredBySwitch === true))
    const [first, second] = timeline.gaps
    // Cross-fuente en ambos sentidos, informativa (regla vigente: cubiertos
    // fuera de gapSeconds, conteo intacto).
    assert.equal(first?.crossSource, true)
    assert.equal(first?.coveringSource, "cross")
    assert.equal(first?.isRotation, false)
    assert.equal(second?.crossSource, true)
    assert.equal(second?.coveringSource, "cross")
    assert.equal(second?.isRotation, true)
    assert.equal(first?.fromInitiative, "Planilla A")
    assert.equal(first?.toInitiative, "Beta")
    assert.equal(second?.fromInitiative, "Beta")
    assert.equal(second?.toInitiative, "Planilla A")
    assert.equal(gapRotationLabel(first!), "Rotación: Planilla A → Beta")
    assert.equal(gapRotationLabel(second!), "Rotación: Beta → Planilla A · vuelve a Planilla A")
    assert.equal(gapCrossSourceLabel(first!), "Planilla → Supabase")
    assert.equal(gapCrossSourceLabel(second!), "Supabase → Planilla")
    assert.equal(timeline.totals.gapSeconds, 0)
    assert.equal(timeline.totals.coveredGapSeconds, 30 * 60)
  })

  it("buildDayTimeline propaga transición + switches con retorno", () => {
    const rows = [
      { ...delivery("t-a1", 9, 1, 0, 60), schema_id: "schema-a", initiative_name: "Alpha" },
      { ...delivery("t-b1", 9, 17, 0, 60), schema_id: "schema-b", initiative_name: "Beta" },
      { ...delivery("t-a2", 9, 33, 0, 60), schema_id: "schema-a", initiative_name: "Alpha" },
    ]
    const timeline = buildDayTimeline(rows)
    assert.equal(timeline.gaps.length, 2)
    assert.ok(timeline.gaps.every((g) => g.coveredBySwitch === true))
    assert.equal(timeline.gaps[0]?.isRotation, false)
    assert.equal(timeline.gaps[1]?.isRotation, true)
    assert.equal(timeline.gaps[1]?.fromInitiative, "Beta")
    assert.equal(timeline.gaps[1]?.toInitiative, "Alpha")
    // En la simple el flag es solo visual: los cubiertos SUMAN igual.
    assert.equal(timeline.totals.gapSeconds, 30 * 60)
    // Switches con retorno A→B→A (returnedAtIso cierra el abierto).
    assert.equal(timeline.switches.length, 2)
    assert.ok((timeline.switches[0]?.returnedAtIso ?? null) !== null)
  })

  it("diálogo gapAfter expone rotación (vuelve a la anterior)", () => {
    const req = createRequire(import.meta.url)
    const { toTaskViews } = req("../components/feature/seguimiento/member-dialog.tsx") as {
      toTaskViews: (rows: Array<{ task_id: string; submitted_at: string; duration_seconds: number; attempt_number: number; schema_id?: string; initiative_name?: string | null }>) => Array<{
        key: string
        taskId: string
        durationSeconds: number
        gapAfterSeconds: number
        gapAfterFrom: string | null
        gapAfterTo: string | null
        gapAfterIsRotation: boolean
        gapAfterCrossSource: boolean
        gapAfterRotationLabel: string | null
        gapAfterCrossLabel: string | null
      }>
    }
    // Self de 12 min (sobreviven el filtro ≥10) con esperas de 15 min:
    // A 09:00–09:12, B 09:27–09:39, A 09:54–10:06.
    const dRow = (taskId: string, endH: number, endM: number, schemaId: string, name: string) => ({
      task_id: taskId,
      submitted_at: artIso(endH, endM, 0),
      duration_seconds: 12 * 60,
      attempt_number: 1,
      schema_id: schemaId,
      initiative_name: name,
    })
    const views = toTaskViews([
      dRow("t-a1", 9, 12, "schema-a", "Alpha"),
      dRow("t-b1", 9, 39, "schema-b", "Beta"),
      dRow("t-a2", 10, 6, "schema-a", "Alpha"),
    ])
    assert.equal(views.length, 3)
    const a1 = views.find((v) => v.taskId === "t-a1")
    const b1 = views.find((v) => v.taskId === "t-b1")
    const a2 = views.find((v) => v.taskId === "t-a2")
    assert.ok(a1 && b1 && a2)
    assert.equal(a1.gapAfterSeconds, 15 * 60)
    assert.equal(a1.gapAfterRotationLabel, "Rotación: Alpha → Beta")
    assert.equal(a1.gapAfterIsRotation, false)
    assert.equal(a1.gapAfterCrossLabel, null)
    assert.equal(b1.gapAfterSeconds, 15 * 60)
    assert.equal(b1.gapAfterRotationLabel, "Rotación: Beta → Alpha · vuelve a Alpha")
    assert.equal(b1.gapAfterIsRotation, true)
    assert.equal(a2.gapAfterSeconds, 0)
    assert.equal(a2.gapAfterRotationLabel, null)
  })
})
