/**
 * Vista de exceso por período + promedios por iniciativa (rework-baches Fase 7,
 * T7.1–T7.3).
 *
 * Reglas cubiertas:
 * - T7.1: el día de exceso se lista y agrupa por período (helpers puros de la
 *   vista), y el neto ya lo descuenta la agregación.
 * - T7.2: el diálogo EXPONE las filas activas del bucket con su id y `canVoid`
 *   (ambas fuentes); justificar con el slider y anular por id cierra el ciclo.
 * - T7.3: promedios por iniciativa/usuario leídos de filas persistidas, con
 *   ancla de drill-down; degradación segura sin métricas (M3.3).
 * - WU2 (seguimiento-baches-consistency, delta bache-excess-view): `taskDays` y
 *   la sección "Exceso por período" viven UNA vez en
 *   `components/feature/baches/excess-by-period.tsx`; el render del bloque es
 *   idéntico al que tenía `baches-view.tsx` y sirve a /members/baches y al
 *   detalle de /seguimiento.
 *
 * Harness: BD temporal (mismo patrón que tests/baches-excess-justify.test.ts).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"
import { createRequire } from "node:module"
import { createElement, type ComponentType } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Client } from "@libsql/client"

import { getBacheWindowsCore } from "@/lib/actions/pm-dashboard-core"
import { createGapJustificationCore, voidGapJustificationCore } from "@/lib/actions/gap-justifications-core"
import { defaultExcessJustifyMinutes, excessBucketFormKey } from "@/components/feature/pm-dashboard/detail-dialogs"
import {
  collectInitiativeTasks,
  getBachesInitiativeMetrics,
  initiativeKeyOfTask,
} from "@/lib/services/baches-metrics"
import { replaceInitiativeUserMetrics } from "@/lib/db/repos/initiative-metrics"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import { insertMember } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { insertSheetRows } from "@/lib/db/repos/task-sheets"
import type { BacheCelulaGroup } from "@/lib/services/baches-overview"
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

const hm = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}:00`

/** 11 tareas de 1 min cada 10 min desde 09:15 → 10 huecos de 9 min → bucket 60 (tope). */
function canonicalMorningRows(memberId: string) {
  return Array.from({ length: 11 }, (_, index) => {
    const startMin = 9 * 60 + 15 + index * 10
    return {
      memberId,
      date: DATE,
      result: "done" as const,
      timestampStart: `${DATE} ${hm(startMin)}`,
      timestampEnd: `${DATE} ${hm(startMin + 1)}`,
      elapsedSeconds: 60,
      sortOrder: index + 1,
    }
  })
}

// ---------------------------------------------------------------------------
// Helpers puros de la vista / del diálogo (T7.1/T7.2)
// ---------------------------------------------------------------------------

describe("vista — helpers puros (T7.1)", () => {
  const req = createRequire(import.meta.url)
  const { taskDays } = req("../components/feature/baches/excess-by-period.tsx") as {
    taskDays: (task: {
      taskId: string
      taskTitle: string
      baches: unknown[]
      switches: unknown[]
      excessByPeriod?: Array<{ date: string; period: "morning" | "afternoon"; seconds: number }>
    }) => Array<{ date: string; baches: unknown[]; switches: unknown[]; excess: Array<{ period: string }> }>
  }

  it("un día con SOLO exceso se lista con su detalle por período", () => {
    const days = taskDays({
      taskId: "t1",
      taskTitle: "Tarea",
      baches: [],
      switches: [],
      excessByPeriod: [
        { date: DATE, period: "morning", seconds: 720 },
        { date: DATE, period: "afternoon", seconds: 300 },
      ],
    })
    assert.equal(days.length, 1)
    assert.equal(days[0]!.baches.length, 0)
    assert.equal(days[0]!.excess.length, 2)
    assert.deepEqual(
      days[0]!.excess.map((bucket) => bucket.period),
      ["morning", "afternoon"],
    )
  })

  it("sin baches, cambios ni exceso no hay días que renderizar", () => {
    assert.deepEqual(taskDays({ taskId: "t1", taskTitle: "T", baches: [], switches: [], excessByPeriod: [] }), [])
  })
})

// ---------------------------------------------------------------------------
// Componente compartido `ExcessByPeriod` (WU2 / delta bache-excess-view)
// ---------------------------------------------------------------------------

describe("componente compartido — ExcessByPeriod (WU2)", () => {
  const req = createRequire(import.meta.url)
  const mod = req("../components/feature/baches/excess-by-period.tsx") as {
    ExcessByPeriod: ComponentType<{
      excess: ReadonlyArray<{ period: "morning" | "afternoon"; seconds: number }>
    }>
    taskDays: (task: {
      taskId: string
      taskTitle: string
      baches: unknown[]
      switches: unknown[]
      excessByPeriod?: Array<{ date: string; period: "morning" | "afternoon"; seconds: number }>
    }) => Array<{ excess: Array<{ period: "morning" | "afternoon"; seconds: number }> }>
  }

  const render = (excess: ReadonlyArray<{ period: "morning" | "afternoon"; seconds: number }>): string =>
    renderToStaticMarkup(createElement(mod.ExcessByPeriod, { excess }))

  it("sin exceso no renderiza nada (guard dentro del componente)", () => {
    assert.equal(render([]), "")
  })

  it("renderiza la sección con label canónico, minutos y segundos crudos", () => {
    const html = render([{ period: "morning", seconds: 3600 }])
    assert.match(html, /Exceso por período/)
    assert.match(html, /Mañana \(09:15–13:00\)/)
    // Tope 1 h → "1 h · 3600 s" (formatBacheMinutes, round; nunca formatDuration).
    assert.match(html, /1 h · 3600 s/)
    assert.doesNotMatch(html, /1 h 0 min/)
  })

  it("un bucket chico usa minutos canónicos (round), no floor", () => {
    const html = render([{ period: "afternoon", seconds: 720 }])
    assert.match(html, /Tarde \(14:00–17:00\)/)
    assert.match(html, /12 min · 720 s/)
  })

  it("conserva tokens/dark mode y el orden de períodos del input", () => {
    const html = render([
      { period: "afternoon", seconds: 300 },
      { period: "morning", seconds: 600 },
    ])
    // Tokens intactos tras la extracción (render idéntico al bloque previo).
    assert.match(html, /border-amber-500\/20/)
    assert.match(html, /bg-amber-500\/5/)
    assert.match(html, /dark:text-amber-400/)
    assert.match(html, /uppercase/)
    // El orden lo manda el input, no un reordenamiento del componente.
    assert.ok(html.indexOf("14:00–17:00") < html.indexOf("09:15–13:00"))
  })

  it("acepta el bucket del diálogo (superset con campos extra) sin cambiar el render", () => {
    // WU3 pasa `result.data.excess` (pendingMinutes/justifications/canVoid…):
    // el tipado estructural mínimo del slice deja pasar el objeto tal cual.
    const dialogBucket = {
      period: "morning" as const,
      seconds: 900,
      pendingMinutes: 15,
      canJustify: true,
      canVoid: false,
      justifications: [{ id: "j1", minutes: 5 }],
    }
    const html = render([dialogBucket])
    assert.match(html, /15 min · 900 s/)
    // Los campos extra NO se filtran al markup (solo período/segundos).
    assert.doesNotMatch(html, /pendingMinutes|justifications/)
  })

  it("compone con taskDays: el día de solo-exceso se pinta igual que el bloque", () => {
    const days = mod.taskDays({
      taskId: "t1",
      taskTitle: "Tarea",
      baches: [],
      switches: [],
      excessByPeriod: [{ date: DATE, period: "morning", seconds: 600 }],
    })
    assert.equal(days.length, 1)
    assert.equal(render(days[0]!.excess), render([{ period: "morning", seconds: 600 }]))
  })
})

describe("diálogo — helpers puros del exceso (T7.2)", () => {
  it("clave del form namespace `excess-` y default al resto pendiente", () => {
    assert.equal(excessBucketFormKey(DATE, "morning"), `excess-${DATE}-morning`)
    assert.equal(excessBucketFormKey(DATE, "afternoon"), `excess-${DATE}-afternoon`)
    assert.equal(defaultExcessJustifyMinutes({ pendingMinutes: 45 }), 45)
    // Pendiente 0 (total) → cae a 1 para no romper el slider (el botón no aparece).
    assert.equal(defaultExcessJustifyMinutes({ pendingMinutes: 0 }), 1)
  })
})

// ---------------------------------------------------------------------------
// Promedios por iniciativa (T7.3)
// ---------------------------------------------------------------------------

describe("promedios por iniciativa (T7.3)", () => {
  it("initiativeKeyOfTask mapea planilla y plataforma", () => {
    assert.equal(initiativeKeyOfTask("task-1"), sheetInitiativeKey("task-1"))
    assert.equal(initiativeKeyOfTask("supabase:s1"), "s1")
  })

  it("collectInitiativeTasks dedupe por taskId entre células", () => {
    const groups = [
      {
        celula: "Alfa",
        persons: [{ tasks: [{ taskId: "t1", taskTitle: "Uno" }, { taskId: "t2", taskTitle: "Dos" }] }],
      },
      { celula: "Beta", persons: [{ tasks: [{ taskId: "t1", taskTitle: "Uno" }] }] },
    ] as unknown as BacheCelulaGroup[]
    assert.deepEqual(collectInitiativeTasks(groups), [
      { taskId: "t1", taskTitle: "Uno" },
      { taskId: "t2", taskTitle: "Dos" },
    ])
  })

  it("sin métricas persistidas degrada a [] (M3.3)", async () => {
    assert.deepEqual(await getBachesInitiativeMetrics([]), [])
    assert.deepEqual(await getBachesInitiativeMetrics([{ taskId: "t1", taskTitle: "T" }]), [])
  })

  it("resuelve promedios de planilla con nombre y ancla member del drill-down", async () => {
    await seedSupervisor()
    const member = await insertMember(SUP, {
      name: "Ana Vista",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask(SUP, { title: "Planilla Vista", maxGapToleranceSeconds: 60 })
    await replaceInitiativeUserMetrics(sheetInitiativeKey(task.id), [
      {
        userKey: member.id,
        source: "sheet",
        tasksDone: 3,
        sumTaskSeconds: 900,
        avgTaskSeconds: 300,
        bacheSeconds: 600,
        bacheDays: 1,
        avgBacheSeconds: 600,
      },
    ])

    const groups = await getBachesInitiativeMetrics([{ taskId: task.id, taskTitle: task.title }])
    assert.equal(groups.length, 1)
    assert.equal(groups[0]!.source, "sheet")
    assert.equal(groups[0]!.taskId, task.id)
    assert.equal(groups[0]!.users.length, 1)
    assert.equal(groups[0]!.users[0]!.displayName, "Ana Vista")
    assert.equal(groups[0]!.users[0]!.memberId, member.id)
    // El ancla de la persona viene del roster (auto-link por canonical); si el
    // member no está vinculado, es null.
    assert.equal(groups[0]!.users[0]!.personId, member.personId)
    assert.equal(groups[0]!.users[0]!.tasksDone, 3)
    assert.equal(groups[0]!.users[0]!.avgTaskSeconds, 300)
  })

  it("plataforma sin match de persona no rompe (personId null, display = userKey)", async () => {
    await replaceInitiativeUserMetrics("s1", [
      {
        userKey: "juan.munoz",
        source: "supabase",
        tasksDone: 2,
        sumTaskSeconds: 600,
        avgTaskSeconds: 300,
        bacheSeconds: 0,
        bacheDays: 0,
        avgBacheSeconds: 0,
      },
    ])
    const groups = await getBachesInitiativeMetrics([{ taskId: "supabase:s1", taskTitle: "Init" }])
    assert.equal(groups.length, 1)
    assert.equal(groups[0]!.source, "supabase")
    assert.equal(groups[0]!.users[0]!.displayName, "juan.munoz")
    assert.equal(groups[0]!.users[0]!.memberId, "")
    assert.equal(groups[0]!.users[0]!.personId, null)
  })
})

// ---------------------------------------------------------------------------
// Exceso: ids expuestos + round-trip del slider (T7.1/T7.2)
// ---------------------------------------------------------------------------

describe("exceso: ids expuestos + round-trip del slider (T7.1/T7.2)", () => {
  async function seedCanonical(): Promise<{ taskId: string; memberId: string }> {
    await seedSupervisor()
    const member = await insertMember(SUP, {
      name: "Ana Exceso",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask(SUP, { title: "Planilla Exceso", maxGapToleranceSeconds: 60 })
    await insertSheetRows(task.id, canonicalMorningRows(member.id))
    return { taskId: task.id, memberId: member.id }
  }

  it("justificar con el slider y anular por el id expuesto cierra el ciclo", async () => {
    const { taskId, memberId } = await seedCanonical()

    const before = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(before.ok, true)
    if (!before.ok) return
    assert.equal(before.data.excess.length, 1)
    const bucket = before.data.excess[0]!
    assert.equal(bucket.period, "morning")
    // 10 huecos de 9 min a tolerancia 60 s → 80 min raw, capado a 1 h.
    assert.equal(bucket.seconds, 3600)
    assert.equal(bucket.pendingMinutes, 60)
    assert.equal(bucket.canJustify, true)
    assert.deepEqual(bucket.justifications, [])

    const created = await createGapJustificationCore(SUP, {
      taskId,
      memberId,
      gapDate: DATE,
      minutes: 30,
      motive: "micro-pausas de coordinación",
      anchorKind: "excess",
      excessPeriod: "morning",
    })
    assert.equal(created.ok, true)
    if (!created.ok) return

    const after = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(after.ok, true)
    if (!after.ok) return
    const b2 = after.data.excess[0]!
    assert.equal(b2.justifiedMinutes, 30)
    assert.equal(b2.pendingMinutes, 30)
    assert.equal(b2.canJustify, true)
    assert.equal(b2.canVoid, true)
    // La fila activa viaja con su id — sin esto la anulación desde el slider
    // no es usable (pendiente reportado por Fase 5/6.5).
    assert.equal(b2.justifications.length, 1)
    assert.equal(b2.justifications[0]!.id, created.data.id)
    assert.equal(b2.justifications[0]!.minutes, 30)
    assert.equal(b2.justifications[0]!.authorUserId, SUP)
    assert.equal(b2.justifications[0]!.motive, "micro-pausas de coordinación")

    const voided = await voidGapJustificationCore(SUP, b2.justifications[0]!.id)
    assert.equal(voided.ok, true)

    const restored = await getBacheWindowsCore(taskId, memberId, DATE, DATE, VIEWER)
    assert.equal(restored.ok, true)
    if (!restored.ok) return
    assert.equal(restored.data.excess[0]!.pendingMinutes, 60)
    assert.deepEqual(restored.data.excess[0]!.justifications, [])
    assert.equal(restored.data.excess[0]!.canVoid, false)
  })
})
