/**
 * Encabezado de iniciativa en /seguimiento — promedio DEL DÍA EN VISTA
 * (decisión de usuario 2026-09, reemplaza las KPI cards por célula y la
 * sección histórica `BachesInitiativeMetrics` en /seguimiento).
 *
 * Reglas cubiertas:
 * - Los 4 números con un fixture de día conocido (10 tareas / 2 usuarios →
 *   promedio 5 por usuario).
 * - Día vacío → ceros (nunca NaN, nunca throw) y la vista no rompe.
 * - Supervisor y PM montan el MISMO componente (paridad estructural) y YA
 *   NO montan `BachesInitiativeMetrics` en /seguimiento (sigue vivo en
 *   /members/baches y /pm/seguimiento/baches).
 * - La vista ya NO pinta las KPI cards eliminadas ("Tareas hoy",
 *   "Tiempo promedio", "Bache", "Total del día", "En cero").
 *
 * Harness: node:test puro (sin BD — el helper es puro y el componente
 * presentacional), mismo patrón que tests/initiative-metrics-totals.test.ts.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { describe, it } from "node:test"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"

import {
  computeInitiativeDayHeader,
  formatAvgTasksPerUser,
  headersFromDeliveries,
} from "@/lib/domain/initiative-day-header"
import { InitiativeDayHeader } from "@/components/feature/seguimiento/initiative-day-header"
import { formatBacheMinutes } from "@/lib/domain/baches"
import { formatDuration } from "@/components/feature/seguimiento/format"

function readSource(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), "utf8")
}

describe("initiative-day-header — los 4 números del día en vista", () => {
  it("fixture conocido: 10 tareas / 2 usuarios → promedio 5 por usuario", () => {
    const header = computeInitiativeDayHeader([
      { tareas: 6, promedio: 120, baches: 600 },
      { tareas: 4, promedio: 180, baches: 300 },
    ])
    assert.equal(header.totalTareas, 10)
    assert.equal(header.usuarios, 2)
    assert.equal(header.avgTareasPorUsuario, 5)
    // Media ponderada por tareas: (6×120 + 4×180) / 10 = 144 s.
    assert.equal(header.avgTareaSeconds, 144)
    // Media de bache por usuario: (600 + 300) / 2 = 450 s.
    assert.equal(header.avgBacheSeconds, 450)
    assert.equal(formatAvgTasksPerUser(header.avgTareasPorUsuario), "5")
  })

  it("promedio fraccionario con 1 decimal (misma regla que el agregado por iniciativa)", () => {
    const header = computeInitiativeDayHeader([
      { tareas: 3, promedio: 60, baches: 0 },
      { tareas: 2, promedio: 60, baches: 0 },
    ])
    assert.equal(header.avgTareasPorUsuario, 2.5)
    assert.equal(formatAvgTasksPerUser(header.avgTareasPorUsuario), "2.5")
  })

  it("día vacío → ceros, sin NaN ni throw", () => {
    const header = computeInitiativeDayHeader([])
    assert.equal(header.totalTareas, 0)
    assert.equal(header.usuarios, 0)
    assert.equal(header.avgTareasPorUsuario, 0)
    assert.equal(header.avgTareaSeconds, null)
    assert.equal(header.avgBacheSeconds, 0)
    // El componente pinta ceros sin romper.
    const markup = renderToStaticMarkup(createElement(InitiativeDayHeader, { header }))
    assert.match(markup, /Promedio del día/)
    assert.match(markup, /0 usuarios/)
  })

  it("la vista muestra los 4 números con los formatos canónicos", () => {
    const header = computeInitiativeDayHeader([
      { tareas: 6, promedio: 120, baches: 600 },
      { tareas: 4, promedio: 180, baches: 300 },
    ])
    const markup = renderToStaticMarkup(createElement(InitiativeDayHeader, { header }))
    assert.match(markup, /Promedio del día/)
    assert.match(markup, /Total tareas/)
    assert.match(markup, /Tareas por usuario/)
    assert.match(markup, /Tiempo por tarea/)
    assert.match(markup, /Bache por usuario/)
    // Tiempo de tarea con floor de trabajo, bache con round canónico.
    assert.ok(markup.includes(formatDuration(144)), "tiempo promedio con formatDuration")
    assert.ok(markup.includes(formatBacheMinutes(450)), "bache promedio con formatBacheMinutes")
  })

  it("headersFromDeliveries agrupa por día y por usuario sin queries (todos los usuarios, sin célula)", () => {
    const deliveries = [
      { task_id: "t1", submitted_at: "2026-09-10T12:00:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "Ana.Gomez" },
      { task_id: "t2", submitted_at: "2026-09-10T12:05:00Z", duration_seconds: 120, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "ana.gomez" },
      { task_id: "t3", submitted_at: "2026-09-10T12:10:00Z", duration_seconds: 90, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "juan.munoz" },
    ]
    // Sin matches: agrupa por username normalizado (Ana.Gomez == ana.gomez).
    const headers = headersFromDeliveries(deliveries)
    assert.equal(headers.size, 1)
    const header = headers.get("2026-09-10")
    assert.ok(header, "hay encabezado para el día con movimiento")
    assert.equal(header.totalTareas, 3)
    assert.equal(header.usuarios, 2)
    assert.equal(header.avgTareasPorUsuario, 1.5)
    // Vacío → mapa vacío (el caller pinta ceros/"sin datos", nunca rompe).
    assert.equal(headersFromDeliveries([]).size, 0)
  })

  it("headersFromDeliveries usa el match a persona cuando ya viene cargado (0 queries de más)", () => {
    const deliveries = [
      { task_id: "t1", submitted_at: "2026-09-10T12:00:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "ana.gomez" },
      { task_id: "t2", submitted_at: "2026-09-10T12:05:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "a.gomez" },
    ]
    const matches = new Map([
      ["ana.gomez", { status: "matched", personId: "person-1" }],
      ["a.gomez", { status: "matched", personId: "person-1" }],
    ])
    // Dos usernames, UNA persona → 1 usuario (no se duplica).
    const header = headersFromDeliveries(deliveries, matches).get("2026-09-10")
    assert.ok(header)
    assert.equal(header.usuarios, 1)
    assert.equal(header.totalTareas, 2)
  })
})

describe("initiative-day-header — paridad supervisor↔PM y limpieza de lo actual", () => {
  it("supervisor y PM montan el MISMO encabezado con los datos del día en vista", () => {
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const source = readSource(page)
      assert.match(source, /InitiativeDayHeader/, `${page} debe montar el encabezado compartido`)
      assert.match(source, /dayHeaders/, `${page} debe pasar los encabezados del día al reporte`)
      assert.match(source, /headersFromDeliveries/, `${page} debe derivar de lo ya cargado (0 queries nuevas)`)
    }
  })

  it("las páginas de /seguimiento YA NO montan la sección histórica (sigue viva en /members/baches y /pm/seguimiento/baches)", () => {
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const source = readSource(page)
      assert.ok(!source.includes("BachesInitiativeMetrics"), `${page} no debe montar la sección histórica`)
      assert.ok(
        !source.includes("getBachesInitiativeMetrics"),
        `${page} no debe leer agregados históricos`,
      )
    }
    for (const page of ["app/members/baches/page.tsx", "app/pm/seguimiento/baches/page.tsx"]) {
      assert.match(readSource(page), /BachesInitiativeMetrics/, `${page} conserva la sección histórica`)
    }
  })

  it("la vista YA NO pinta las KPI cards eliminadas", () => {
    const source = readSource("components/feature/seguimiento/seguimiento-view.tsx")
    assert.ok(!source.includes('label: "Tareas hoy"'), "fuera 'Tareas hoy'")
    assert.ok(!source.includes('label: "Tiempo promedio"'), "fuera 'Tiempo promedio'")
    assert.ok(!source.includes('label: "Bache"'), "fuera 'Bache'")
    assert.ok(!source.includes('label: "Total del día"'), "fuera 'Total del día'")
    assert.ok(!source.includes('label: "En cero"'), "fuera 'En cero'")
    assert.ok(!source.includes("MonoRoundedKpiCardChart"), "fuera el chart de KPI")
    assert.match(source, /InitiativeDayHeader/, "el encabezado del día reemplaza las KPIs")
  })
})
