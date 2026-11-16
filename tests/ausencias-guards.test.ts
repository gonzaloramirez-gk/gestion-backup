/**
 * Ausencias → `auth_custom.ausencias`: guardas puras + DDL de la migración 121.
 *
 * Offline: las guardas no tocan base y el DDL se valida contra el SQLite de
 * tests (el schema `auth_custom` no existe ahí, por eso `ausencia_id` queda
 * NULL y el badge muestra "No se cargó en plataforma").
 */
import { describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  classifyAusencia,
  normalizeRazon,
  rangoDias,
  TIPO_LABEL,
  tipoFromTimeOff,
} from "@/lib/domain/ausencias"
import { testDb } from "./helpers/db"

describe("time_off -> tipo", () => {
  it("mapea los cinco tipos de time_off", () => {
    const casos: Array<[string, string]> = [
      ["vacation", "vacaciones"],
      ["license", "licencia"],
      ["sickness", "enfermedad"],
      ["holiday", "feriado"],
      ["sanction", "sancion"],
    ]
    for (const [type, tipo] of casos) {
      assert.equal(tipoFromTimeOff(type), tipo)
    }
  })

  it("descarta un tipo desconocido en vez de adivinar", () => {
    assert.equal(tipoFromTimeOff("otro"), null)
    assert.equal(tipoFromTimeOff(""), null)
  })

  it("toda etiqueta publicada pasa las guardas", () => {
    for (const [tipo, label] of Object.entries(TIPO_LABEL)) {
      const result = classifyAusencia({
        razon: label,
        fechaDesde: "2026-11-10",
        fechaHasta: "2026-11-11",
      })
      assert.equal(result.ok, true, `la etiqueta "${label}" debe poder publicarse`)
      if (result.ok) assert.equal(result.tipo, tipo)
    }
  })
})

describe("normalizeRazon", () => {
  it("colapsa mayúsculas, tildes, espacios y punto final", () => {
    assert.equal(normalizeRazon("  Licencia  Médica. "), "licencia medica")
    assert.equal(normalizeRazon("Vacaciones"), "vacaciones")
    assert.equal(normalizeRazon("Sanción"), "sancion")
  })
})

describe("classifyAusencia", () => {
  it("mapea las variantes reales de la tabla de origen", () => {
    const casos: Array<[string, string]> = [
      ["Vacaciones", "vacaciones"],
      ["Licencia por vacaciones", "vacaciones"],
      ["vacaciones", "vacaciones"],
      ["Licencia de estudio", "licencia"],
      ["Licencia por estudio/examen", "licencia"],
      ["Dia de estudio", "licencia"],
      ["Licencia médica", "enfermedad"],
      ["Licencia por resposo", "enfermedad"],
      ["Ausencia por sanción", "sancion"],
      ["Dia sin goce de sueldo", "licencia"],
    ]
    for (const [razon, tipo] of casos) {
      const result = classifyAusencia({ razon, fechaDesde: "2026-11-10", fechaHasta: "2026-11-11" })
      assert.equal(result.ok, true, `esperaba publicar "${razon}"`)
      if (result.ok) assert.equal(result.tipo, tipo, `tipo de "${razon}"`)
    }
  })

  it("rechaza lo que no es una ausencia aunque venga en la tabla", () => {
    for (const razon of ["Renuncia", "inactivo", "."]) {
      const result = classifyAusencia({ razon, fechaDesde: "2026-10-27", fechaHasta: "2026-10-28" })
      assert.equal(result.ok, false, `esperaba rechazar "${razon}"`)
    }
  })

  it("rechaza rangos absurdos (caso real: 252 y 731 días)", () => {
    const anio = classifyAusencia({
      razon: "Vacaciones",
      fechaDesde: "2027-03-22",
      fechaHasta: "2027-11-28",
    })
    assert.equal(anio.ok, false)

    const dosAnios = classifyAusencia({
      razon: "Renuncia",
      fechaDesde: "2026-10-27",
      fechaHasta: "2028-10-27",
    })
    assert.equal(dosAnios.ok, false)
  })

  it("rechaza un rango invertido", () => {
    const result = classifyAusencia({
      razon: "Licencia",
      fechaDesde: "2026-11-12",
      fechaHasta: "2026-11-10",
    })
    assert.equal(result.ok, false)
  })

  it("acepta el límite exacto de 45 días", () => {
    assert.equal(rangoDias("2026-11-01", "2026-12-15"), 45)
    const result = classifyAusencia({
      razon: "Vacaciones",
      fechaDesde: "2026-11-01",
      fechaHasta: "2026-12-15",
    })
    assert.equal(result.ok, true)
  })
})

describe("migración 121", () => {
  it("crea las dos tablas y respeta el CHECK de publicación", async () => {
    const db = await testDb()
    const tables = await db.execute(
      `SELECT name FROM sqlite_master WHERE type='table' AND name IN ('person_platform_links','ausencias_meta')`,
    )
    assert.deepEqual(
      tables.rows.map((row) => String(row.name)).sort(),
      ["ausencias_meta", "person_platform_links"],
    )

    const people = await db.execute("SELECT id FROM people LIMIT 1")
    let personId = people.rows[0] ? String(people.rows[0].id) : ""
    if (!personId) {
      personId = "p-ausencias-test"
      const now = new Date().toISOString()
      await db.execute({
        sql: "INSERT INTO people (id, canonical_name, display_name, created_at) VALUES (?, ?, ?, ?)",
        args: [personId, "ausencias test", "Ausencias Test", now],
      })
    }
    assert.ok(personId, "tiene que haber una persona para la FK")

    // Sin ausencia_id y sin fechas locales no hay dónde guardar la ausencia.
    await assert.rejects(() =>
      db.execute({
        sql: `INSERT INTO ausencias_meta
                (id, source, external_id, person_id, tipo, created_at, updated_at)
              VALUES (?, 'manual', 'x', ?, 'licencia', ?, ?)`,
        args: ["meta-sin-fechas", personId, new Date().toISOString(), new Date().toISOString()],
      }),
    )

    // Con fechas locales sí: es la ausencia que no se pudo publicar.
    await db.execute({
      sql: `INSERT INTO ausencias_meta
              (id, source, external_id, person_id, tipo, fecha_desde, fecha_hasta, razon,
               created_at, updated_at)
            VALUES (?, 'manual', 'x', ?, 'licencia', '2026-11-10', '2026-11-11', 'Licencia', ?, ?)`,
      args: ["meta-con-fechas", personId, new Date().toISOString(), new Date().toISOString()],
    })
  })
})
