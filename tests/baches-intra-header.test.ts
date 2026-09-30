/**
 * Defecto: el header de planilla ("X libres · N pausas") NO sumaba el INTRA
 * (`net − M`) que sí pintan la timeline unificada y el `% activo` — el mismo
 * (persona, día) mostraba "0 pausas" arriba y un bache rojo abajo.
 * (baches-overtime-in-tarea 2026-09-30, fix header-intra 2026-09-30.)
 *
 * Estos tests son DB-backed (temp-file libsql, `tests/helpers/db.ts`) y fijan:
 * 1. Un día con SOLO intra (una fila larga, sin huecos entre filas) YA aparece
 *    en `pauseTotals` (antes el recorrido del header solo visitaba días con
 *    hueco INTER y el día entero quedaba afuera).
 * 2. El cortito intra entra como exceso del período por inicio, con su
 *    remanente COMPLETO (M ya restado, sin re-aplicar el piso).
 * 3. La identidad `seconds === bacheSeconds + excessNetSeconds +
 *    offPeriodSeconds` se mantiene.
 * 4. Cobertura externa (otra tarea de planilla): el intra cubierto es switch,
 *    no pausa.
 * 5. Los TRES builders del header (vista scoped, por miembro, por rango) dan
 *    EXACTAMENTE los mismos totales, y cierran con la timeline unificada
 *    (`buildUnifiedDayTimeline` + `countCountedPauses`).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { buildUnifiedDayTimeline, type DayTimeline } from "@/lib/domain/seguimiento"
import { countCountedPauses } from "@/lib/domain/baches"
import { buildSheetRangeReport, type SheetReportSource } from "@/lib/domain/sheet-range-report"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { getLiveCellStatusUnified } from "@/lib/services/seguimiento"
import {
  getTaskMemberPauseNetForDates,
  getTaskPauseTotalsForRange,
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
} from "@/lib/services/task-sheets"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-30"
/** M6 = 180 (el M del modelo; `insertTask` default es 120). */
const M = 180
const viewer = { id: "user-m6", role: "supervisor" as const }

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

type Span = { from: string; to: string }

async function seedUser(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [viewer.id, "m6", "hash", "M6", new Date().toISOString()],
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

async function seedTask(
  memberId: string,
  spans: Span[],
  title = "Planilla",
  toleranceSeconds = M,
): Promise<string> {
  taskSeq += 1
  const task = await insertTask(viewer.id, {
    title: `${title} ${taskSeq}`,
    sheetUrl: `https://docs.google.com/spreadsheets/d/intra-header-${taskSeq}/edit?gid=0`,
    maxGapToleranceSeconds: toleranceSeconds,
  })
  await replaceTaskSheetMembers(task.id, [{ memberId, sheetUser: "ana.perez" }])
  await insertSheetRows(
    task.id,
    spans.map((span, index) => ({
      memberId,
      date: DAY,
      result: "done",
      timestampStart: `${DAY} ${span.from}`,
      timestampEnd: `${DAY} ${span.to}`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    })),
  )
  invalidateTaskSheetDerivedCache(task.id)
  return task.id
}

/** pauseTotals del día desde la vista scoped (1 día). */
async function viewTotals(taskId: string, memberId: string) {
  invalidateTaskSheetDerivedCache(taskId)
  const view = await getTaskSheetView(viewer, taskId, "M6", { desde: DAY, hasta: DAY })
  return { view, totals: view.pauseTotals?.get(memberId)?.get(DAY) ?? null }
}

/** Timeline unificada de las ventanas del día + su conteo con el MISMO motor. */
function timelineCounted(spans: Span[], taskId: string): ReturnType<typeof countCountedPauses> {
  const timeline: DayTimeline = buildUnifiedDayTimeline({
    sheetTasks: [
      {
        taskId,
        taskTitle: "Planilla",
        windows: spans.map((span) => ({ start: `${DAY} ${span.from}`, end: `${DAY} ${span.to}` })),
        maxToleranceSeconds: M,
      },
    ],
  })
  return countCountedPauses(
    timeline.gaps.map((gap) => ({ seconds: gap.seconds, covered: gap.coveredBySwitch === true })),
    M,
  )
}

describe("header de planilla incluye el INTRA (día solo-intra)", () => {
  it("una fila larga sin huecos inter YA cuenta: bache intra 7020 (antes 0)", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // 08:40→10:40 = 7200 s netos (no cruza break/lunch) → remanente 7200 − 180.
    const taskId = await seedTask(memberId, [{ from: "08:40:00", to: "10:40:00" }])

    const { view, totals } = await viewTotals(taskId, memberId)
    // El día NO tiene hueco entre filas: el defecto era exactamente este caso.
    assert.equal(view.gapDetails.get(memberId)?.get(DAY), undefined, "sin huecos INTER")
    assert.ok(totals, "el header ahora tiene totales para el día")
    assert.deepEqual(totals, {
      count: 1,
      excessCount: 0,
      bacheCount: 1,
      seconds: 7020,
      bacheSeconds: 7020,
      excessNetSeconds: 0,
      offPeriodSeconds: 0,
    })
    // Cierra con la timeline unificada (mismo gap intra painted).
    const timeline = timelineCounted([{ from: "08:40:00", to: "10:40:00" }], taskId)
    assert.deepEqual(timeline, totals, "header == timeline unificada")
  })

  it("cortito intra: exceso del período por inicio con el remanente COMPLETO", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // 10:00→10:12 = 720 s → remanente 540 (< 600) → cortito de mañana.
    const taskId = await seedTask(memberId, [{ from: "10:00:00", to: "10:12:00" }])

    const { totals } = await viewTotals(taskId, memberId)
    assert.deepEqual(totals, {
      count: 1,
      excessCount: 1,
      bacheCount: 0,
      seconds: 540,
      bacheSeconds: 0,
      excessNetSeconds: 540,
      offPeriodSeconds: 0,
    })
    assert.equal(
      totals!.seconds,
      totals!.bacheSeconds + totals!.excessNetSeconds + totals!.offPeriodSeconds,
      "identidad del header intacta",
    )
    const timeline = timelineCounted([{ from: "10:00:00", to: "10:12:00" }], taskId)
    assert.deepEqual(timeline, totals, "header == timeline unificada")
  })

  it("el remanente por debajo de M NO se re-filtra (alreadyNetted)", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // 10:00→10:04 = 240 s → remanente 60 (< M). Con el piso re-aplicado se
    // perdería; el remanente del modelo es un cortito chico. Con M=180:
    // net 240 > 180 → waste 60 → cortito (minutos de display 1).
    const taskId = await seedTask(memberId, [{ from: "10:00:00", to: "10:04:00" }])

    const { totals } = await viewTotals(taskId, memberId)
    assert.ok(totals, "el remanente sub-M no se descarta")
    assert.equal(totals!.excessNetSeconds, 60)
    assert.equal(totals!.excessCount, 1)
    assert.equal(totals!.bacheSeconds, 0)
  })
})

describe("header de planilla: intra + inter suman sin doble conteo", () => {
  it("dos filas (cortito intra + bache intra) + hueco inter cierran con la timeline", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    const spans: Span[] = [
      // 10:00→10:12 = 720 → remanente 540 cortito (mañana).
      { from: "10:00:00", to: "10:12:00" },
      // 10:20→10:50 = 1800 → remanente 1620 bache (mañana).
      { from: "10:20:00", to: "10:50:00" },
    ]
    const taskId = await seedTask(memberId, spans)
    const { totals } = await viewTotals(taskId, memberId)

    // Hueco INTER 10:12→10:20 = 480 s (sin break/lunch: una sola pieza, así
    // header y timeline cuentan lo mismo también en el CONTEO). El inter
    // cortito no está en `gapDetails` (esa lista sirve solo >= 10 min).
    assert.ok(totals)
    assert.deepEqual(
      {
        bacheSeconds: totals!.bacheSeconds,
        excessNetSeconds: totals!.excessNetSeconds,
        offPeriodSeconds: totals!.offPeriodSeconds,
      },
      {
        // intra-bache 1620
        bacheSeconds: 1620,
        // intra-cortito 540 + inter cortito 480 (G completo, sin restar M)
        excessNetSeconds: 1020,
        offPeriodSeconds: 0,
      },
    )
    assert.equal(totals!.count, 3, "1 bache intra + 2 cortitos (intra + inter)")
    assert.equal(
      totals!.seconds,
      totals!.bacheSeconds + totals!.excessNetSeconds + totals!.offPeriodSeconds,
    )
    const timeline = timelineCounted(spans, taskId)
    assert.deepEqual(timeline, totals, "header == timeline unificada (mismos términos y conteos)")
  })
})

describe("header de planilla: cobertura externa (switch, no pausa)", () => {
  it("un intra cubierto por otra tarea de planilla no cuenta como pausa", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    // Tarea principal: fila larga 08:40→10:40 (bache intra 7020).
    const taskId = await seedTask(memberId, [{ from: "08:40:00", to: "10:40:00" }], "Principal")
    // Cobertura: otra tarea de planilla del MISMO miembro/día dentro de la fila.
    await seedTask(memberId, [{ from: "08:50:00", to: "09:20:00" }], "Cobertura")

    const { view, totals } = await viewTotals(taskId, memberId)
    assert.equal(view.reportCoverage?.get(`${memberId}|${DAY}`)?.length, 1, "cobertura externa cargada")
    assert.equal(totals, null, "el intra cubierto es switch: sin pausas")
  })
})

describe("header de planilla: los tres builders coinciden", () => {
  it("vista scoped == getTaskMemberPauseNetForDates == getTaskPauseTotalsForRange", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    const spans: Span[] = [
      { from: "10:00:00", to: "10:12:00" },
      { from: "14:30:00", to: "15:00:00" },
    ]
    const taskId = await seedTask(memberId, spans)

    const { view, totals: scoped } = await viewTotals(taskId, memberId)
    invalidateTaskSheetDerivedCache(taskId)
    const perMember = await getTaskMemberPauseNetForDates(taskId, memberId, [DAY])
    invalidateTaskSheetDerivedCache(taskId)
    const perRange = await getTaskPauseTotalsForRange(taskId, [memberId], DAY, DAY)

    assert.ok(scoped, "la vista scoped trae totales")
    assert.deepEqual(perMember.pauseTotals.get(DAY), scoped)
    assert.deepEqual(perRange.pauseTotals.get(memberId)?.get(DAY), scoped)
    // Las ventanas intra que viajan para el descuento del header tienen que ser
    // las MISMAS en los tres caminos (mismas ventanas, mismo remanente).
    const scopedIntra = view.intraBacheWindows?.get(memberId)?.get(DAY) ?? []
    assert.deepEqual(
      perMember.intraBacheWindows.get(memberId)?.get(DAY) ?? [],
      scopedIntra,
      "el on-demand y la vista scoped listan las mismas ventanas intra",
    )
    assert.deepEqual(
      perRange.intraBacheWindows.get(memberId)?.get(DAY) ?? [],
      scopedIntra,
      "el bulk de rango y la vista scoped listan las mismas ventanas intra",
    )
  })
})

describe("M por tarea en las dos timelines unificadas (no el default 180)", () => {
  // D = 1800 s: con M=600 el remanente intra es 1200; con el default 180 sería
  // 1620. Un único gap en el stream canónico discrimina las dos vías.
  const WINDOW: Span[] = [{ from: "10:00:00", to: "10:30:00" }]

  it("sheet-range-report propaga `maxToleranceSeconds` del source", () => {
    const source: SheetReportSource = {
      taskId: "task-range",
      taskTitle: "Planilla",
      maxToleranceSeconds: 600,
      members: [{ memberId: "m-1", memberName: "Ana" }],
      doneByMemberDate: new Map([["m-1", new Map([[DAY, 1]])]]),
      elapsedByMemberDate: new Map(),
      ultimaByMemberDate: new Map(),
      windowsByMemberDate: new Map([
        ["m-1", new Map([[DAY, [{ start: `${DAY} ${WINDOW[0]!.from}`, end: `${DAY} ${WINDOW[0]!.to}` }]]])],
      ]),
      bachesByMemberDate: new Map(),
      excessByMemberDate: new Map(),
      windowJustified: new Map(),
      excessJustified: new Map(),
      holidays: new Map(),
      desde: DAY,
      hasta: DAY,
    }
    const report = buildSheetRangeReport(source)
    const timeline = report.days[0]!.timelines["m-1"]!
    assert.deepEqual(timeline.gaps.map((gap) => gap.seconds), [1200])
  })

  it("getLiveCellStatusUnified joinea `tasks.max_gap_tolerance_seconds`", async () => {
    await seedUser()
    const memberId = await seedMember("Ana")
    await seedTask(memberId, WINDOW, "Tarea M600", 600)

    const status = await getLiveCellStatusUnified("M6", DAY, Date.UTC(2026, 8, 30, 18, 0, 0))
    const member = status.members.find((m) => m.memberId === memberId)
    assert.ok(member?.timeline, "el miembro tiene timeline")
    assert.deepEqual(member!.timeline!.gaps.map((gap) => gap.seconds), [1200], "M=600, no el default 180")
  })
})
