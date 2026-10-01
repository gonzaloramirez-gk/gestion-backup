/**
 * Auditoría de BADGES y PROMEDIOS del módulo de baches contra el modelo
 * "overtime in-tarea" (2026-09-30) — DB-backed (temp-file libsql,
 * `tests/helpers/db.ts`).
 *
 * DEFECTO que estos tests fijan (auditoría de promedios/badges 2026-09-30):
 * `bacheWindows` de la vista scoped de planilla armaba SOLO con huecos INTER
 * (`buildGapDetails`), así que el remanente INTRA (`net − M >= 600`) — que sí
 * estaba en `pauseTotals.bacheSeconds` (header de la hoja), en la timeline
 * unificada, en el donut de baches de /seguimiento y en el overview canónico
 * (`aggregateBachesOverview`) — NO llegaba a `sheet-range-report`. En la MISMA
 * card de /seguimiento la columna "Bache", el stacked "Trabajo vs baches", el
 * total del día y el PROMEDIO que clasifica el badge "Bache alto / Bache muy
 * alto" decían 0 mientras el header, la timeline y el donut pintaban el
 * remanente: misma clase que el bug header-vs-modal del 2026-09-25.
 *
 * Aritmética (M = 180 = `task.max_gap_tolerance_seconds`, `BACHE_MIN_SECONDS`
 * = 600, `EXCESS_PERIODS_SEC` = mañana 09:15–13:00 / tarde 14:00–17:00):
 *   INTRA: work = min(net, M); remanente = net − M; < 600 → cortito (exceso
 *   del período por INICIO, aporte = tramo completo), >= 600 → bache.
 *   INTER: G = next.start − prev.finish; G <= M ignorado; M < G < 600 → cortito
 *   = G completo; G >= 600 → bache.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { classifyDeviation } from "@/lib/domain/initiative-day-deviation"
import {
  computeSheetInitiativeDayHeader,
  initiativePeriodHeadersFromTimelines,
  initiativePeriodUserStatsFromTimeline,
} from "@/lib/domain/initiative-day-header"
import type { DayTimeline, DayTimelineGap } from "@/lib/domain/seguimiento"
import { insertMember } from "@/lib/db/repos/members"
import { getTaskById, insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getSheetRangeReport } from "@/lib/services/sheet-range-report"
import { getTaskSheetView, invalidateTaskSheetDerivedCache, recomputeTaskSheetDates } from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-30"
/** M6 = 180 (M del modelo; el default de `insertTask` es 120). */
const M = 180
const viewer = { id: "user-avg", role: "supervisor" as const }

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

type Span = { from: string; to: string }

async function seedUser(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [viewer.id, "avg", "hash", "AVG", new Date().toISOString()],
  })
}

async function seedMember(name: string): Promise<string> {
  const member = await insertMember(viewer.id, {
    name,
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  return member.id
}

let taskSeq = 0

/** Tarea con N miembros linkeados y sus filas del día `DAY`. */
async function seedTask(
  rowsByMember: ReadonlyArray<{ memberId: string; spans: readonly Span[] }>,
  title = "Planilla",
  toleranceSeconds = M,
): Promise<string> {
  taskSeq += 1
  const task = await insertTask(viewer.id, {
    title: `${title} ${taskSeq}`,
    sheetUrl: `https://docs.google.com/spreadsheets/d/avg-audit-${taskSeq}/edit?gid=0`,
    maxGapToleranceSeconds: toleranceSeconds,
  })
  const links = rowsByMember.map((entry, index) => ({
    memberId: entry.memberId,
    sheetUser: `ana.${index}`,
  }))
  await replaceTaskSheetMembers(task.id, links)
  let sortOrder = 1
  for (const entry of rowsByMember) {
    for (const span of entry.spans) {
      await insertSheetRows(task.id, [
        {
          memberId: entry.memberId,
          date: DAY,
          result: "done",
          timestampStart: `${DAY} ${span.from}`,
          timestampEnd: `${DAY} ${span.to}`,
          elapsedSeconds: 60,
          sortOrder: sortOrder++,
        },
      ])
    }
  }
  return task.id
}

/** Vista scoped + writer + reporte agregado de /seguimiento para el mismo día. */
async function surfaces(taskId: string) {
  // El writer pide la `Task` (no el id): la re-leemos por el mismo id.
  const task = await getTaskById(taskId)
  assert.ok(task, "la tarea existe")
  await recomputeTaskSheetDates(task, [DAY])
  invalidateTaskSheetDerivedCache(taskId)
  const detail = await getTaskSheetView(viewer, taskId, "AVG", { desde: DAY, hasta: DAY })
  const report = await getSheetRangeReport({ detail, desde: DAY, hasta: DAY })
  return { detail, report }
}

/** Stats del (miembro, día) en el reporte agregado, con asserts de existencia. */
function statsOf(report: Awaited<ReturnType<typeof getSheetRangeReport>>, memberId: string) {
  const day = report?.days[0]
  assert.ok(day, "el día aparece en el reporte de /seguimiento")
  const entry = day.ranked.find((row) => row.key === memberId)
  assert.ok(entry, "el miembro rankea en el día")
  return entry.stats
}

describe("promedios de baches: el INTRA cuenta como en el resto del modelo", () => {
  it("bache 100% intra: `stats.baches` del reporte == header de planilla (antes 0)", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // Una sola fila 08:40→10:40 = 7200 s netos (no cruza break 11:00 ni almuerzo).
    //   work      = min(7200, 180) = 180
    //   remanente = 7200 − 180     = 7020  →  >= 600 → BACHE intra
    //   exceso    = 0 (un bache no alimenta los buckets, regla R4 dura)
    const taskId = await seedTask([{ memberId, spans: [{ from: "08:40:00", to: "10:40:00" }] }])

    const { detail, report } = await surfaces(taskId)
    const totals = detail.pauseTotals?.get(memberId)?.get(DAY)
    assert.ok(totals, "el header tiene totales para el día")
    assert.deepEqual(
      { bacheSeconds: totals.bacheSeconds, excessNetSeconds: totals.excessNetSeconds, seconds: totals.seconds },
      { bacheSeconds: 7020, excessNetSeconds: 0, seconds: 7020 },
    )
    assert.equal(detail.gapDetails.get(memberId)?.get(DAY), undefined, "sin huecos INTER: el caso 100% intra")

    const stats = statsOf(report, memberId)
    assert.equal(stats.tareas, 1)
    // ESTE es el pin: antes 0 (bacheWindows solo inter), ahora el remanente.
    assert.equal(stats.baches, 7020, "`stats.baches` incluye el bache intra")
    assert.equal(stats.bacheCount, 1, "la ventana intra cuenta como bache")
    assert.equal(stats.excessSeconds, 0, "el bache no aporta exceso")
    assert.equal(stats.dayTotalSeconds, 7020, "el neto canónico también lo incluye")

    // Misma ventana en la lista del header y en las canónicas del reporte.
    const intra = detail.intraBacheWindows?.get(memberId)?.get(DAY) ?? []
    assert.deepEqual(intra.map((gap) => gap.seconds), [7020])
    assert.deepEqual(
      (detail.bacheWindows?.get(memberId)?.get(DAY) ?? []).map((gap) => gap.seconds),
      [7020],
    )
  })

  it("intra + inter + cortito suman por separado y el total cierra", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // Fila 1 08:00→09:00 = 3600 netos → remanente 3420 → BACHE intra.
    // Hueco INTER 09:00→09:30 = 1800 → BACHE inter.
    // Fila 2 09:30→09:40 =  600 netos → remanente  420 → CORTITO de mañana.
    const taskId = await seedTask([
      {
        memberId,
        spans: [
          { from: "08:00:00", to: "09:00:00" },
          { from: "09:30:00", to: "09:40:00" },
        ],
      },
    ])

    const { detail, report } = await surfaces(taskId)
    const totals = detail.pauseTotals?.get(memberId)?.get(DAY)
    assert.equal(totals?.bacheSeconds, 3420 + 1800, "header: bache intra + bache inter")
    assert.equal(totals?.excessNetSeconds, 420, "el cortito va a exceso, no a bache")
    assert.equal(totals?.seconds, 3420 + 1800 + 420, "identidad del header")

    const stats = statsOf(report, memberId)
    assert.equal(stats.baches, 3420 + 1800, "el reporte agrega el intra al inter")
    assert.equal(stats.bacheCount, 2)
    assert.equal(stats.excessSeconds, 420)
    assert.equal(stats.dayTotalSeconds, 3420 + 1800 + 420, "neto = bache pendiente + exceso pendiente")
  })

  it("el intra cubierto por otra iniciativa NO entra al promedio de baches", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // Fila larga 08:40→10:40 (bache intra 7020) cubierta por otra tarea del
    // mismo miembro en 08:50→09:20 → switch, no pausa (regla de cobertura).
    await seedTask([{ memberId, spans: [{ from: "08:40:00", to: "10:40:00" }] }], "Principal")
    const taskId = await seedTask([{ memberId, spans: [{ from: "08:50:00", to: "09:20:00" }] }], "Cobertura")

    const { detail, report } = await surfaces(taskId)
    assert.equal(detail.pauseTotals?.get(memberId)?.get(DAY), undefined, "el intra cubierto es switch: sin pausas")
    const stats = statsOf(report, memberId)
    assert.equal(stats.baches, 0, "switch, no bache")
    assert.equal(stats.bacheCount, 0)
  })
})

describe("el badge de bache reacciona al dato del modelo (no a un subconjunto)", () => {
  /** Ana: 7020 s de bache (intra). Beto: 0 (su fila solo da un cortito de 420). */
  async function seedTwoMembers(): Promise<{ ana: string; beto: string; taskId: string }> {
    const ana = await seedMember("Ana")
    const beto = await seedMember("Beto")
    const taskId = await seedTask([
      { memberId: ana, spans: [{ from: "08:40:00", to: "10:40:00" }] },
      // 10:00→10:10 = 600 netos → remanente 420 → cortito, NO bache.
      { memberId: beto, spans: [{ from: "10:00:00", to: "10:10:00" }] },
    ])
    return { ana, beto, taskId }
  }

  it("el promedio del encabezado es intra-incluido y dispara el badge", async () => {
    await seedUser()
    const { ana, beto, taskId } = await seedTwoMembers()
    const { report } = await surfaces(taskId)
    const day = report?.days[0]
    assert.ok(day)

    const header = computeSheetInitiativeDayHeader({ ranked: day.ranked, timelines: day.timelines })
    assert.equal(header.usuarios, 2, "los dos tienen >= 1 tarea: ambos son la población")
    assert.equal(header.totalTareas, 2)
    assert.equal(header.avgTareasPorUsuario, 1)
    // Σ baches = 7020 (Ana) + 0 (Beto) = 7020 sobre 2 usuarios.
    assert.equal(header.avgBacheSeconds, 7020 / 2, "el promedio ya NO es 0")
    assert.notEqual(header.avgBacheSeconds, 0, "antes el intra no llegaba y el promedio era 0 → badge mudo")

    const anaStats = day.ranked.find((row) => row.key === ana)!.stats
    const betoStats = day.ranked.find((row) => row.key === beto)!.stats
    assert.equal(anaStats.baches, 7020)
    assert.equal(betoStats.baches, 0)

    // Ana: 7020 / 3510 = 2.0 > 1.50 → "Bache muy alto".
    // Con el promedio en 0 (pre-fix) `classifyAbove` devolvía null por
    // `avg <= 0`: el badge era imposible para un bache 100 % intra.
    assert.equal(classifyDeviation(anaStats, header).bache, "severe")
    assert.equal(classifyDeviation(betoStats, header).bache, null, "hacer bien nunca avisa")
  })

  it("guard de display: el mismo minuto canónico NO genera badge (gana la frase, no el ratio)", async () => {
    await seedUser()
    const { beto, taskId } = await seedTwoMembers()
    const { report } = await surfaces(taskId)
    const day = report?.days[0]
    assert.ok(day)
    const header = computeSheetInitiativeDayHeader({ ranked: day.ranked, timelines: day.timelines })
    const betoStats = day.ranked.find((row) => row.key === beto)!.stats

    // Ventana alcanzable del guard: el bache mínimo del modelo es 600 s, así
    // el único rango donde el ratio puede cruzar 1.10 sin que difiera el
    // minuto MOSTRADO es el primer bucket de `bacheMinutes` (round, [570, 630)).
    //   629 / 571 = 1.1016 > 1.10  → el ratio avisaría
    //   bacheMinutes(629) = 10 y bacheMinutes(571) = 10 → se leen IGUALES
    const crossesRatio = 629 / 571
    assert.ok(crossesRatio > 1.1, "el ratio exacto cruza el umbral leve")
    assert.equal(classifyDeviation({ ...betoStats, baches: 629 }, { ...header, avgBacheSeconds: 571 }).bache, null)
    // 2 s más y el minuto MOSTRADO difiere: el badge vuelve (y es correcto).
    assert.notEqual(
      classifyDeviation({ ...betoStats, baches: 632 }, { ...header, avgBacheSeconds: 571 }).bache,
      null,
      "si los minutos mostrados difieren, el badge avisa",
    )
  })
})

describe("promedio del tramo: el switch no cuenta como bache", () => {
  /**
   * `periodBacheSecondsOf` es la fuente única del bache de TRAMO (el promedio
   * del encabezado y el dato de la fila del badge). Se prueba sobre gaps
   * mínimos porque el filtro es exactamente "cubierto → switch": antes, un
   * tramo con switches inflaba `avgBacheSeconds` mientras la columna "Bache" y
   * el donut de la MISMA fila (que sí excluyen covered) describían otro
   * número — el badge podía decir "45 min de bache vs 60 min promedio" con
   * 0 min en la columna.
   */
  const gap = (over: Partial<DayTimelineGap> & { seconds: number }): DayTimelineGap => ({
    fromIso: `${DAY}T13:00:00.000Z`,
    toIso: `${DAY}T14:00:00.000Z`,
    minutes: 60,
    severity: "descanso-largo",
    coveredBySwitch: false,
    kind: "gap",
    ...over,
  })

  it("excluye `coveredBySwitch` y `coveredByInitiative` en el promedio y en la fila", () => {
    // 09:30 ART = 12:30 UTC (offset −3 fijo). 1200 s >= 600 → bache.
    const morning = `${DAY}T12:30:00.000Z`
    const workInterval = {
      startIso: morning,
      endIso: `${DAY}T12:40:00.000Z`,
      durationSeconds: 600,
      isIdle: false,
      isBache: false,
    }
    const timeline = {
      coverage: { startIso: morning, endIso: `${DAY}T18:00:00.000Z` },
      intervals: [workInterval],
      gaps: [
        gap({ fromIso: morning, seconds: 1200 }),
        gap({ fromIso: morning, seconds: 900, coveredBySwitch: true }),
        gap({ fromIso: morning, seconds: 3000, coveredByInitiative: ["Otra iniciativa"] }),
        // micro: no llega al piso de 600 → ni bache ni switch.
        gap({ fromIso: morning, seconds: 420 }),
      ],
    } as unknown as DayTimeline

    // Solo el gap real cuenta: 1200. Los dos covered son switches y el de 420
    // no llega al piso de bache.
    assert.equal(initiativePeriodUserStatsFromTimeline(timeline).manana?.baches, 1200)
    const header = initiativePeriodHeadersFromTimelines({ m1: timeline })
    assert.equal(header.manana?.usuarios, 1)
    assert.equal(header.manana?.avgBacheSeconds, 1200, "el promedio tampoco arrastra los switches")
    // Sin el filtro el promedio de la mañana habría sido (1200+900+3000)/1.
    assert.notEqual(header.manana?.avgBacheSeconds, 1200 + 900 + 3000)
  })

  it("un tramo cuyo único bache es un switch promedia 0 (no se infla)", () => {
    const morning = `${DAY}T12:30:00.000Z`
    const withSwitch = {
      coverage: { startIso: morning, endIso: `${DAY}T18:00:00.000Z` },
      intervals: [
        {
          startIso: morning,
          endIso: `${DAY}T12:40:00.000Z`,
          durationSeconds: 600,
          isIdle: false,
          isBache: false,
        },
      ],
      gaps: [gap({ fromIso: morning, seconds: 5400, coveredBySwitch: true })],
    } as unknown as DayTimeline
    const header = initiativePeriodHeadersFromTimelines({ m1: withSwitch })
    assert.equal(header.manana?.usuarios, 1, "el tramo existe por la tarea")
    assert.equal(header.manana?.avgBacheSeconds, 0, "1 h 30 min de switch no cuentan como bache")
  })
})
