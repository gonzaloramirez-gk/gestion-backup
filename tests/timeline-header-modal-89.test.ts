/**
 * Header 1:29 (89 min) vs modal 66 min netos (rama `rework-baches`).
 *
 * Caso reportado del mismo usuario/día:
 * - Header del timeline: 1:29 (89 min).
 * - Modal: justificados (1): 12:49 → 14:24, 25′; sin justificar (2):
 *   16:17 → 16:32 (15′), 14:51 → 15:02 (11′); exceso mañana 14′ · tarde 26′.
 * - Cuenta del usuario: 25+15+11+14+26 = 91; menos 25 justificados = 66.
 *
 * Diagnóstico término por término (fijado por estos tests):
 * - El justificado de 25′ SÍ se descuenta en el header (el self ancla por
 *   bounds de la tarea y la vista pasa `justifiedKeys`): sin keys el
 *   pendiente sería 8040 s (2 h 14); con keys es 6540 s (1 h 49).
 * - Aporte del cortito (modelo bache-overtime-in-tarea 2026-09-30): el G
 *   COMPLETO del hueco (la tolerancia NO se resta).
 * - Los 31 min = 1860 s de excesos fuera de período (09:15–13:00 /
 *   14:00–17:00): el header los suma (`offPeriodSeconds`) y el modal los
 *   lista en su sección dedicada.
 * - Identidad fijada: pendiente header == baches pendientes + exceso
 *   pendiente + fuera de período (1560 + 3120 + 1860 = 6540).
 *
 * Puro, sin DB: entregas sintéticas → `buildDayTimeline` (header) +
 * `buildSingleModalGaps` (filas del modal) + `groupTimelineGapsByExcessBucket`
 * (buckets + fuera del modal).
 */
import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import { countCountedPauses } from "@/lib/domain/baches"
import { justifiedGapViewKey } from "@/lib/domain/gap-justification-keys"
import { buildDayTimeline, msToArtDaySeconds } from "@/lib/domain/seguimiento"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { MemberTimeline, coalesceCoveredGaps, timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import { buildSingleModalGaps } from "@/components/feature/seguimiento/member-dialog"
import {
  excessBucketFormKey,
  excessOutsidePeriodKey,
  ExcessJustifyList,
  groupTimelineGapsByExcessBucket,
} from "@/components/feature/baches/excess-by-period"

const DAY = "2026-09-25"
const TOL = 120
/** ART (UTC−3 fijo, sin DST) → ISO UTC. */
const artMs = (h: number, m: number, s = 0): number => Date.UTC(2026, 8, 25, h + 3, m, s)
const artIso = (h: number, m: number, s = 0): string => new Date(artMs(h, m, s)).toISOString()
const artSec = (h: number, m: number, s = 0): number => h * 3600 + m * 60 + s

type Delivery = InitiativeDeliveryRow

let taskSeq = 0
/** Tarea que termina en (endH:endM:endS) ART con duración `durSec`. */
function task(endH: number, endM: number, endS: number, durSec: number): Delivery {
  taskSeq += 1
  return {
    task_id: `t-${taskSeq}`,
    submitted_at: artIso(endH, endM, endS),
    duration_seconds: durSec,
    attempt_number: 1,
    schema_id: "sch-a",
    initiative_name: "Iniciativa A",
  } as InitiativeDeliveryRow
}

/** Mosaico sin huecos [fromSec, toSec) en ART con tareas de ≤300 s. */
function tile(fromH: number, fromM: number, fromS: number, toH: number, toM: number, toS = 0): Delivery[] {
  const out: Delivery[] = []
  let cursor = artSec(fromH, fromM, fromS)
  const end = artSec(toH, toM, toS)
  while (cursor < end) {
    const next = Math.min(cursor + 300, end)
    const h = Math.floor(next / 3600)
    const m = Math.floor((next % 3600) / 60)
    const s = next % 60
    out.push(task(h, m, s, next - cursor))
    cursor = next
  }
  return out
}

/** Día del usuario: self 12:49→14:24 + baches 15′/11′ + exceso 14′/26′ + fuera 23′. */
function userDayRows(): Delivery[] {
  taskSeq = 0
  return [
    task(8, 0, 0, 60), // 07:59→08:00
    // G1 fuera: 08:00→08:08 (480 s, neto 360)
    ...tile(8, 8, 0, 8, 30, 0),
    // G2 fuera: 08:30→08:39 (540 s, neto 420)
    ...tile(8, 39, 0, 9, 30, 0),
    // G3 mañana: 09:30→09:38:40 (520 s, neto 400)
    ...tile(9, 38, 40, 10, 0, 0),
    // G4 mañana: 10:00→10:09:20 (560 s, neto 440)
    ...tile(10, 9, 20, 12, 45, 0),
    task(12, 50, 0, 300), // 12:45→12:50: solapa el self (mata el idle)
    { ...task(14, 24, 0, 5700), task_id: "self-25" }, // 12:49→14:24, neto 1500
    ...tile(14, 24, 0, 14, 51, 0),
    // Gb1: 14:51→15:02 (660 s)
    ...tile(15, 2, 0, 15, 12, 0),
    // Ga1 tarde: 15:12→15:20:40 (520 s, neto 400)
    ...tile(15, 20, 40, 15, 30, 0),
    // Ga2 tarde: 15:30→15:39:20 (560 s, neto 440)
    ...tile(15, 39, 20, 15, 50, 0),
    // Ga3 tarde: 15:50→15:58 (480 s, neto 360)
    ...tile(15, 58, 0, 16, 17, 0),
    // Gb2: 16:17→16:32 (900 s)
    ...tile(16, 32, 0, 16, 40, 0),
    // Ga4 tarde: 16:40→16:48 (480 s, neto 360)
    ...tile(16, 48, 0, 17, 10, 0),
    // Goff3: 17:10→17:19 (540 s, neto 420)
    ...tile(17, 19, 0, 17, 58, 0),
    // Goff4: 17:58→18:03 (300 s, neto 180)
    task(18, 4, 0, 60), // 18:03→18:04, cierre de cobertura
  ]
}

const JUSTIFIED_KEY = justifiedGapViewKey(DAY, "12:49", "14:24")

function userTimeline(justified: boolean) {
  return buildDayTimeline(userDayRows(), {
    date: DAY,
    ...(justified
      ? {
          justifiedKeys: new Set([JUSTIFIED_KEY]),
          justifiedMeta: new Map([[JUSTIFIED_KEY, { authorName: "Sup" }]]),
        }
      : null),
  })
}

describe("cierre de jornada 17:30: el header descuenta el justificado y suma el fuera de período", () => {
  it("sin justificados el pendiente es el total (7740 s = 2 h 9)", () => {
    const timeline = userTimeline(false)
    const { pendingCountedSeconds, counted } = headerPending(timeline)
    assert.equal(counted.seconds, 7740)
    assert.equal(pendingCountedSeconds, 7740)
  })

  it("con el justificado de 25′ el pendiente es 6240 s (1 h 44)", () => {
    const timeline = userTimeline(true)
    // El self ancla por bounds de tarea: flag azul + 1500 s justificados.
    const self = timeline.gaps.find((g) => g.kind === "self")
    assert.ok(self, "el 12:49→14:24 viaja como self único")
    assert.equal(self.seconds, 1500)
    assert.equal(self.justified, true)
    const { pendingCountedSeconds, justifiedTotalSeconds } = headerPending(timeline)
    assert.equal(justifiedTotalSeconds, 1500)
    assert.equal(pendingCountedSeconds, 6240)
    const html = renderToStaticMarkup(
      createElement(MemberTimeline, { timeline, artDate: DAY, toleranceSeconds: TOL }),
    )
    assert.match(
      html,
      /1 h 44 min pendientes · 25 min justificados · 12 pausas \(9 excesos · 3 baches\)/,
      "el header cuenta 26 + 46 + 28 = 100 pendientes con el justificado aparte",
    )
  })

  it("el modal rearma el pendiente: baches 26 + exceso 40 + fuera 26", () => {
    const rows = userDayRows()
    const modal = buildSingleModalGaps(rows, DAY, [], [justifyWindow25()])
    assert.equal(modal.totals.count, 3)
    assert.equal(modal.totals.totalNetSeconds, 3060)
    assert.equal(modal.totals.pendingNetSeconds, 1560)
    assert.equal(modal.totals.justifiedNetSeconds, 1500)
    assert.deepEqual(
      modal.gaps.map((g) => `${g.from}→${g.to}`),
      ["12:49→14:24", "14:51→15:02", "16:17→16:32"],
    )
    const timeline = userTimeline(true)
    const byBucket = groupTimelineGapsByExcessBucket(timeline.gaps, DAY, TOL)
    const morning = (byBucket.get(excessBucketFormKey(DAY, "morning")) ?? []).reduce(
      (s, g) => s + g.excessSeconds,
      0,
    )
    const afternoon = (byBucket.get(excessBucketFormKey(DAY, "afternoon")) ?? []).reduce(
      (s, g) => s + g.excessSeconds,
      0,
    )
    const outside = (byBucket.get(excessOutsidePeriodKey(DAY)) ?? []).reduce(
      (s, g) => s + g.excessSeconds,
      0,
    )
    assert.equal(morning, 1080, "bucket mañana 18′ (G completo)")
    assert.equal(afternoon, 2040, "bucket tarde 34′ (G completo)")
    assert.equal(outside, 1560, "fuera de período 26′ (G completo, ya sin la cola de las 17:58)")
    assert.equal(
      modal.totals.pendingNetSeconds + morning + afternoon + outside,
      headerPending(timeline).pendingCountedSeconds,
      "26 + 18 + 34 + 26 = 104: el modal rearma el pendiente del header",
    )
  })
})

/** Réplica mínima de la matemática del header (MemberTimeline, regla exacta). */
function headerPending(timeline: ReturnType<typeof buildDayTimeline>) {
  const visible = timeline.gaps.filter(
    (g) => g.coveredBySwitch !== true && (g.coveredByInitiative?.length ?? 0) === 0,
  )
  const counted = countCountedPauses(
    visible.map((g) => ({
      seconds: g.seconds,
      period: periodOf(g.fromIso),
      parentNetSeconds: g.parentNetSeconds,
    })),
    TOL,
  )
  const justifiedBache = visible.filter((g) => g.justified === true).reduce((s, g) => s + g.seconds, 0)
  return {
    counted,
    pendingCountedSeconds:
      Math.max(0, counted.bacheSeconds - justifiedBache) + counted.excessNetSeconds + counted.offPeriodSeconds,
    justifiedTotalSeconds: justifiedBache,
  }
}

function periodOf(fromIso: string) {
  const ms = new Date(fromIso).getTime()
  if (!Number.isFinite(ms)) return undefined
  const sec = Math.floor(msToArtDaySeconds(ms))
  if (sec >= (9 * 60 + 15) * 60 && sec < 13 * 3600) return "morning" as const
  if (sec >= 14 * 3600 && sec < 17 * 3600) return "afternoon" as const
  return null
}

function justifyWindow25() {
  return {
    date: DAY,
    from: "12:49",
    to: "14:24",
    minutes: 25,
    kind: "self" as const,
    justification: {
      id: "j-1",
      motive: "reunión no agendada",
      link: null,
      authorUserId: "u-sup",
      authorName: "Sup",
      createdAt: `${DAY}T10:00:00.000Z`,
      minutes: 25,
    },
    justifications: [],
    justifiedMinutes: 25,
    pendingMinutes: 0,
    voidedJustifications: [],
    canJustify: false,
    canVoid: false,
  }
}

describe("puerta R4 del exceso: piezas sub-10 de un padre bache no son exceso", () => {
  /** Espera 12:50→14:10 que cruza el almuerzo: neto 600 (padre bache) en piezas 300 + 300. */
  function splitBacheRows(): Delivery[] {
    taskSeq = 1000
    return [task(12, 50, 0, 60), task(14, 11, 0, 60)]
  }

  it("el header no cuenta exceso de un padre con neto >= 10 min: sus tramos sub-10 quedan ocultos como en el modal", () => {
    const timeline = buildDayTimeline(splitBacheRows(), { date: DAY })
    assert.equal(timeline.gaps.length, 2)
    for (const gap of timeline.gaps) {
      assert.equal(gap.seconds, 300)
      assert.equal(gap.parentNetSeconds, 600, "el neto del padre viaja por tramo")
    }
    const counted = countCountedPauses(
      timeline.gaps.map((g) => ({
        seconds: g.seconds,
        period: periodOf(g.fromIso),
        parentNetSeconds: g.parentNetSeconds,
      })),
      TOL,
    )
    // Unidad TRAMO (2026-09-28, header == modal): ningún tramo llega solo a
    // 10 min, así que `buildNetGaps` counted no lista ventana y el header no
    // suma bache; el gate R4.3 por `parentNetSeconds` los excluye del exceso.
    // Ambas superficies ocultan los mismos 10'.
    assert.equal(counted.bacheSeconds, 0, "sin tramos >= 10 min no hay término bache")
    assert.equal(counted.excessNetSeconds, 0, "padre bache ⇒ 0 exceso (gate canónico R4.3)")
    assert.equal(counted.offPeriodSeconds, 0)
    assert.equal(counted.count, 0)
    // Con `parentKey` (timeline real, tramos consecutivos del mismo hueco) el
    // resultado es el mismo: la clave ya no agrupa para los totales.
    const grouped = countCountedPauses(
      [
        { seconds: 300, parentNetSeconds: 600, parentKey: "a|b" },
        { seconds: 300, parentNetSeconds: 600, parentKey: "a|b" },
      ],
      TOL,
    )
    assert.equal(grouped.bacheCount, 0)
    assert.equal(grouped.bacheSeconds, 0)
  })

  it("el justificado por ventana padre alcanza a todos sus tramos", () => {
    const parentKey = justifiedGapViewKey(DAY, "12:50", "14:10")
    const timeline = buildDayTimeline(splitBacheRows(), {
      date: DAY,
      justifiedKeys: new Set([parentKey]),
      justifiedMeta: new Map([[parentKey, { authorName: "Sup" }]]),
    })
    assert.ok(timeline.gaps.every((g) => g.justified === true), "ambos tramos azules")
    const justified = timeline.gaps.reduce((s, g) => s + (g.justified === true ? g.seconds : 0), 0)
    assert.equal(justified, 600, "el split pendiente/justificado suma el neto del padre")
  })

  it("un hueco padre 11' sin tramos >= 10 min no cuenta (unidad tramo, igual que el modal)", () => {
    // Hueco 15:52→16:18 (26' wall) partido por el break 16:00–16:15 en
    // 15:52→16:00 (8' = 480 s) + 16:15→16:18 (3' = 180 s): neto del padre
    // 660 s (11'). Ningún tramo llega solo a 10 min, así que el modal
    // (`buildNetGaps` counted) no lista ventana y el header no suma bache:
    // ambas superficies ocultan los mismos 11'.
    taskSeq = 2000
    const rows = [task(15, 52, 0, 60), task(16, 19, 0, 60)]
    const timeline = buildDayTimeline(rows, { date: DAY })
    assert.equal(timeline.gaps.length, 2)
    const [a, b] = timeline.gaps
    assert.ok(a && b, "los dos tramos del hueco")
    assert.equal(a.seconds, 480, "8' antes del break")
    assert.equal(b.seconds, 180, "3' después del break")
    assert.equal(a.parentNetSeconds, 660)
    assert.equal(b.parentNetSeconds, 660)
    assert.ok(
      a.gapGroupFromMs !== undefined && a.gapGroupToMs !== undefined,
      "el tramo lleva los bordes del hueco padre",
    )
    assert.equal(a.gapGroupFromMs, b.gapGroupFromMs, "mismo hueco padre (borde inicial)")
    assert.equal(a.gapGroupToMs, b.gapGroupToMs, "mismo hueco padre (borde final)")
    const r = timelinePauseReconcile(timeline, TOL)
    assert.equal(r.counted.bacheCount, 0, "sin tramos >= 10 min no hay bache contado")
    assert.equal(r.counted.bacheSeconds, 0, "el neto del padre no entra al término")
    assert.equal(r.counted.excessNetSeconds, 0, "el bache padre no aporta exceso")
    assert.equal(r.counted.count, 0)
    // Paridad con el modal: las mismas entregas no rinden filas ≥10′.
    const modal = buildSingleModalGaps(rows, DAY, [], [], [])
    assert.equal(modal.gaps.length, 0, "el modal tampoco lista el hueco partido sin tramos ≥10′")
  })

  it("el audit por bucket tampoco lista piezas de un padre bache", () => {
    const timeline = buildDayTimeline(splitBacheRows(), { date: DAY })
    const byBucket = groupTimelineGapsByExcessBucket(timeline.gaps, DAY, TOL)
    assert.equal(byBucket.get(excessBucketFormKey(DAY, "morning"))?.length ?? 0, 0)
    assert.equal(byBucket.get(excessBucketFormKey(DAY, "afternoon"))?.length ?? 0, 0)
    assert.equal(byBucket.get(excessOutsidePeriodKey(DAY))?.length ?? 0, 0)
  })
})

describe("sección fuera de período: total visible para cerrar la cuenta", () => {
  it("ExcessJustifyList muestra el total neto de la sección", () => {
    const outside = [
      { key: "k1", fromIso: artIso(8, 0), toIso: artIso(8, 8), seconds: 480, excessSeconds: 360, justified: false, outsidePeriod: true },
      { key: "k2", fromIso: artIso(8, 30), toIso: artIso(8, 39), seconds: 540, excessSeconds: 420, justified: false, outsidePeriod: true },
      { key: "k3", fromIso: artIso(17, 10), toIso: artIso(17, 19), seconds: 540, excessSeconds: 420, justified: false, outsidePeriod: true },
      { key: "k4", fromIso: artIso(17, 58), toIso: artIso(18, 3), seconds: 300, excessSeconds: 180, justified: false, outsidePeriod: true },
    ]
    const html = renderToStaticMarkup(
      createElement(ExcessJustifyList, {
        excess: [],
        anchor: { taskId: "supabase:sch-a", memberId: "", personId: "p1" },
        onChanged: () => {},
        readOnly: true,
        showDate: false,
        auditByBucket: new Map([[excessOutsidePeriodKey(DAY), outside]]),
      }),
    )
    assert.match(html, /Exceso fuera de período \(4\)/)
    assert.match(html, /Total fuera de período:[\s\S]*?23 min/)
  })
})

describe("% activo: sobre tiempo computable, pausas excluidas del denominador", () => {
  it("un hueco 100 % en almuerzo o break no baja el % (denominador = trabajo + neto)", () => {
    const lunchDay = buildDayTimeline([task(13, 0, 0, 60), task(13, 31, 0, 60)], { date: DAY })
    assert.equal(lunchDay.totals.gapSeconds, 0, "13:00→13:30 es todo almuerzo: 0 bache")
    assert.ok(lunchDay.lunchWindows.reduce((s, w) => s + w.seconds, 0) > 0)
    assert.equal(lunchDay.totals.activePct, 100)

    const breakDay = buildDayTimeline([task(11, 3, 0, 60), task(11, 11, 0, 60)], { date: DAY })
    assert.equal(breakDay.totals.gapSeconds, 0, "11:03→11:10 es todo break: 0 bache")
    assert.ok(breakDay.breakWindows.reduce((s, w) => s + w.seconds, 0) > 0)
    assert.equal(breakDay.totals.activePct, 100)
  })

  it("definición exacta: work / (work + gaps netos), pausas fuera de ambos términos", () => {
    const timeline = userTimeline(false)
    const { workSeconds, gapSeconds, activePct } = timeline.totals
    assert.equal(activePct, Math.round((workSeconds / (workSeconds + gapSeconds)) * 100))
    const pauseSeconds =
      timeline.lunchWindows.reduce((s, w) => s + w.seconds, 0) +
      timeline.breakWindows.reduce((s, w) => s + w.seconds, 0)
    assert.ok(pauseSeconds > 0, "el día cruza almuerzo y break")
    assert.ok(
      workSeconds + gapSeconds < workSeconds + gapSeconds + pauseSeconds,
      "las pausas no entran al denominador del %",
    )
  })
})

describe("tolerancia de la iniciativa vista (paridad buckets/header)", () => {
  it("el reporte de plataforma propaga su tolerancia a la vista (0 queries nuevas)", async () => {
    const { readFile } = await import("node:fs/promises")
    const sup = await readFile("app/seguimiento/page.tsx", "utf8")
    assert.match(
      sup,
      /pauseToleranceSeconds: supabaseToleranceSeconds/,
      "ReportSection propaga la tolerancia del schema al reporte",
    )
    const pm = await readFile("app/pm/seguimiento/page.tsx", "utf8")
    assert.match(
      pm,
      /pauseToleranceSeconds: supabaseToleranceSeconds/,
      "la vista PM propaga la misma tolerancia (paridad supervisor/PM)",
    )
  })
})

/**
 * UI del modal (2026-11-04, caso Franco Gegon): un bloque de "trabajó en otra
 * iniciativa" prorrateado en 9 tramos contiguos generaba 9 cards de 1-7′.
 * Debe mostrarse como UNA card de 36′ — sin tocar la lista original.
 */
describe("cards del timeline: los tramos cubiertos se muestran como un bloque", () => {
  const covered = (from: string, to: string, minutes: number, name: string) => ({
    fromIso: `2026-11-03T${from}:00.000Z`,
    toIso: `2026-11-03T${to}:00.000Z`,
    seconds: minutes * 60,
    minutes,
    severity: "micro" as const,
    coveredByInitiative: [name],
  })

  it("fusiona tramos contiguos de la misma iniciativa en una sola fila", () => {
    const merged = coalesceCoveredGaps([
      covered("17:12", "17:13", 1, "M6 Plataforma"),
      covered("17:13", "17:14", 1, "M6 Plataforma"),
      covered("17:14", "17:20", 6, "M6 Plataforma"),
      covered("17:20", "17:27", 7, "M6 Plataforma"),
    ] as never)
    assert.equal(merged.length, 1, "un solo bloque")
    assert.equal(merged[0]?.seconds, 15 * 60, "los minutos se suman")
    assert.equal(merged[0]?.fromIso, "2026-11-03T17:12:00.000Z")
    assert.equal(merged[0]?.toIso, "2026-11-03T17:27:00.000Z")
  })

  it("no fusiona iniciativas distintas ni bloques separados por más de 1′", () => {
    const merged = coalesceCoveredGaps([
      covered("17:12", "17:13", 1, "M6 Plataforma"),
      covered("17:13", "17:14", 1, "Otra Iniciativa"),
      covered("18:00", "18:10", 10, "M6 Plataforma"),
    ] as never)
    assert.equal(merged.length, 3, "cada bloque queda como card propia")
  })
})

/**
 * Legibilidad (2026-11-03, caso Santiago Salinas): la cobertura prorrateada
 * parte el hueco en decenas de microtramos y el modal listaba 33 filas de "0′".
 * El desglose solo lleva tramos ≥ 1′; el resto no se lista (los totales no
 * cambian).
 */
describe("desglose legible: el modal nunca lista tramos de 0′", () => {
  it("un self partido por el almuerzo conserva sus 2 tramos reales", () => {
    taskSeq = 4000
    // 10:50→11:25 cruza el break 11:00–11:15: neto 20′ en dos tramos de 10′.
    const rows = [task(10, 50, 0, 60), task(11, 25, 0, 2100)]
    const modal = buildSingleModalGaps(rows, DAY, [], [], [])
    const gap = modal.gaps[0]
    assert.ok(gap, "el self que cruza el almuerzo es bache")
    assert.equal(gap.pieces?.length, 2, "los dos tramos netos reales siguen visibles")
    for (const piece of gap.pieces ?? []) {
      assert.ok(piece.minutes >= 1, `tramo ${piece.from}-${piece.to} tiene que tener ≥ 1′`)
    }
  })
})

/**
 * Reuniones de Calendar (2026-11-03, caso Maria Moyano): el header/timeline ya
 * las resta del hueco (`buildDayTimeline` → `buildNetGaps({ busy })`), pero el
 * modal armaba su lista ≥10′ sin esa data y contaba los minutos de reunión como
 * bache: card 29 min vs modal 58 min para una reunión de 30′ adentro de la
 * ventana. `buildSingleModalGaps` recibe ahora las mismas reuniones.
 */
describe("reunión de Calendar dentro del hueco: header y modal cierran igual", () => {
  /** Trabajo 14:09→14:30 + self 14:30→15:40 (70′) + reunión 14:50→15:20. */
  function meetingDayRows(): Delivery[] {
    taskSeq = 3000
    return [task(14, 10, 0, 60), ...tile(14, 10, 0, 14, 30, 0), task(15, 40, 0, 4200)]
  }
  const meeting = [{ fromMs: artMs(14, 50), toMs: artMs(15, 20) }]

  it("el modal descuenta la reunión: total neto == pendiente del header", () => {
    const rows = meetingDayRows()
    const timeline = buildDayTimeline(rows, { date: DAY, busy: meeting })
    const header = timelinePauseReconcile(timeline, TOL)
    assert.equal(header.counted.bacheCount, 1, "un bache (el self de 70′)")
    assert.equal(header.pendingCountedSeconds, 2400, "70′ − 30′ de reunión = 40′")

    const modal = buildSingleModalGaps(rows, DAY, [], [], [], meeting)
    assert.equal(modal.totals.count, 1)
    assert.equal(modal.totals.totalNetSeconds, 2400, "el modal usa la MISMA exclusión")
    assert.equal(modal.totals.pendingNetSeconds, 2400)
    assert.equal(
      modal.totals.totalNetSeconds,
      header.pendingCountedSeconds,
      "invariante: total del modal == pendiente del header",
    )
  })

  it("sin la data de reuniones el modal sobrecuenta (regresión que este fix cierra)", () => {
    const rows = meetingDayRows()
    const timeline = buildDayTimeline(rows, { date: DAY, busy: meeting })
    const header = timelinePauseReconcile(timeline, TOL)
    const legacy = buildSingleModalGaps(rows, DAY, [], [], [], [])
    assert.equal(legacy.totals.totalNetSeconds, 4200, "sin reuniones cuenta los 70′ completos")
    assert.notEqual(
      legacy.totals.totalNetSeconds,
      header.pendingCountedSeconds,
      "por eso el modal divergía del card",
    )
  })
})
