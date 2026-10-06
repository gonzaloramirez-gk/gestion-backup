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
 *   NO montan `BachesInitiativeMetrics` en /seguimiento; los promedios
 *   históricos viven SOLO en /pm/seguimiento/baches desde la decisión
 *   2026-10-02 (el supervisor de /members/baches solo quiere usuarios + baches).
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
    assert.match(markup, /Total baches promedio por usuario/)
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

  it("plataforma con 2 células (3 en vista + 2 fuera): el header reporta 5 usuarios y promedia sobre 5", () => {
    // Las entregas scoped por iniciativa YA vienen sin filtro de célula (el
    // filtro de célula vive en el roster del reporte, no en el header): 3
    // usuarios de la célula vista + 2 de otra célula, 2 tareas cada uno.
    const deliveries = [
      { task_id: "t1", submitted_at: "2026-09-10T09:00:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "ana.vista" },
      { task_id: "t2", submitted_at: "2026-09-10T09:05:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "ana.vista" },
      { task_id: "t3", submitted_at: "2026-09-10T09:10:00Z", duration_seconds: 120, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "beto.vista" },
      { task_id: "t4", submitted_at: "2026-09-10T09:15:00Z", duration_seconds: 120, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "beto.vista" },
      { task_id: "t5", submitted_at: "2026-09-10T09:20:00Z", duration_seconds: 180, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "cora.vista" },
      { task_id: "t6", submitted_at: "2026-09-10T09:25:00Z", duration_seconds: 180, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "cora.vista" },
      { task_id: "t7", submitted_at: "2026-09-10T10:00:00Z", duration_seconds: 300, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "dora.fuera" },
      { task_id: "t8", submitted_at: "2026-09-10T10:05:00Z", duration_seconds: 300, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "dora.fuera" },
      { task_id: "t9", submitted_at: "2026-09-10T10:10:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "emi.fuera" },
      { task_id: "t10", submitted_at: "2026-09-10T10:15:00Z", duration_seconds: 60, attempt_number: 1, schema_id: "s1", art_date: "2026-09-10", rpc_username: "emi.fuera" },
    ]
    const header = headersFromDeliveries(deliveries).get("2026-09-10")
    assert.ok(header, "hay encabezado para el día con movimiento")
    assert.equal(header.usuarios, 5, "el header cuenta TODAS las células, no solo la vista")
    assert.equal(header.totalTareas, 10)
    assert.equal(header.avgTareasPorUsuario, 2, "promedio sobre 5 usuarios")
    // Media ponderada por tareas: (2×60 + 2×120 + 2×180 + 2×300 + 2×60) / 10 = 144 s.
    assert.equal(header.avgTareaSeconds, 144)
    // El subconjunto de la célula vista (3 usuarios) daría otro número — el
    // bug era pintar ese: 6 tareas / 3 usuarios.
    const scopedOnly = headersFromDeliveries(deliveries.slice(0, 6)).get("2026-09-10")
    assert.ok(scopedOnly)
    assert.equal(scopedOnly.usuarios, 3)
    assert.notEqual(header.avgTareaSeconds, scopedOnly.avgTareaSeconds, "el global no es el scoped")
  })

  it("título solo, sin subtítulo (el alcance global ya está decidido y documentado)", () => {
    const header = computeInitiativeDayHeader([
      { tareas: 2, promedio: 60, baches: 0 },
      { tareas: 2, promedio: 60, baches: 0 },
    ])
    const markup = renderToStaticMarkup(createElement(InitiativeDayHeader, { header }))
    assert.match(markup, /Promedio del día/)
    assert.ok(
      !markup.includes("todos los usuarios que trabajaron ese día en esta iniciativa"),
      "el encabezado ya no explica su alcance en la UI",
    )
    assert.match(markup, /2 usuarios/)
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

  it("las páginas de /seguimiento YA NO montan la sección histórica (sigue viva SOLO en /pm/seguimiento/baches)", () => {
    for (const page of ["app/seguimiento/page.tsx", "app/pm/seguimiento/page.tsx"]) {
      const source = readSource(page)
      assert.ok(!source.includes("BachesInitiativeMetrics"), `${page} no debe montar la sección histórica`)
      assert.ok(
        !source.includes("getBachesInitiativeMetrics"),
        `${page} no debe leer agregados históricos`,
      )
    }
    // Decisión 2026-10-02: /members/baches saca los promedios históricos (el
    // supervisor solo quiere usuarios + baches); /pm/seguimiento/baches los
    // conserva.
    const members = readSource("app/members/baches/page.tsx")
    assert.ok(
      !members.includes("BachesInitiativeMetrics"),
      "app/members/baches/page.tsx ya no monta la sección histórica",
    )
    assert.ok(
      !members.includes("getBachesInitiativeMetrics"),
      "app/members/baches/page.tsx ya no lee agregados históricos",
    )
    assert.match(
      readSource("app/pm/seguimiento/baches/page.tsx"),
      /BachesInitiativeMetrics/,
      "app/pm/seguimiento/baches/page.tsx conserva la sección histórica",
    )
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
