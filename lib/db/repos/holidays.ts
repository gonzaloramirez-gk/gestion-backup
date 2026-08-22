/**
 * Holidays repository — cache SQLite compartido de feriados argentinos
 * (migration 041). Upsert por fecha (la API es la fuente, los overrides y el
 * fallback la pisan), lectura por rango y meta del cache (last_fetch ART).
 */
import { mutate, query, queryOne } from "../query"
import type { HolidayRow } from "../schema"
import type { Holiday } from "@/lib/domain"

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