/**
 * Holidays repository — cache SQLite compartido de feriados argentinos
 * (migration 041). Upsert por fecha (la API es la fuente, los overrides y el
 * fallback la pisan), lectura por rango y meta del cache (last_fetch ART).
 * La PM puede cancelar feriados (holiday_removals, migration 046) y crear o
 * editar con source 'manual' — el sync diario respeta ambos (ver service).
 */
import { mutate, query, queryOne } from "../query"
import type { HolidayRow } from "../schema"
import type { Holiday } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"

function toHoliday(row: HolidayRow): Holiday {
  return {
    date: row.date,
    name: row.name,
    type: row.type,
    source: row.source,
  }
}

/** Upsert batch: cada fecha queda con el name/type/source más reciente. */
export async function upsertHolidays(holidays: Holiday[]): Promise<void> {
  if (holidays.length === 0) return
  for (const holiday of holidays) {
    await mutate(
      `INSERT INTO holidays (date, name, type, source) VALUES (?, ?, ?, ?)
       ON CONFLICT (date) DO UPDATE SET name = excluded.name, type = excluded.type, source = excluded.source`,
      [holiday.date, holiday.name, holiday.type, holiday.source],
    )
  }
}

/** Feriados dentro de un rango inclusivo de fechas (ordenados por fecha). */
export async function getHolidaysByRange(from: string, to: string): Promise<Holiday[]> {
  const rows = await query<HolidayRow>(
    "SELECT * FROM holidays WHERE date BETWEEN ? AND ? ORDER BY date ASC",
    [from, to],
  )
  return rows.map(toHoliday)
}

/** TODOS los feriados cacheados (para armar el Set del rules engine). */
export async function getAllHolidays(): Promise<Holiday[]> {
  const rows = await query<HolidayRow>("SELECT * FROM holidays ORDER BY date ASC")
  return rows.map(toHoliday)
}

/** Valor de una clave de meta del cache (ej. last_fetch), o undefined. */
export async function getHolidayMeta(key: string): Promise<string | undefined> {
  const row = await queryOne<{ value: string }>("SELECT value FROM holidays_cache_meta WHERE key = ?", [key])
  return row?.value
}

export async function setHolidayMeta(key: string, value: string): Promise<void> {
  await mutate(
    "INSERT INTO holidays_cache_meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    [key, value],
  )
}

/** Borra un feriado de la tabla (cancelación de la PM). */
export async function removeHoliday(date: string): Promise<void> {
  await mutate("DELETE FROM holidays WHERE date = ?", [date])
}

/** Registra la fecha como cancelada: el sync diario no la vuelve a insertar. */
export async function addHolidayRemoval(date: string): Promise<void> {
  await mutate("INSERT OR IGNORE INTO holiday_removals (date, removed_at) VALUES (?, ?)", [date, todayISO()])
}

/** Quita la cancelación (al crear/editar manualmente un feriado en esa fecha). */
export async function clearHolidayRemoval(date: string): Promise<void> {
  await mutate("DELETE FROM holiday_removals WHERE date = ?", [date])
}

/** Fechas canceladas por la PM (holiday_removals). */
export async function listHolidayRemovals(): Promise<string[]> {
  const rows = await query<{ date: string }>("SELECT date FROM holiday_removals")
  return rows.map((row) => row.date)
}

/** Fechas con feriado manual (source 'manual') — el sync no las pisa. */
export async function listManualHolidayDates(): Promise<string[]> {
  const rows = await query<{ date: string }>("SELECT date FROM holidays WHERE source = 'manual'")
  return rows.map((row) => row.date)
}

/**
 * Borra del cache los feriados `override` que ya no están en el set actual.
 * Los overrides viven en el código: si uno se retira (calendario oficial
 * corregido), el upsert no lo saca nunca y el día quedaría marcado como
 * feriado para siempre. `manual` y `api` no se tocan.
 */
export async function deleteOverridesNotIn(dates: string[]): Promise<void> {
  if (dates.length === 0) {
    await mutate("DELETE FROM holidays WHERE source = 'override'")
    return
  }
  const placeholders = dates.map(() => "?").join(", ")
  await mutate(`DELETE FROM holidays WHERE source = 'override' AND date NOT IN (${placeholders})`, dates)
}
