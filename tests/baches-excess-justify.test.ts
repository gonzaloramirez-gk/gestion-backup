/**
 * Justificación del exceso por período (rework-baches Fase 5, T5.1–T5.3).
 *
 * Reglas cubiertas:
 * - R7.1: la fila de exceso ancla por columnas propias (fecha + período), no
 *   por una ventana sintética; no colisiona con el espacio de claves de bache.
 * - R7.2: reusa el flujo del slider (motivo/link, inmutabilidad y void).
 * - R7.3: clamp O2 — el tope del bucket limita lo justificable (`min(pedido,
 *   bucket)`); el pendiente nunca queda negativo.
 * - R7.4/R6.2: el exceso justificado baja el neto y NO altera el bache.
 * - Independencia bache ↔ exceso (anular uno no cambia el otro).
 * - No regresión: las justificaciones de ventana siguen funcionando.
 *
 * Harness: BD temporal (mismo patrón que tests/pm-dashboard-baches.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createGapJustificationCore, voidGapJustificationCore } from "@/lib/actions/gap-justifications-core"
import {
  createJustification,
  gapExcessJustificationKey,
  getActiveExcessForRange,
  getActiveForRange,
  listActiveExcessForTaskMember,
} from "@/lib/db/repos/gap-justifications"
import { clampedExcessJustificationSeconds } from "@/lib/domain/baches"
import { getSupervisorBachesOverview } from "@/lib/services/baches-overview"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

const DATE = "2026-08-25"
const SUP = "user-sup"
const VIEWER = { userId: SUP, role: "supervisor" }

async function seedSupervisor(id: string = SUP, celula: string | null = "Alfa"): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, id, "hash", celula, new Date().toISOString()],
  })
}

async function seedTaskWithMember(
  maxGapToleranceSeconds = 60,
): Promise<{ memberId: string; taskId: string }> {
  const member = await insertMember(SUP, {
    name: "Ana Exceso",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  const task = await insertTask(SUP, { title: "Planilla Exceso", maxGapToleranceSeconds })
  return { memberId: member.id, taskId: task.id }
}

async function seedRows(
  taskId: string,
  memberId: string,
  rows: Array<{ start: string; end: string }>,
): Promise<void> {
  await insertSheetRows(
    taskId,
    rows.map((row, index) => ({
      memberId,
      date: DATE,
      result: "done",
      timestampStart: `${DATE} ${row.start}`,
      timestampEnd: `${DATE} ${row.end}`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    })),
  )
}

const hm = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`

/** 11 tareas de 1 min cada 10 min desde 09:15 → 10 huecos de 9 min → bucket 60 (tope). */
function canonicalMorningRows(): Array<{ start: string; end: string }> {
  return Array.from({ length: 11 }, (_, index) => {
    const startMin = 9 * 60 + 15 + index * 10
    return { start: hm(startMin), end: hm(startMin + 1) }
  })
}

// ---------------------------------------------------------------------------
// Repo (T5.1)
// ---------------------------------------------------------------------------

describe("repo — anclaje propio del exceso (083, R7.1)", () => {
  it("create guarda fecha + período en columnas propias y no colisiona con las ventanas", async () => {
    await seedSupervisor()
    const created = await createJustification({
      taskId: "task-a",
      memberId: "member-a",
      gapDate: DATE,
      minutes: 30,
      motive: "corte de luz",
      authorUserId: SUP,
      anchorKind: "excess",
      excessPeriod: "morning",
    })

    assert.equal(created.anchorKind, "excess")
    assert.equal(created.excessDate, DATE)
    assert.equal(created.excessPeriod, "morning")
    assert.equal(created.gapDate, DATE)
    // Las columnas de ventana guardan los bordes del período (NOT NULL histórico).
    assert.equal(created.windowFrom, "09:15")
    assert.equal(created.windowTo, "13:00")
    // El espacio de claves de exceso lleva el marcador propio.
    assert.equal(
      gapExcessJustificationKey("task-a", "member-a", DATE, "morning"),
      `task-a|member-a|excess|${DATE}|morning`,
    )
    // Las lecturas de VENTANA no la traen; las de EXCESO sí.
    assert.equal((await getActiveForRange(DATE, DATE)).length, 0)
    const excess = await getActiveExcessForRange(DATE, DATE)
    assert.equal(excess.length, 1)
    assert.equal(excess[0].id, created.id)
    assert.equal((await listActiveExcessForTaskMember("task-a", "member-a", DATE, DATE)).length, 1)
  })

  it("período inválido se rechaza en español", async () => {
    await seedSupervisor()
    await assert.rejects(
      () =>
        createJustification({
          taskId: "task-a",
          memberId: "member-a",
          gapDate: DATE,
          minutes: 10,
          motive: "x",
          authorUserId: SUP,
          anchorKind: "excess",
        }),
      /período/i,
    )
  })
})

// ---------------------------------------------------------------------------
// Diálogo (T5.2): justificado / pendiente / canJustify reales
// ---------------------------------------------------------------------------

describe("diálogo — justificar exceso por período (R7)", () => {
  it("bucket 60 → justificar 30 → pendiente 30 y canJustify real", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    let result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.deepEqual(result.data.excess, [
      {
        date: DATE,
        period: "morning",
        seconds: 3600,
        justifiedMinutes: 0,
        pendingMinutes: 60,
        canJustify: true,
        // Fase 7: las filas activas viajan con su id para anular desde el slider.
        canVoid: false,
        justifications: [],
      },
    ])

    const created = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 30,
      motive: "corte de luz",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(created.ok, true)
    if (!created.ok) return
    assert.equal(created.data.anchorKind, "excess")

    result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess.length, 1)
    const bucket = result.data.excess[0]!
    assert.equal(bucket.date, DATE)
    assert.equal(bucket.period, "morning")
    assert.equal(bucket.seconds, 3600)
    assert.equal(bucket.justifiedMinutes, 30)
    assert.equal(bucket.pendingMinutes, 30)
    assert.equal(bucket.canJustify, true)
    // Fase 7: la fila activa viaja con su id (anulable desde el slider).
    assert.equal(bucket.canVoid, true)
    assert.equal(bucket.justifications.length, 1)
    assert.equal(bucket.justifications[0]!.id, created.data.id)
    assert.equal(bucket.justifications[0]!.minutes, 30)
  })

  it("PM (no supervisor) ve canJustify false (solo lectura)", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, {
      userId: SUP,
      role: "pm",
    })
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0].canJustify, false)
  })
})

// ---------------------------------------------------------------------------
// Clamp O2 (T5.3, R7.3)
// ---------------------------------------------------------------------------

describe("clamp O2 — el tope del bucket limita lo justificable (R7.3)", () => {
  it("clampedExcessJustificationSeconds = min(pedido, bucket) (puro)", () => {
    assert.equal(clampedExcessJustificationSeconds(30, 3600), 1800)
    assert.equal(clampedExcessJustificationSeconds(90, 3600), 3600)
    assert.equal(clampedExcessJustificationSeconds(10, 480), 480)
    assert.equal(clampedExcessJustificationSeconds(-5, 480), 0)
    assert.equal(clampedExcessJustificationSeconds(Number.NaN, 480), 0)
  })

  it("un pedido por encima del bucket se capea a `min(pedido, bucket)`", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const over = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 90,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(over.ok, true)
    if (!over.ok) return
    // El bucket es 60: se persiste 60, no 90.
    assert.equal(Number(over.data.minutes), 60)

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0].justifiedMinutes, 60)
    assert.equal(result.data.excess[0].pendingMinutes, 0, "el pendiente nunca queda negativo")
    assert.equal(result.data.excess[0].canJustify, false)
  })

  it("el remanente apilado se respeta: con 30 justificados, pedir 40 se rechaza", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const first = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 30,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(first.ok, true)

    const over = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 40,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(over.ok, false)
    if (over.ok) return
    assert.match(over.error, /30′ pendientes/)

    // El bucket sigue en 30 justificados (el rechazo no escribe).
    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0].justifiedMinutes, 30)
  })

  it("justificar el bucket completo cierra el período (rechazo posterior)", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const first = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 60,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(first.ok, true)

    const again = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 5,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(again.ok, false)
    if (again.ok) return
    assert.match(again.error, /totalmente justificado/)
  })
})

// ---------------------------------------------------------------------------
// Independencia bache ↔ exceso + inmutabilidad/void (R7.2, R7.4)
// ---------------------------------------------------------------------------

describe("exceso y bache son independientes (R7.4)", () => {
  it("anular el exceso no cambia el bache y viceversa", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember(180)
    // Bache de 12 min (09:05→09:17) + hueco de 9 min (09:20→09:29 = 540 s,
    // cortito completo: la tolerancia no se resta). M=180 evita el intra.
    await seedRows(taskId, memberId, [
      { start: "09:00:00", end: "09:05:00" },
      { start: "09:17:00", end: "09:20:00" },
      { start: "09:29:00", end: "09:32:00" },
    ])

    const bache = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      windowFrom: "09:05",
      windowTo: "09:17",
      minutes: 12,
      motive: "reunión no agendada",
    })
    assert.equal(bache.ok, true)
    if (!bache.ok) return
    const excess = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 5,
      motive: "espera",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(excess.ok, true)
    if (!excess.ok) return

    let result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows.length, 1)
    assert.equal(result.data.windows[0].justifiedMinutes, 12)
    // Fase 7: el bucket lleva sus filas activas (id) + canVoid del viewer.
    assert.equal(result.data.excess.length, 1)
    const excessBucket = result.data.excess[0]!
    assert.equal(excessBucket.date, DATE)
    assert.equal(excessBucket.period, "morning")
    assert.equal(excessBucket.seconds, 540)
    assert.equal(excessBucket.justifiedMinutes, 5)
    assert.equal(excessBucket.pendingMinutes, 4)
    assert.equal(excessBucket.canJustify, true)
    assert.equal(excessBucket.canVoid, true)
    assert.equal(excessBucket.justifications.length, 1)
    assert.equal(excessBucket.justifications[0]!.id, excess.data.id)
    assert.equal(excessBucket.justifications[0]!.minutes, 5)
    assert.equal(excessBucket.justifications[0]!.motive, "espera")
    assert.equal(excessBucket.justifications[0]!.authorUserId, SUP)

    // Anular el EXCESO: el bache queda intacto.
    const voidedExcess = await voidGapJustificationCore(SUP, excess.data.id)
    assert.equal(voidedExcess.ok, true)
    result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows[0].justifiedMinutes, 12, "el bache no cambia al anular el exceso")
    assert.equal(result.data.excess[0].justifiedMinutes, 0)
    assert.equal(result.data.excess[0].pendingMinutes, 9)

    // Anular el BACHE: el exceso queda en 0 (ya anulado antes), sin cruces.
    const voidedBache = await voidGapJustificationCore(SUP, bache.data.id)
    assert.equal(voidedBache.ok, true)
    result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows[0].justifiedMinutes, 0)
    assert.equal(result.data.excess[0].justifiedMinutes, 0)
  })

  it("void es inmutable: anular no borra y re-justificar es una fila NUEVA", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const first = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 30,
      motive: "primera",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(first.ok, true)
    if (!first.ok) return

    const voided = await voidGapJustificationCore(SUP, first.data.id)
    assert.equal(voided.ok, true)
    if (!voided.ok) return
    assert.equal(voided.data.status, "voided")

    let result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0].justifiedMinutes, 0, "la anulada no resta")

    const second = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 20,
      motive: "segunda",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(second.ok, true)
    if (!second.ok) return
    assert.notEqual(second.data.id, first.data.id, "re-justificar crea una fila nueva")

    result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.excess[0].justifiedMinutes, 20)
  })

  it("autor ajeno no puede anular el exceso (misma regla que la ventana)", async () => {
    await seedSupervisor()
    await seedSupervisor("user-otro", "Alfa")
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const created = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 30,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(created.ok, true)
    if (!created.ok) return

    const rejected = await voidGapJustificationCore("user-otro", created.data.id)
    assert.equal(rejected.ok, false)
    if (rejected.ok) return
    assert.match(rejected.error, /autor/)
  })
})

// ---------------------------------------------------------------------------
// No regresión: la justificación de VENTANA sigue funcionando
// ---------------------------------------------------------------------------

describe("no regresión — la justificación de ventana sigue funcionando", () => {
  it("una ventana justificada no se mezcla con el espacio de claves de exceso", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember(180)
    // M=180: las filas (≤ 5 min) no aportan intra; solo queda la ventana bache.
    await seedRows(taskId, memberId, [
      { start: "09:00:00", end: "09:05:00" },
      { start: "09:17:00", end: "09:20:00" },
    ])

    const bache = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      windowFrom: "09:05",
      windowTo: "09:17",
      minutes: 12,
      motive: "reunión",
    })
    assert.equal(bache.ok, true)
    if (!bache.ok) return
    assert.equal(bache.data.anchorKind, "window")
    assert.equal(bache.data.excessPeriod, null)

    // Sigue en las lecturas de ventana y NO en las de exceso.
    assert.equal((await getActiveForRange(DATE, DATE)).length, 1)
    assert.equal((await getActiveExcessForRange(DATE, DATE)).length, 0)

    const result = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(result.ok, true)
    if (!result.ok) return
    assert.equal(result.data.windows.length, 1)
    assert.equal(result.data.windows[0].justifiedMinutes, 12)
    assert.deepEqual(result.data.excess, [])
  })
})

// ---------------------------------------------------------------------------
// Overview: el exceso justificado baja el neto (R7.4/R6.2)
// ---------------------------------------------------------------------------

describe("overview — el exceso justificado baja el neto (R7.4/R6.2)", () => {
  it("bucket 60 justificado 30 → justifiedExcessSeconds 1800 y neto 1800", async () => {
    await seedSupervisor()
    const { memberId, taskId } = await seedTaskWithMember()
    await seedRows(taskId, memberId, canonicalMorningRows())

    const before = (await getSupervisorBachesOverview(SUP, DATE, DATE)).groups
    const entryBefore = before[0].persons[0].tasks.find((item) => item.taskId === taskId)
    assert.ok(entryBefore)
    assert.equal(entryBefore.excessSeconds, 3600)
    assert.equal(entryBefore.justifiedExcessSeconds, 0)
    assert.equal(entryBefore.netSeconds, 3600)

    const created = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 30,
      motive: "x",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(created.ok, true)

    const after = (await getSupervisorBachesOverview(SUP, DATE, DATE)).groups
    const entryAfter = after[0].persons[0].tasks.find((item) => item.taskId === taskId)
    assert.ok(entryAfter)
    assert.equal(entryAfter.totalSeconds, 3600, "el total sigue incluyendo lo justificado")
    assert.equal(entryAfter.excessSeconds, 3600)
    assert.equal(entryAfter.justifiedExcessSeconds, 1800)
    assert.equal(entryAfter.netSeconds, 1800, "neto = exceso pendiente (30 min)")
  })
})
