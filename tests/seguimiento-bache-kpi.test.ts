/**
 * Promedios por iniciativa en /seguimiento (supervisor + PM) — WU4 (T8–T9) de
 * `seguimiento-baches-consistency`, 2026-09-24.
 *
 * Reglas cubiertas:
 * - R5 / C3 / D5: `BachesInitiativeMetrics` con `showEmpty` OPT-IN muestra un
 *   estado "sin datos" cuando no hay métricas persistidas; sin `showEmpty`
 *   (default) la sección sigue oculta — /members/baches intacto (R7).
 * - R5: con métricas persistidas la sección muestra los promedios y la paridad
 *   supervisor↔PM sale del componente COMPARTIDO (un solo cambio cubre ambos).
 * - T9: el taskId del activo se resuelve `supabase:<schema>` para plataforma y
 *   planilla MERGEADA, y el id de tarea para planilla pura.
 * - R8: 0 agregación al vuelo — las páginas leen filas persistidas para SOLO el
 *   activo (nunca el catálogo) y el componente no consulta la BD.
 *
 * Harness: node:test + BD temporal (mismo patrón que tests/baches-excess-view.test.ts).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { beforeEach, describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Client } from "@libsql/client"

import { BachesInitiativeMetrics } from "@/components/feature/baches/initiative-metrics"
import { insertMember, listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { insertTask } from "@/lib/db/repos/tasks"
import { replaceInitiativeUserMetrics } from "@/lib/db/repos/initiative-metrics"
import {
  getBachesInitiativeMetrics,
  initiativeKeyOfTask,
  initiativeMetricsTaskId,
} from "@/lib/services/baches-metrics"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import { formatBacheMinutes } from "@/lib/domain/baches"
import { resetDb, testDb } from "./helpers/db"

let db: Client

const SUP = "user-sup"
const DESDE = "2026-09-01"
const HASTA = "2026-09-01"

beforeEach(async () => {
  await resetDb()
  db = await testDb()
})

async function seedSupervisor(id: string = SUP): Promise<void> {
  await db.execute({
    sql: "INSERT INTO users (id, username, password_hash, role, celula, created_at) VALUES (?, ?, ?, 'supervisor', ?, ?)",
    args: [id, id, "hash", "Alfa", new Date().toISOString()],
  })
}

/** Render de la sección compartida (mismo componente que consumen ambos roles). */
function renderMetrics(groups: Parameters<typeof BachesInitiativeMetrics>[0]["groups"], showEmpty?: boolean): string {
  return renderToStaticMarkup(
    createElement(BachesInitiativeMetrics, { groups, desde: DESDE, hasta: HASTA, ...(showEmpty ? { showEmpty } : {}) }),
  )
}

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

describe("WU4 — taskId del activo (plataforma / planilla / mergeada)", () => {
  it("resuelve supabase:<schema> para plataforma y para la planilla mergeada; id de tarea para planilla", () => {
    // Plataforma pura.
    assert.equal(initiativeMetricsTaskId({ schemaId: "s1", taskId: null }), "supabase:s1")
    // Planilla pura (sin schema capturado).
    assert.equal(initiativeMetricsTaskId({ schemaId: null, taskId: "task-1" }), "task-1")
    // Planilla MERGEADA con un schema Supabase del mismo nombre: las métricas del
    // activo salen del schema (mismo scope que el reporte).
    assert.equal(initiativeMetricsTaskId({ schemaId: "s1", taskId: "task-1" }), "supabase:s1")
    // Sin iniciativa activa.
    assert.equal(initiativeMetricsTaskId({ schemaId: null, taskId: null }), "")
  })

  it("la clave persistida del taskId resuelto coincide con el repositorio de métricas", () => {
    assert.equal(initiativeKeyOfTask("supabase:s1"), "s1")
    assert.equal(initiativeKeyOfTask("task-1"), sheetInitiativeKey("task-1"))
  })
})

describe("WU4 — promedios del activo desde filas persistidas (R5/R8)", () => {
  it("planilla: lee la iniciativa del taskId con el roster reusado (0 queries extra) y resuelve ancla member", async () => {
    await seedSupervisor()
    const member = await insertMember(SUP, {
      name: "Ana Promedio",
      role: "",
      displayColor: "#0a84ff",
      status: "active",
      joinedAt: "2026-01-01",
    })
    const task = await insertTask(SUP, { title: "Planilla Promedio", maxGapToleranceSeconds: 60 })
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

    const roster = await listMembersGlobalWithPerson()
    const groups = await getBachesInitiativeMetrics([{ taskId: task.id, taskTitle: task.title }], roster)

    assert.equal(groups.length, 1)
    assert.equal(groups[0]!.taskId, task.id)
    assert.equal(groups[0]!.source, "sheet")
    assert.equal(groups[0]!.taskTitle, "Planilla Promedio")
    assert.equal(groups[0]!.users.length, 1)
    assert.equal(groups[0]!.users[0]!.displayName, "Ana Promedio")
    assert.equal(groups[0]!.users[0]!.memberId, member.id)
    assert.equal(groups[0]!.users[0]!.personId, member.personId)
    assert.equal(groups[0]!.users[0]!.tasksDone, 3)
    assert.equal(groups[0]!.users[0]!.avgTaskSeconds, 300)
  })

  it("plataforma: resuelve por supabase:<schema> sin match de persona (no rompe)", async () => {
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

    const groups = await getBachesInitiativeMetrics(
      [{ taskId: "supabase:s1", taskTitle: "Iniciativa Plataforma" }],
      await listMembersGlobalWithPerson(),
    )

    assert.equal(groups.length, 1)
    assert.equal(groups[0]!.taskId, "supabase:s1")
    assert.equal(groups[0]!.source, "supabase")
    assert.equal(groups[0]!.users[0]!.displayName, "juan.munoz")
    assert.equal(groups[0]!.users[0]!.memberId, "")
    assert.equal(groups[0]!.users[0]!.personId, null)
  })

  it("sin métricas persistidas degrada a [] (M3.3) y la vista queda en estado 'sin datos'", async () => {
    await seedSupervisor()
    const task = await insertTask(SUP, { title: "Sin Datos", maxGapToleranceSeconds: 60 })
    const roster = await listMembersGlobalWithPerson()

    assert.deepEqual(await getBachesInitiativeMetrics([{ taskId: task.id, taskTitle: task.title }], roster), [])
  })
})

describe("WU4 — showEmpty opt-in + paridad supervisor↔PM (R5/C3/D5)", () => {
  it("con métricas: la sección muestra promedios y NO el estado vacío", () => {
    const markup = renderMetrics(
      [
        {
          taskId: "task-1",
          taskTitle: "Planilla Visible",
          source: "sheet",
          users: [
            {
              userKey: "member-1",
              displayName: "Ana Visible",
              tasksDone: 3,
              avgTaskSeconds: 300,
              bacheSeconds: 600,
              avgBacheSeconds: 600,
              memberId: "member-1",
              personId: "ana-visible",
            },
          ],
        },
      ],
      true,
    )

    assert.match(markup, /Promedios por iniciativa/)
    assert.match(markup, /Planilla Visible/)
    assert.match(markup, /Ana Visible/)
    // Prom. tarea 300 s y Bache 600 s por el formato canónico (formatBacheMinutes).
    assert.ok(markup.includes(formatBacheMinutes(300)))
    assert.ok(markup.includes(formatBacheMinutes(600)))
    assert.ok(!markup.includes("Sin datos"))
  })

  it("métricas vacías + showEmpty=true: la sección SIGUE visible con 'sin datos'", () => {
    const markup = renderMetrics([], true)
    assert.match(markup, /Promedios por iniciativa/)
    assert.match(markup, /Sin datos/)
  })

  it("métricas vacías + default (showEmpty ausente): se oculta — /members/baches intacto (R7)", () => {
    assert.equal(renderMetrics([]), "")
  })

  it("paridad: supervisor y PM montan el MISMO componente con la prop del activo", () => {
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const source = readSource(page)
      assert.match(source, /BachesInitiativeMetrics/, `${page} debe montar el componente compartido`)
      assert.match(source, /showEmpty/, `${page} debe activar el estado "sin datos" (C3)`)
      assert.match(source, /initiativeMetricsTaskId\(/, `${page} debe resolver el taskId del activo`)
      assert.match(source, /getBachesInitiativeMetrics\(/, `${page} debe leer las métricas persistidas`)
    }
  })
})

describe("WU4 — 0 agregación al vuelo / sin queries de más (R8)", () => {
  it("las páginas piden SOLO el activo (nunca el catálogo) y no computan métricas en render", () => {
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const source = readSource(page)
      assert.ok(
        !source.includes("collectInitiativeTasks"),
        `${page} no debe recolectar el catálogo entero de iniciativas`,
      )
      assert.ok(
        !source.includes("refreshInitiativeMetrics") && !source.includes("computeSupabaseUserMetrics"),
        `${page} no debe computar métricas al vuelo`,
      )
    }
  })

  it("el componente compartido solo lee la prop `groups` (no consulta la BD)", () => {
    const source = readSource("components/feature/baches/initiative-metrics.tsx")
    assert.match(source, /showEmpty/)
    assert.ok(!source.includes("getBachesInitiativeMetrics"), "el componente no debe cargar métricas")
    assert.ok(
      !source.includes("listInitiativeUserMetrics") && !source.includes("initiative_user_metrics"),
      "el componente no debe tocar la tabla de métricas",
    )
  })
})

// ---------------------------------------------------------------------------
// WU5 — KPI doble + formato canónico de bache (C1/C4/R2)
// ---------------------------------------------------------------------------

describe("WU5 — KPI doble + formato canónico de bache (C1/C4/R2)", () => {
  it("formatBacheMinutes redondea (1490 s → '25 min'), nunca el floor de formatDuration (24)", () => {
    assert.equal(formatBacheMinutes(1490), "25 min")
    assert.equal(formatBacheMinutes(null), "—")
    assert.equal(formatBacheMinutes(3600), "1 h")
    assert.equal(formatBacheMinutes(5400), "1 h 30 min")
  })

  it("la vista de /seguimiento muestra los DOS KPIs de bache y el formato canónico en KPIs, tabla y gráficos", () => {
    const source = readSource("components/feature/seguimiento/seguimiento-view.tsx")
    // C1: dos números SEPARADOS — bache y total del día.
    assert.match(source, /label: "Bache"/)
    assert.match(source, /label: "Total del día"/)
    assert.match(source, /formatBacheMinutes\(totalBaches\)/)
    assert.match(source, /formatBacheMinutes\(totalDayTotal\)/)
    // Tabla (por fila) y gráficos: mismo helper canónico.
    assert.match(source, /formatBacheMinutes\(row\.stats\.baches\)/)
    assert.match(source, /formatBacheMinutes\(row\.stats\.dayTotalSeconds/)
    assert.match(source, /formatTooltipValue=\{\(value\) => formatBacheMinutes/)
    // El stacked usa el bache CANÓNICO (stats), no una suma local de gaps.
    assert.match(source, /bacheMinutes\(m\.stats\.baches\)/)
  })

  it("el timeline de /seguimiento formatea los baches con formatBacheMinutes (C4) + conteo del modelo nuevo", () => {
    const source = readSource("components/feature/seguimiento/member-timeline.tsx")
    assert.match(source, /formatBacheMinutes/)
    // Los baches de las cards/gaps y el header del split salen del helper canónico.
    assert.match(source, /formatBacheMinutes\(gap\.seconds\)/)
    // Modelo nuevo de pausas (rework-baches 2026-09-24): el header cuenta
    // exceso + bache y muestra los segundos CONTADOS (micros bajo tolerancia
    // afuera) — ver `countCountedPauses`.
    assert.match(source, /countCountedPauses/)
    assert.match(source, /formatBacheMinutes\(counted\.seconds\)/)
  })
})
