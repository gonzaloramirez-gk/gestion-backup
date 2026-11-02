/**
 * Stack-cap de justificaciones parciales (spec baches-partial-justify,
 * Phase 1 core 2026-09-21).
 *
 * Cubre: apilado 20+20/50 = 40 con 10 pendientes, rechazo 20+40 con el
 * mensaje de restantes (sin fila nueva), rechazo en ventana ya total,
 * propagación de `minutes` (core + ventana + mapa suma), void restaura
 * exacto con re-justify como fila nueva (inmutabilidad), clamp al neto en
 * ventana vacía y permisos sin cambios. Sin migración de BD.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import {
  createGapJustificationCore,
  listActiveGapJustificationsCore,
  voidGapJustificationCore,
} from "@/lib/actions/gap-justifications-core"
import { getActiveForRange } from "@/lib/db/repos/gap-justifications"
import { buildJustifiedMinutesMap, gapPaintState } from "@/lib/domain/gap-justification-keys"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import { resetDb, testDb } from "./helpers/db"

let db: Client

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedUser(id: string, username: string, role: "supervisor" | "pm", celula: string | null): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    args: [id, username, "hash", role, celula, new Date().toISOString()],
  })
}

/** Ventana única de 50′ netos (10:10 → 11:00, sin cruce de almuerzo). */
async function seedWindow(): Promise<{ taskId: string; memberId: string; date: string }> {
  await seedUser("user-sup", "sup", "supervisor", "M6")
  const member = await insertMember("user-sup", {
    name: "Ivan Gomez",
    role: "",
    displayColor: "#0a84ff",
    status: "active",
    joinedAt: "2026-01-01",
  })
  const task = await insertTask("user-sup", { title: "stack-cap" })
  const date = "2026-09-08"
  await insertSheetRows(task.id, [
    { memberId: member.id, date, result: "done", timestampStart: `${date} 10:00:00`, timestampEnd: `${date} 10:10:00`, elapsedSeconds: 60, sortOrder: 1 },
    { memberId: member.id, date, result: "done", timestampStart: `${date} 11:00:00`, timestampEnd: `${date} 11:10:00`, elapsedSeconds: 60, sortOrder: 2 },
  ])
  return { taskId: task.id, memberId: member.id, date }
}

const FROM = "10:10"
const TO = "11:00"
const NET = 50

describe("stack-cap core (sheets)", () => {
  it("20+20 en ventana 50′ apila 40 con 10 pendientes y resto accionable", async () => {
    const { taskId, memberId, date } = await seedWindow()

    const first = await createGapJustificationCore("user-sup", {
      taskId,
      memberId,
      gapDate: date,
      windowFrom: FROM,
      windowTo: TO,
      minutes: 20,
      motive: "Parcial 1",
    })
    assert.equal(first.ok, true)
    const second = await createGapJustificationCore("user-sup", {
      taskId,
      memberId,
      gapDate: date,
      windowFrom: FROM,
      windowTo: TO,
      minutes: 20,
      motive: "Parcial 2",
    })
    assert.equal(second.ok, true)

    const windows = await getBacheWindowsCore(taskId, memberId, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(windows.ok, true)
    if (!windows.ok) return
    assert.equal(windows.data.windows.length, 1)
    const window = windows.data.windows[0]
    assert.equal(window.minutes, NET)
    assert.equal(window.justifications.length, 2)
    assert.equal(window.justifiedMinutes, 40)
    assert.equal(window.pendingMinutes, 10)
    // Primaria = la más nueva, con sus minutos.
    assert.equal(window.justification?.minutes, 20)
    if (second.ok) assert.equal(window.justification?.id, second.data.id)
    // Parcial sigue accionable; el autor puede anular.
    assert.equal(window.canJustify, true)
    assert.equal(window.canVoid, true)
  })

  it("20+40 en ventana 50′ se rechaza con el mensaje de restantes (sin fila nueva)", async () => {
    const { taskId, memberId, date } = await seedWindow()
    const first = await createGapJustificationCore("user-sup", {
      taskId,
      memberId,
      gapDate: date,
      windowFrom: FROM,
      windowTo: TO,
      minutes: 20,
      motive: "Parcial 1",
    })
    assert.equal(first.ok, true)

    const rejected = await createGapJustificationCore("user-sup", {
      taskId,
      memberId,
      gapDate: date,
      windowFrom: FROM,
      windowTo: TO,
      minutes: 40,
      motive: "Exceso",
    })
    assert.equal(rejected.ok, false)
    if (rejected.ok) return
    assert.match(rejected.error, /Solo quedan 30′ pendientes/)
    // Sin efecto en BD: sigue una sola fila activa.
    assert.equal((await getActiveForRange(date, date)).length, 1)
  })

  it("ventana totalmente justificada rechaza nuevos parciales", async () => {
    const { taskId, memberId, date } = await seedWindow()
    assert.equal(
      (await createGapJustificationCore("user-sup", {
        taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P1",
      })).ok,
      true,
    )
    assert.equal(
      (await createGapJustificationCore("user-sup", {
        taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 30, motive: "P2",
      })).ok,
      true,
    )

    const windows = await getBacheWindowsCore(taskId, memberId, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(windows.ok, true)
    if (!windows.ok) return
    assert.equal(windows.data.windows[0].justifiedMinutes, 50)
    assert.equal(windows.data.windows[0].pendingMinutes, 0)
    assert.equal(windows.data.windows[0].canJustify, false)

    const rejected = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 1, motive: "De más",
    })
    assert.equal(rejected.ok, false)
    if (rejected.ok) return
    assert.match(rejected.error, /totalmente justificada/)
  })

  it("minutes se propaga por listActive + mapa suma por clave + paint state", async () => {
    const { taskId, memberId, date } = await seedWindow()
    await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P1",
    })
    await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P2",
    })

    const listed = await listActiveGapJustificationsCore("user-sup", taskId, memberId, date, date)
    assert.equal(listed.ok, true)
    if (!listed.ok) return
    assert.equal(listed.data.length, 2)
    for (const row of listed.data) assert.equal(row.minutes, 20)

    const sums = buildJustifiedMinutesMap(listed.data)
    assert.equal(sums.get(`${date}|${FROM}|${TO}`), 40)
    assert.equal(gapPaintState(40, NET), "partial")
    assert.equal(gapPaintState(50, NET), "full")
    assert.equal(gapPaintState(0, NET), "none")
  })

  it("void restaura exacto + re-justificar crea fila nueva (inmutabilidad)", async () => {
    const { taskId, memberId, date } = await seedWindow()
    const first = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P1",
    })
    assert.equal(first.ok, true)
    const second = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P2",
    })
    assert.equal(second.ok, true)
    if (!first.ok || !second.ok) return

    const voided = await voidGapJustificationCore("user-sup", first.data.id)
    assert.equal(voided.ok, true)

    const afterVoid = await getBacheWindowsCore(taskId, memberId, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(afterVoid.ok, true)
    if (!afterVoid.ok) return
    // Restaura exactamente sus 20′.
    assert.equal(afterVoid.data.windows[0].justifiedMinutes, 20)
    assert.equal(afterVoid.data.windows[0].pendingMinutes, 30)
    assert.equal(afterVoid.data.windows[0].voidedJustifications.length, 1)
    assert.equal(afterVoid.data.windows[0].voidedJustifications[0].id, first.data.id)

    // Re-justificar crea fila NUEVA (no revive la anulada).
    const third = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "P3",
    })
    assert.equal(third.ok, true)
    if (!third.ok) return
    assert.notEqual(third.data.id, first.data.id)

    const reopened = await getBacheWindowsCore(taskId, memberId, date, date, {
      userId: "user-sup",
      role: "supervisor",
    })
    assert.equal(reopened.ok, true)
    if (!reopened.ok) return
    assert.equal(reopened.data.windows[0].justifiedMinutes, 40)
    assert.equal(reopened.data.windows[0].justifications.length, 2)
    assert.equal(reopened.data.windows[0].voidedJustifications.length, 1)
  })

  it("pedido sobre el neto en ventana vacía se clampeea al neto; permisos intactos", async () => {
    const { taskId, memberId, date } = await seedWindow()
    await seedUser("user-pm", "pm", "pm", null)
    await seedUser("user-m9", "otro", "supervisor", "M9")

    // PM read-only; un supervisor de otra célula YA puede justificar
    // (2026-10-28): crea y anula sin dejar efecto, y el clamp de abajo corre limpio.
    const pmAttempt = await createGapJustificationCore("user-pm", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "PM",
    })
    assert.equal(pmAttempt.ok, false)
    const foreign = await createGapJustificationCore("user-m9", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 20, motive: "Ajeno",
    })
    assert.equal(foreign.ok, true)
    if (foreign.ok) {
      const voided = await voidGapJustificationCore("user-m9", foreign.data.id)
      assert.equal(voided.ok, true)
    }
    assert.equal((await getActiveForRange(date, date)).length, 0)

    // Clamp histórico al neto: 60 en ventana 50′ vacía registra 50.
    const clamped = await createGapJustificationCore("user-sup", {
      taskId, memberId, gapDate: date, windowFrom: FROM, windowTo: TO, minutes: 60, motive: "Neto",
    })
    assert.equal(clamped.ok, true)
    if (!clamped.ok) return
    assert.equal(clamped.data.minutes, 50)
  })
})
