/**
 * Holidays service (VR-6) — cache diario, overrides 2027 pisando la API y
 * fallback local ante fallo. 100% offline: fetchJson inyectado (patrón
 * google-meetings) + DB SQLite temp-file para el meta del cache.
 */
import { beforeEach, describe, it } from "node:test"
import assert from "node:assert/strict"

import {
  ensureHolidaysCached,
  getHolidaysSet,
  HOLIDAY_META_LAST_FETCH,
  isHoliday,
  refreshHolidaysIfStale,
} from "@/lib/services/holidays"
import {
  addHolidayRemoval,
  getAllHolidays,
  getHolidayMeta,
  removeHoliday,
  upsertHolidays,
} from "@/lib/db/repos/holidays"
import { todayISO } from "@/lib/domain/date"
import { resetDb, testDb } from "./helpers/db"

beforeEach(async () => {
  await resetDb()
  await testDb()
})

/** Payload fake con el formato de api.argentinadatos.com. */
function apiPayload(year: string): Array<{ fecha: string; tipo: string; nombre: string }> {
  if (year === "2027") {
    return [
      { fecha: "2027-02-08", tipo: "inamovible", nombre: "Carnaval" },
      { fecha: "2027-06-17", tipo: "trasladable", nombre: "Paso a la Inmortalidad del General Martín Güemes" },
      { fecha: "2027-08-17", tipo: "trasladable", nombre: "Paso a la Inmortalidad del Gral. José de San Martín" },
    ]
  }
  return [{ fecha: "2026-12-07", tipo: "puente", nombre: "Puente turístico no laborable" }]
}

describe("VR-6 — cache diario", () => {
  it("primera llamada del día descarga; la segunda reutiliza el cache (1x/día)", async () => {
    let calls = 0
    const fetchJson = async (): Promise<Array<{ fecha: string; tipo: string; nombre: string }>> => {
      calls += 1
      return apiPayload("2026")
    }

    await refreshHolidaysIfStale({ fetchJson })
    assert.equal(calls, 2) // 2026 + 2027

    await refreshHolidaysIfStale({ fetchJson })
    assert.equal(calls, 2) // mismo día → sin fetch

    // El meta se compara con la fecha ART (todayISO), no con la fecha UTC:
    // entre 21:00 y 00:00 ART las dos divergen y el test sería un flake.
    const lastFetch = await getHolidayMeta(HOLIDAY_META_LAST_FETCH)
    assert.equal(lastFetch, todayISO())
  })

  it("force=true ignora el cache del día", async () => {
    let calls = 0
    const fetchJson = async (): Promise<Array<{ fecha: string; tipo: string; nombre: string }>> => {
      calls += 1
      return apiPayload("2026")
    }
    await refreshHolidaysIfStale({ fetchJson })
    await refreshHolidaysIfStale({ fetchJson }, true)
    assert.equal(calls, 4)
  })

  it("la API no se consulta si el cache del día ya está fresco (ensureHolidaysCached)", async () => {
    let calls = 0
    const fetchJson = async (): Promise<Array<{ fecha: string; tipo: string; nombre: string }>> => {
      calls += 1
      return apiPayload("2026")
    }
    await ensureHolidaysCached({ fetchJson })
    await ensureHolidaysCached({ fetchJson })
    assert.equal(calls, 2)
  })
})

describe("VR-6 — overrides 2027 pisan la API", () => {
  it("la API publica Güemes 17/6 y San Martín 17/8 → el cache guarda los lunes 21/6 y 16/8 (source override)", async () => {
    await refreshHolidaysIfStale({ fetchJson: async () => apiPayload("2027") })

    const all = await getAllHolidays()
    const guemes = all.find((holiday) => holiday.date === "2027-06-21")
    const sanMartin = all.find((holiday) => holiday.date === "2027-08-16")
    assert.ok(guemes, "override Güemes 2027-06-21 presente")
    assert.equal(guemes.source, "override")
    assert.ok(sanMartin, "override San Martín 2027-08-16 presente")
    assert.equal(sanMartin.source, "override")

    // Los días originales de la API también quedan (no se borran).
    assert.ok(all.some((holiday) => holiday.date === "2027-06-17" && holiday.source === "api"))

    assert.equal(await isHoliday("2027-06-21"), true)
    assert.equal(await isHoliday("2027-08-16"), true)
    assert.equal(await isHoliday("2027-06-17"), true)
  })
})

describe("VR-6 — fallo de la API → fallback local", () => {
  it("la API no responde → dataset local (source fallback) sin error", async () => {
    const fetchJson = async (): Promise<never> => {
      throw new Error("network down")
    }

    const result = await refreshHolidaysIfStale({ fetchJson })
    assert.equal(result.fetched, true)
    assert.equal(result.source, "fallback")

    const all = await getAllHolidays()
    assert.ok(all.some((holiday) => holiday.date === "2026-12-07" && holiday.source === "fallback"))
    // Los overrides se aplican igual tras el fallback.
    assert.ok(all.some((holiday) => holiday.date === "2027-06-21" && holiday.source === "override"))
    assert.equal(await isHoliday("2026-12-07"), true)
  })

  it("isHoliday con tabla vacía → usa los datasets locales (sin error)", async () => {
    assert.equal(await isHoliday("2026-12-07"), true)
    assert.equal(await isHoliday("2027-06-21"), true)
    assert.equal(await isHoliday("2027-08-16"), true)
    assert.equal(await isHoliday("2026-10-05"), false)
  })

  it("getHolidaysSet devuelve el Set de un rango (con override incluido)", async () => {
    await refreshHolidaysIfStale({ fetchJson: async () => apiPayload("2027") })
    const set = await getHolidaysSet("2027-06-01", "2027-06-30")
    assert.ok(set.has("2027-06-17"))
    assert.ok(set.has("2027-06-21"))
    assert.equal(set.has("2027-07-01"), false)
  })
})

describe("VR-6 — feriados de la PM (manual + cancelaciones)", () => {
  it("un feriado cancelado por la PM no vuelve con el refresh", async () => {
    // Seed: Carnaval 8/2 estaba en cache (source api) y la PM lo canceló
    // (removeHoliday + addHolidayRemoval, el flujo de removeHolidayAction).
    await upsertHolidays([{ date: "2027-02-08", name: "Carnaval", type: "inamovible", source: "api" }])
    await removeHoliday("2027-02-08")
    await addHolidayRemoval("2027-02-08")

    await refreshHolidaysIfStale({ fetchJson: async () => apiPayload("2027") })

    const all = await getAllHolidays()
    assert.equal(
      all.some((holiday) => holiday.date === "2027-02-08"),
      false,
      "la fecha cancelada no se reinserta pese a que la API la devuelve",
    )
  })

  it("un feriado manual sobrevive al refresh (el override no lo pisa)", async () => {
    // 2027-06-21 también está en OVERRIDES_2027: sin protección el override
    // pisaría el nombre/source manuales.
    await upsertHolidays([{ date: "2027-06-21", name: "Feriado propio del equipo", type: "feriado", source: "manual" }])

    await refreshHolidaysIfStale({ fetchJson: async () => apiPayload("2027") })

    const all = await getAllHolidays()
    const guemes = all.find((holiday) => holiday.date === "2027-06-21")
    assert.ok(guemes, "el feriado manual sigue presente")
    assert.equal(guemes.source, "manual")
    assert.equal(guemes.name, "Feriado propio del equipo")
  })

  it("agregar un feriado manual y después cancelarlo → no reaparece", async () => {
    await upsertHolidays([{ date: "2027-02-08", name: "Feriado puente", type: "feriado", source: "manual" }])
    await refreshHolidaysIfStale({ fetchJson: async () => apiPayload("2027") })
    assert.ok(
      (await getAllHolidays()).some((holiday) => holiday.date === "2027-02-08"),
      "el feriado manual existe tras el primer refresh",
    )

    await removeHoliday("2027-02-08")
    await addHolidayRemoval("2027-02-08")
    // force=true: el meta del día ya quedó seteado en el refresh anterior.
    await refreshHolidaysIfStale({ fetchJson: async () => apiPayload("2027") }, true)

    assert.equal(
      (await getAllHolidays()).some((holiday) => holiday.date === "2027-02-08"),
      false,
      "la fecha cancelada no reaparece tras el segundo refresh",
    )
  })
})