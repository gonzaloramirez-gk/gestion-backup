/**
 * Feriados 2027 — el código no inyecta traslados que el calendario oficial no
 * tiene.
 *
 * Regresión del bug: `OVERRIDES_2027` agregaba 2027-06-21 y 2027-08-16 como
 * feriados "trasladados" (Güemes y San Martín corridos a lunes) SIN borrar el
 * 17/6 y el 17/8 que publica la API. El cache quedaba con 4 feriados donde hay
 * 2 y el rules engine corría el inicio de las semanas por días que no son
 * feriados.
 *
 * Verificado contra api.argentinadatos.com/v1/feriados/2027 el 2026-11-02: los
 * trasladables van en su fecha real (Güemes jueves 17/6, San Martín martes
 * 17/8, Diversidad Cultural martes 12/10, Soberanía sábado 20/11).
 */
import assert from "node:assert/strict"
import { beforeEach, describe, it } from "node:test"

import { resetDb, testDb } from "./helpers/db"
import { getHolidaysByRange, upsertHolidays } from "@/lib/db/repos/holidays"
import { isHoliday, refreshHolidaysIfStale } from "@/lib/services/holidays"

/** Respuesta real de la API para 2027. */
const API_2027 = [
  { fecha: "2027-01-01", tipo: "inamovible", nombre: "Año nuevo" },
  { fecha: "2027-02-08", tipo: "inamovible", nombre: "Carnaval" },
  { fecha: "2027-02-09", tipo: "inamovible", nombre: "Carnaval" },
  { fecha: "2027-03-24", tipo: "inamovible", nombre: "Día Nacional de la Memoria por la Verdad y la Justicia" },
  { fecha: "2027-03-26", tipo: "inamovible", nombre: "Viernes Santo" },
  { fecha: "2027-04-02", tipo: "inamovible", nombre: "Día del Veterano y de los Caídos en la Guerra de Malvinas" },
  { fecha: "2027-05-01", tipo: "inamovible", nombre: "Día del Trabajador" },
  { fecha: "2027-05-25", tipo: "inamovible", nombre: "Día de la Revolución de Mayo" },
  { fecha: "2027-06-17", tipo: "trasladable", nombre: "Paso a la Inmortalidad del General Martín Güemes" },
  { fecha: "2027-06-20", tipo: "inamovible", nombre: "Paso a la Inmortalidad del General Manuel Belgrano" },
  { fecha: "2027-07-09", tipo: "inamovible", nombre: "Día de la Independencia" },
  { fecha: "2027-08-17", tipo: "trasladable", nombre: "Paso a la Inmortalidad del Gral. José de San Martín" },
  { fecha: "2027-10-12", tipo: "trasladable", nombre: "Día del Respeto a la Diversidad Cultural" },
  { fecha: "2027-11-20", tipo: "trasladable", nombre: "Día de la Soberanía Nacional" },
  { fecha: "2027-12-08", tipo: "inamovible", nombre: "Día de la Inmaculada Concepción de María" },
  { fecha: "2027-12-25", tipo: "inamovible", nombre: "Navidad" },
]

const fetchStub = async (url: string) => (url.endsWith("/2027") ? API_2027 : [])

describe("feriados 2027 sin traslados inventados", () => {
  beforeEach(async () => {
    await resetDb()
    await testDb()
  })

  it("borra del cache los overrides retirados (21/6 y 16/8)", async () => {
    // Estado viejo: los dos días corridos a lunes quedaron cacheados como
    // 'override' junto a las fechas reales que ya traía la API.
    await upsertHolidays([
      { date: "2027-06-21", name: "Paso a la Inmortalidad del General Martín Güemes (trasladado)", type: "trasladable", source: "override" },
      { date: "2027-08-16", name: "Paso a la Inmortalidad del Gral. José de San Martín (trasladado)", type: "trasladable", source: "override" },
      { date: "2027-06-17", name: "Paso a la Inmortalidad del General Martín Güemes", type: "trasladable", source: "api" },
    ])

    await refreshHolidaysIfStale({ fetchJson: fetchStub }, true)

    const junioAgosto = (await getHolidaysByRange("2027-06-01", "2027-08-31")).map((holiday) => holiday.date)
    assert.deepEqual(junioAgosto, ["2027-06-17", "2027-06-20", "2027-07-09", "2027-08-17"])
    assert.equal(await isHoliday("2027-06-21"), false, "el 21/6 no es feriado")
    assert.equal(await isHoliday("2027-08-16"), false, "el 16/8 no es feriado")
  })

  it("el 17/6 y el 17/8 siguen siendo feriado en su fecha real", async () => {
    await refreshHolidaysIfStale({ fetchJson: fetchStub }, true)

    assert.equal(await isHoliday("2027-06-17"), true)
    assert.equal(await isHoliday("2027-08-17"), true)
  })

  it("no pisa un feriado manual de la PM al limpiar overrides", async () => {
    await upsertHolidays([
      { date: "2027-06-21", name: "Feriado interno", type: "manual", source: "manual" },
    ])

    await refreshHolidaysIfStale({ fetchJson: fetchStub }, true)

    assert.equal(await isHoliday("2027-06-21"), true, "el feriado manual sobrevive")
  })

  it("si la API falla, el fallback local cubre el feriado del 9/11/2026", async () => {
    await refreshHolidaysIfStale(
      {
        fetchJson: async () => {
          throw new Error("API caída")
        },
      },
      true,
    )

    assert.equal(await isHoliday("2026-11-09"), true, "el fallback debe traer la Visita del papa León XIV")
  })
})
