/**
 * Holidays service (VR-6) — cache diario de feriados argentinos.
 *
 * - Lazy refresh 1x/día ART (meta `last_fetch` en la tabla SQLite compartida,
 *   D7): la primera consulta del día dispara la descarga; el worker y la ruta
 *   cron la fuerzan fuera de horario.
 * - Overrides locales (HOLIDAY_OVERRIDES, hoy vacío) se aplican SIEMPRE
 *   después de cada fetch y pisan lo que devuelva la API; los overrides
 *   retirados se borran del cache para que el día deje de ser feriado.
 * - Fallo de la API → dataset local (FALLBACK_DATASET, source 'fallback'):
 *   el usuario nunca ve un error (VR-6).
 * - La PM puede crear/editar/cancelar feriados (source 'manual' + tabla
 *   holiday_removals); el sync diario respeta ambos: no reinserta fechas
 *   canceladas ni pisa feriados manuales.
 * - `deps.fetchJson` inyectable para tests 100% offline (patrón
 *   google-meetings.ts).
 */
import { FALLBACK_DATASET, HOLIDAY_OVERRIDES, type Holiday } from "@/lib/domain/holidays"
import {
  deleteOverridesNotIn,
  getAllHolidays,
  getHolidayMeta,
  getHolidaysByRange,
  listHolidayRemovals,
  listManualHolidayDates,
  setHolidayMeta,
  upsertHolidays,
} from "@/lib/db/repos/holidays-switch"
import { todayISO } from "@/lib/domain/date"

export const HOLIDAY_META_LAST_FETCH = "last_fetch"

/** Años que cubre el módulo (ventana ENABLED_MONTHS 2026-10 → 2027-08). */
export const HOLIDAY_YEARS = ["2026", "2027"] as const

export const HOLIDAYS_API_URL = "https://api.argentinadatos.com/v1/feriados"

type HolidayApiItem = { fecha: string; tipo: string; nombre: string }

export type HolidayFetchDeps = {
  fetchJson?: (url: string) => Promise<HolidayApiItem[]>
}

async function fetchJsonDefault(url: string): Promise<HolidayApiItem[]> {
  const response = await fetch(url, { cache: "no-store" })
  if (!response.ok) throw new Error(`Holidays API responded ${response.status}`)
  return (await response.json()) as HolidayApiItem[]
}

/** Descarga un año desde la API (o lanza si falla). */
async function fetchYear(year: string, fetchJson: (url: string) => Promise<HolidayApiItem[]>): Promise<Holiday[]> {
  const items = await fetchJson(`${HOLIDAYS_API_URL}/${year}`)
  return items.map((item) => ({
    date: item.fecha,
    name: item.nombre,
    type: item.tipo,
    source: "api" as const,
  }))
}

/**
 * Refresca el cache si hace falta (1x/día ART). `force` ignora el meta y
 * sirve para el worker/ruta cron. Best-effort: el fallo de la API degrada a
 * fallback sin propagar el error al caller de UI.
 */
export async function refreshHolidaysIfStale(
  deps: HolidayFetchDeps = {},
  force = false,
): Promise<{ fetched: boolean; source: "api" | "fallback" | "none" }> {
  const today = todayISO()
  const lastFetch = await getHolidayMeta(HOLIDAY_META_LAST_FETCH)
  if (!force && lastFetch === today) return { fetched: false, source: "none" }

  const fetchJson = deps.fetchJson ?? fetchJsonDefault
  let fromApi: Holiday[] = []
  let source: "api" | "fallback" = "fallback"
  try {
    const years = await Promise.all(HOLIDAY_YEARS.map((year) => fetchYear(year, fetchJson)))
    fromApi = years.flat()
    source = "api"
  } catch {
    // API caída o respuesta inválida → dataset local (VR-6: sin error al usuario).
    fromApi = FALLBACK_DATASET
  }

  // La PM puede cancelar feriados (holiday_removals) o crear/editarlos
  // (source 'manual'): el sync respeta ambos — los cancelados no vuelven y
  // los manuales no se pisan con lo que traiga la API o el override.
  const [removed, manualDates] = await Promise.all([listHolidayRemovals(), listManualHolidayDates()])
  const removedSet = new Set(removed)
  const manualSet = new Set(manualDates)
  const toUpsert = [...fromApi, ...HOLIDAY_OVERRIDES].filter(
    (holiday) => !removedSet.has(holiday.date) && !manualSet.has(holiday.date),
  )

  // Overrides SIEMPRE después del fetch: pisan api/fallback.
  await upsertHolidays(toUpsert)
  // Un override retirado del código tiene que salir del cache: el upsert solo
  // inserta/pisa, nunca borra, y el día quedaría feriado para siempre.
  await deleteOverridesNotIn(HOLIDAY_OVERRIDES.map((holiday) => holiday.date))
  await setHolidayMeta(HOLIDAY_META_LAST_FETCH, today)
  return { fetched: true, source }
}

/** Lazy 1x/día: garantiza cache fresco antes de leer (llamadas de UI). */
export async function ensureHolidaysCached(deps: HolidayFetchDeps = {}): Promise<void> {
  await refreshHolidaysIfStale(deps)
}

/** ¿La fecha es feriado? (cache + overrides; fallback en memoria si la tabla está vacía). */
export async function isHoliday(dateISO: string): Promise<boolean> {
  const cached = await getHolidaysByRange(dateISO, dateISO)
  if (cached.length > 0) return true
  // Tabla vacía (nunca se pudo descargar ni aplicar fallback): usar datasets locales.
  const fallback = [...FALLBACK_DATASET, ...HOLIDAY_OVERRIDES]
  return fallback.some((holiday) => holiday.date === dateISO)
}

/** Set de fechas feriadas en un rango (para el rules engine). */
export async function getHolidaysSet(from: string, to: string): Promise<Set<string>> {
  await ensureHolidaysCached()
  const holidays = await getHolidaysByRange(from, to)
  const set = new Set(holidays.map((holiday) => holiday.date))
  // Defensa: si el cache está vacío, completar con el dataset local.
  if (set.size === 0) {
    for (const holiday of [...FALLBACK_DATASET, ...HOLIDAY_OVERRIDES]) {
      if (holiday.date >= from && holiday.date <= to) set.add(holiday.date)
    }
  }
  return set
}

/**
 * Set de feriados en un rango EXCLUYENDO los "puente" turísticos: para el
 * armado de guardias, un puente (ej. 7/12) NO cuenta como feriado cuando se
 * trabaja ese día. Los feriados reales (inamovible/trasladable) sí extienden
 * la ventana. Mismo cache/fallback que getHolidaysSet.
 */
export async function getGuardiasHolidaysSet(from: string, to: string): Promise<Set<string>> {
  await ensureHolidaysCached()
  const holidays = await getHolidaysByRange(from, to)
  const source =
    holidays.length > 0 ? holidays : [...FALLBACK_DATASET, ...HOLIDAY_OVERRIDES].filter(
      (holiday) => holiday.date >= from && holiday.date <= to,
    )
  return new Set(
    source
      .filter((holiday) => holiday.type !== "puente")
      .map((holiday) => holiday.date),
  )
}

/** Todos los feriados cacheados (para el form: días a marcar/deshabilitar). */
export async function getAllHolidaysCached(): Promise<Holiday[]> {
  await ensureHolidaysCached()
  return getAllHolidays()
}
