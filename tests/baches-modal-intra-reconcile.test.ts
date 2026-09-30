/**
 * Modal ↔ header reconcile for the INTRA bache (baches-overtime-in-tarea
 * 2026-09-30, fix 2026-09-30). DB-backed (temp-file libsql, `tests/helpers/db`).
 *
 * Defecto reproducido en datos reales (snapshot `data/tracker.db`, M6
 * 2026-09-30): el header de la persona listaba "1 h 44 min libres · 1 pausa (0
 * excesos · 1 bache)" y el modal `Baches · <persona> · <tarea>` listaba SOLO el
 * bucket de exceso (2′): la ventana intra-bache de 1 h 44 NO aparecía.
 * Causa raíz: `getBacheWindowsCore` (path planilla) construía las ventanas SOLO
 * con `buildGapDetails` (huecos INTER); el remanente intra `net − M` viajaba al
 * header (`pauseTotals`), a la timeline unificada (gap `kind: "self"`) y a los
 * buckets de exceso, pero nunca a la lista de ventanas del modal.
 *
 * Invariante fijada acá (segundos exactos, la misma fuente que el header):
 *   Σ ventanas del modal + Σ buckets de exceso == header.seconds
 *   Σ ventanas (>= 10 min)                    == header.bacheSeconds
 *   Σ buckets                                 == header.excessNetSeconds
 * y el MISMO cierre por la timeline unificada (`buildUnifiedDayTimeline` +
 * `timelinePauseReconcile`), que ahora aplica el piso de tolerancia con
 * `alreadyNetted` para el remanente intra (un cortito de 120 s con M=180 es una
 * pausa contada, no un micro ignorado).
 *
 * Dos perfiles:
 * - Miembro CON intra-bache (fila de 30 min con M=180 → remanente 1620 s) + un
 *   cortito intra (fila de 5 min → remanente 120 s).
 * - Miembro SOLO con cortitos intra (remanentes 540 s y 420 s): sin ventanas de
 *   bache, todo el término del header vive en los buckets.
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { buildUnifiedDayTimeline, type DayTimeline } from "@/lib/domain/seguimiento"
import { formatBacheMinutes } from "@/lib/domain/baches"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import {
  buildTaskWindows,
  getTaskSheetView,
  invalidateTaskSheetDerivedCache,
  type TaskSheetView,
} from "@/lib/services/task-sheets"
import { insertSheetRows, listAllSheetRows, replaceTaskSheetMembers } from "@/lib/db/repos/task-sheets"
import { timelinePauseReconcile } from "@/components/feature/seguimiento/member-timeline"
import { excessBucketFormKey, groupTimelineGapsByExcessBucket } from "@/components/feature/baches/excess-by-period"
import { resetDb, testDb } from "./helpers/db"

const DAY = "2026-09-30"
/** M del modelo (M6). */
const M = 180
const viewer = { id: "user-pm", role: "pm" as const }

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedPm(): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, 'pm', 'hash', 'pm', ?)",
    args: [viewer.id, new Date().toISOString()],
  })
}

type Span = { from: string; to: string }

let seq = 0

async function seedTask(memberId: string, spans: Span[]): Promise<string> {
  seq += 1
  const task = await insertTask(viewer.id, {
    title: `M6 ${seq}`,
    sheetUrl: `https://docs.google.com/spreadsheets/d/intra-reconcile-${seq}/edit?gid=0`,
    maxGapToleranceSeconds: M,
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

/** Header de planilla del día (fuente ÚNICA del modal: `pauseTotals`). */
async function header(taskId: string, memberId: string) {
  invalidateTaskSheetDerivedCache(taskId)
  const view: TaskSheetView = await getTaskSheetView(viewer, taskId, null, { desde: DAY, hasta: DAY })
  return view.pauseTotals?.get(memberId)?.get(DAY) ?? null
}

/** Timeline unificada del miembro con las ventanas dedupedas del server. */
async function timelineOf(taskId: string, memberId: string): Promise<DayTimeline> {
  const rows = (await listAllSheetRows(taskId)).filter((row) => row.memberId === memberId)
  const windows = buildTaskWindows(rows).get(memberId)?.get(DAY) ?? []
  return buildUnifiedDayTimeline({
    sheetTasks: [{ taskId, taskTitle: "M6", windows, maxToleranceSeconds: M }],
  })
}

function sumBucketSeconds(buckets: ReadonlyArray<{ seconds: number }>): number {
  return buckets.reduce((sum, bucket) => sum + bucket.seconds, 0)
}

describe("miembro CON intra-bache: el modal lista la ventana del remanente", () => {
  /**
   * Aritmética (M = 180):
   * - Fila 09:00→09:30 (1800 s netos) → remanente 1800 − 180 = 1620 s (bache).
   * - Fila 09:31→09:36 (300 s netos) → remanente 300 − 180 = 120 s (cortito,
   *   por debajo de la tolerancia M: prueba el `alreadyNetted` del header).
   * - Hueco inter 09:30→09:31 = 60 s (< M): transición normal, no aporta.
   * Header: bache 1620 + exceso 120 → 1740 s = 29 min libres · 2 pausas.
   */
  const SPANS: Span[] = [
    { from: "09:00:00", to: "09:30:00" },
    { from: "09:31:00", to: "09:36:00" },
  ]

  it("header: 1620 bache + 120 cortito (el remanente sub-M NO se re-filtra)", async () => {
    await seedPm()
    const memberId = (await insertMember(viewer.id, { name: "Ana", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })).id
    const taskId = await seedTask(memberId, SPANS)

    const totals = await header(taskId, memberId)
    assert.deepEqual(totals, {
      count: 2,
      excessCount: 1,
      bacheCount: 1,
      seconds: 1740,
      bacheSeconds: 1620,
      excessNetSeconds: 120,
      offPeriodSeconds: 0,
    })
  })

  it("el modal lista la ventana intra con sus segundos (remanente) y el cierre suma el header", async () => {
    await seedPm()
    const memberId = (await insertMember(viewer.id, { name: "Ana", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })).id
    const taskId = await seedTask(memberId, SPANS)

    const totals = await header(taskId, memberId)
    assert.ok(totals, "el header del día existe")

    const result = await getBacheWindowsCore(taskId, memberId, DAY, DAY, null)
    assert.ok(result.ok)
    const { windows, excess, switches } = result.data

    // La ventana que faltaba: span de la fila, segundos = remanente, origen self.
    assert.equal(windows.length, 1, "una sola ventana: el intra-bache")
    assert.deepEqual(
      { date: windows[0]!.date, from: windows[0]!.from, to: windows[0]!.to, seconds: windows[0]!.minutes * 60, kind: windows[0]!.kind },
      { date: DAY, from: "09:00", to: "09:30", seconds: 1620, kind: "self" },
    )
    assert.equal(windows[0]!.minutes, 27, "bacheMinutes(1620) = 27′")
    assert.deepEqual(switches, [], "sin cambios de iniciativa")
    assert.equal(result.data.totalMinutes, 27)

    // Invariante de cierre: ventanas + buckets == header, en segundos exactos.
    assert.equal(sumBucketSeconds(excess), 120, "bucket de mañana = el cortito")
    assert.equal(
      // El modal no expone los segundos de la ventana: se reconstruyen de sus
      // minutos canónicos (`bacheMinutes`) — 1620 s → 27′ → 1620 s.
      windows[0]!.minutes * 60 + sumBucketSeconds(excess),
      totals!.seconds,
      "Σ ventanas + Σ exceso == header.seconds",
    )
    assert.equal(windows[0]!.minutes * 60, totals!.bacheSeconds, "Σ ventanas == header.bacheSeconds")
    assert.equal(sumBucketSeconds(excess), totals!.excessNetSeconds, "Σ buckets == header.excessNetSeconds")
    assert.equal(formatBacheMinutes(totals!.seconds), "29 min", "el header lee 29 min (1740 s)")
  })

  it("la timeline unificada cierra con el MISMO header (audit de cortitos incluido)", async () => {
    await seedPm()
    const memberId = (await insertMember(viewer.id, { name: "Ana", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })).id
    const taskId = await seedTask(memberId, SPANS)

    const totals = await header(taskId, memberId)
    const timeline = await timelineOf(taskId, memberId)
    const r = timelinePauseReconcile(timeline, M)

    assert.deepEqual(r.counted, totals, "timeline == header (incluye el remanente sub-M como exceso)")
    // El audit del modal (Ver cortitos) lista el mismo aporte del bucket.
    const audit = groupTimelineGapsByExcessBucket(timeline.gaps, DAY, M)
    const rows = audit.get(excessBucketFormKey(DAY, "morning")) ?? []
    assert.equal(rows.length, 1, "el cortito intra se audita como Mañana")
    assert.equal(rows.reduce((sum, gap) => sum + gap.excessSeconds, 0), totals!.excessNetSeconds)
  })
})

describe("miembro SOLO con cortitos intra: nada se pierde ni se duplica", () => {
  /**
   * Aritmética (M = 180):
   * - Fila 10:00→10:12 (720 s netos) → remanente 540 s (cortito).
   * - Fila 10:13→10:23 (600 s netos) → remanente 420 s (cortito).
   * - Hueco inter 10:12→10:13 = 60 s (< M): transición normal, no aporta.
   * - Ningún remanente ≥ 600 → 0 baches.
   * Header: exceso 960 s = 16 min · 2 pausas.
   */
  const SPANS: Span[] = [
    { from: "10:00:00", to: "10:12:00" },
    { from: "10:13:00", to: "10:23:00" },
  ]

  it("header: 0 baches y 960 s de exceso", async () => {
    await seedPm()
    const memberId = (await insertMember(viewer.id, { name: "Bea", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })).id
    const taskId = await seedTask(memberId, SPANS)

    const totals = await header(taskId, memberId)
    assert.deepEqual(totals, {
      count: 2,
      excessCount: 2,
      bacheCount: 0,
      seconds: 960,
      bacheSeconds: 0,
      excessNetSeconds: 960,
      offPeriodSeconds: 0,
    })
  })

  it("el modal NO inventa ventanas y su bucket cierra con el header", async () => {
    await seedPm()
    const memberId = (await insertMember(viewer.id, { name: "Bea", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })).id
    const taskId = await seedTask(memberId, SPANS)

    const totals = await header(taskId, memberId)
    const result = await getBacheWindowsCore(taskId, memberId, DAY, DAY, null)
    assert.ok(result.ok)
    assert.deepEqual(result.data.windows, [], "ningún remanente llega a 10 min → sin ventanas")
    assert.equal(result.data.switches.length, 0)
    assert.equal(sumBucketSeconds(result.data.excess), 960)
    assert.equal(
      0 + sumBucketSeconds(result.data.excess),
      totals!.seconds,
      "Σ ventanas (0) + Σ exceso == header.seconds",
    )
    assert.equal(formatBacheMinutes(totals!.seconds), "16 min")
  })

  it("la timeline unificada cierra con el MISMO header (los dos cortitos)", async () => {
    await seedPm()
    const memberId = (await insertMember(viewer.id, { name: "Bea", role: "", displayColor: "#0a84ff", status: "active", joinedAt: "2026-01-01" })).id
    const taskId = await seedTask(memberId, SPANS)

    const totals = await header(taskId, memberId)
    const timeline = await timelineOf(taskId, memberId)
    const r = timelinePauseReconcile(timeline, M)

    assert.deepEqual(r.counted, totals, "timeline == header para el día solo-cortitos")
    const rows = groupTimelineGapsByExcessBucket(timeline.gaps, DAY, M).get(excessBucketFormKey(DAY, "morning")) ?? []
    assert.deepEqual(
      rows.map((gap) => gap.excessSeconds).sort((a, b) => a - b),
      [420, 540],
      "el audit lista los DOS cortitos, uno por fila",
    )
  })
})
