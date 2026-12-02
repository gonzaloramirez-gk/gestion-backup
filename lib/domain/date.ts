/**
 * Pure date helpers for ISO date-only values. This module is safe to import
 * from browser components because it has no framework, filesystem or database
 * dependencies.
 */

export type DateRange = {
  startDate: string
  endDate: string
}

/**
 * App-wide timezone: everything (capture and display) is pinned to Argentina.
 * The server (Turso/Vercel) runs in UTC, so local getters are never used for
 * wall-clock time or calendar dates.
 */
export const APP_TIMEZONE = "America/Argentina/Buenos_Aires"

const argDateFormatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: APP_TIMEZONE,
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
})

const argTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: APP_TIMEZONE,
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

const argHourFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: APP_TIMEZONE,
  hour: "2-digit",
  hour12: false,
  hourCycle: "h23",
})

const argWeekdayFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: APP_TIMEZONE,
  weekday: "short",
})

/**
 * Horario laboral de semana (lunes a viernes): 09:00–18:00
 * (America/Argentina/Buenos_Aires). El fin de semana también es laborable,
 * con la ventana reducida de WEEKEND_HOURS (ver `isWorkTime`): la hoja recibe
 * trabajo los 7 días, cada uno dentro de su ventana.
 */
export const WORK_HOURS = { startHour: 9, endHour: 18 } as const

/**
 * Días de fin de semana considerados laborables (0 = lunes … 6 = domingo).
 * Sábado (5) y domingo (6) están INCLUIDOS: hay actividad de fin de semana,
 * así que `isWorkDay` devuelve true y el rollover de objetivos diarios corre
 * también sábado y domingo. Sacar un día de acá lo vuelve no laborable.
 */
export const WORK_WEEKEND_DAYS: ReadonlyArray<number> = [5, 6]

/**
 * Ventana reducida del fin de semana (sábado/domingo): 09:00–13:00.
 * Sábado y domingo el equipo trabaja media jornada; fuera de esta ventana el
 * sync se saltea (misma regla que WORK_HOURS pero con horario propio).
 */
export const WEEKEND_HOURS = { startHour: 9, endHour: 13 } as const

/** Format a Date as an ISO YYYY-MM-DD value in local time. */
export function isoDate(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, "0")
  const day = String(date.getDate()).padStart(2, "0")
  return `${year}-${month}-${day}`
}

/** Today as an ISO YYYY-MM-DD value in Argentina time. */
export function todayISO(): string {
  return argDateFormatter.format(new Date())
}

/**
 * "Día de juego" del Team Runner: el día se reinicia a las 09:00 ART (no a
 * medianoche). Antes de las 09:00, el día de juego sigue siendo el anterior.
 */
export function runnerPlayDate(now: Date = new Date()): string {
  const hour = toArgHour(now)
  const today = todayISOFor(now)
  if (hour >= 9) return today
  return addDays(today, -1)
}

/**
 * Próximo reset de intentos del Team Runner (09:00 ART) como ISO timestamp.
 */
export function nextRunnerResetISO(now: Date = new Date()): string {
  const today = todayISOFor(now)
  const [y, m, d] = today.split("-").map(Number)
  const todayReset = Date.UTC(y, m - 1, d, 12, 0, 0) // 09:00 ART = 12:00 UTC
  if (now.getTime() < todayReset) return new Date(todayReset).toISOString()
  const tomorrow = new Date(Date.UTC(y, m - 1, d + 1, 12, 0, 0))
  return tomorrow.toISOString()
}

/** Today as an ISO YYYY-MM-DD value in Argentina time for a given instant. */
function todayISOFor(now: Date): string {
  return argDateFormatter.format(now)
}

/** Wall-clock time (HH:MM, 24h) in Argentina time. */
export function toArgTime(date: Date): string {
  return argTimeFormatter.format(date)
}

/** ISO timestamp → YYYY-MM-DD date in Argentina time (null-safe passthrough). */
export function toArgDate(iso: string): string {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? iso : argDateFormatter.format(date)
}

/**
 * Whether `iso` is before today 00:00 ART — the person session expiry rule
 * ("sesión diaria": every worker must sign in with Google each ART day, so
 * the morning OAuth generates BOTH the attendance auto-mark and the access
 * log row from the same event). A session is valid only within the ART day
 * it was created; at midnight every session dies and the next visit starts
 * a fresh Google login.
 *
 * The boundary is TODAY's midnight (00:00 ART == 03:00 UTC), not a fixed
 * work hour: a boundary like 09:00 or 20:00 ART would make any login
 * earlier than it expire in the same instant it is created ("the session
 * expires before it exists"). Midnight keeps 08:00–08:59 arrivals valid
 * all day and only kills yesterday's sessions. Null/undefined or
 * unparseable values (legacy or malformed cookies) count as expired, so
 * old sessions always degrade to a safe re-login.
 *
 * Argentina has no DST (fixed UTC-3), so 00:00 ART == 03:00 UTC: the
 * boundary is built in UTC to stay independent of the server's local zone.
 */
export function isBeforeTodayArt(iso: string | null | undefined, now: Date = new Date()): boolean {
  if (!iso) return true
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return true
  const [year, month, day] = argDateFormatter.format(now).split("-").map(Number)
  const todayMidnightUtc = Date.UTC(year, month - 1, day, 3, 0, 0)
  return date.getTime() < todayMidnightUtc
}

/** Current hour (0-23) in Argentina time. */
export function toArgHour(date: Date): number {
  return Number(argHourFormatter.format(date))
}

/** Current minute (0-59) in Argentina time (derived from toArgTime "HH:MM"). */
export function toArgMinute(date: Date): number {
  return Number(toArgTime(date).slice(3, 5))
}

/** Current weekday in Argentina time: 0 = Monday … 6 = Sunday. */
export function toArgWeekday(date: Date): number {
  const label = argWeekdayFormatter.format(date)
  const WEEKDAY_LABELS: Record<string, number> = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }
  return WEEKDAY_LABELS[label] ?? 0
}

/**
 * Desplazamiento Argentina→UTC en ms para un instante dado (negativo: ART va
 *adelantada). Se DERIVA del formateador de la app en vez de hardcodear -03:00:
 * es la única forma de no depender del invariante "Argentina no tiene DST" y
 * que esta función siga siendo correcta si algún día lo cambia.
 *
 * El ancla es un minuto exacto porque `toArgTime` formatea HH:MM (sin
 * segundos): con un instante no alineado, los segundos omitidos se colarían
 * como error en el offset. El offset es múltiplo de minutos, así que con el
 * ancla alineada el resultado es exacto.
 */
function argOffsetMs(at: Date): number {
  const atMinute = new Date(Math.floor(at.getTime() / 60_000) * 60_000)
  const artWall = `${toArgDate(atMinute.toISOString())} ${toArgTime(atMinute)}`
  return Date.parse(`${artWall.replace(" ", "T")}:00Z`) - atMinute.getTime()
}

/**
 * Reloj de pared ART "YYYY-MM-DD HH:MM:SS" (el formato que persisten
 * `task_sheet_rows.timestamp_start/end`, `normalizeTimestamp`) → epoch ms.
 * `null` si no parsea.
 *
 * Hace falta porque comparar ese texto contra `Date.now()` exige conocer el
 * offset: sin esta conversión, `new Date("2026-10-01 09:30:00")` se interpretaría
 * como hora local del servidor (UTC en prod) y daría una latencia con 3 h de
 * error. La usa el /health del intake para el `lagSeconds` por planilla.
 */
export function argWallClockToEpochMs(wallClock: string, now: Date = new Date()): number | null {
  const asIfUtc = Date.parse(`${wallClock.trim().replace(" ", "T")}Z`)
  if (Number.isNaN(asIfUtc)) return null
  return asIfUtc - argOffsetMs(now)
}

/**
 * Whether `date` is a work day: Monday–Friday plus WORK_WEEKEND_DAYS, which
 * includes Saturday and Sunday (evaluated in Argentina time). Por eso el
 * rollover de objetivos diarios corre también el fin de semana.
 */
export function isWorkDay(date: Date): boolean {
  const weekday = toArgWeekday(date)
  return weekday < 5 || WORK_WEEKEND_DAYS.includes(weekday)
}

/**
 * Whether `date` falls inside the Argentine work schedule: a work day with
 * the local hour in [startHour, endHour) — 09:00 inclusive, 18:00 exclusive.
 * El fin de semana laborable (WORK_WEEKEND_DAYS) usa la ventana reducida
 * WEEKEND_HOURS (09:00–13:00, media jornada del sábado).
 */
export function isWorkTime(date: Date): boolean {
  if (!isWorkDay(date)) {
    return false
  }
  const hour = toArgHour(date)
  const weekend = toArgWeekday(date) >= 5
  const start = weekend ? WEEKEND_HOURS.startHour : WORK_HOURS.startHour
  const end = weekend ? WEEKEND_HOURS.endHour : WORK_HOURS.endHour
  return hour >= start && hour < end
}

/** Minutos desde medianoche UTC de un timestamp ISO (-1 si no parsea). */
export function utcMinutesOfDay(iso: string): number {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return -1
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

const argShortDayFormatter = new Intl.DateTimeFormat("es-AR", {
  weekday: "short",
  day: "2-digit",
  month: "short",
  timeZone: "UTC",
})

/**
 * Fecha ART YYYY-MM-DD → "mar, 15 sept" (formato corto legible; el mismo que
 * usa el selector de día del dashboard PM). Se ancla a mediodía UTC para que
 * el día de la semana NO corra por la zona horaria del server — la fecha es un
 * valor de calendario, no un instante.
 */
export function formatArgShortDay(dateISO: string): string {
  const [year, month, day] = dateISO.split("-").map(Number)
  if (!year || !month || !day) return dateISO
  return argShortDayFormatter.format(new Date(Date.UTC(year, month - 1, day, 12)))
}

/** Format an ISO timestamp as a short "DD/MM, HH:MM" in Argentina time. */
export function formatArgDateTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) {
    return iso
  }
  return `${argDateFormatter.format(date)}, ${toArgTime(date)}`
}

/** Whether a value is a real calendar date in YYYY-MM-DD form. */
export function isISODate(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false
  }

  const [year, month, day] = value.split("-").map(Number)
  const date = new Date(year, month - 1, day)
  return (
    date.getFullYear() === year &&
    date.getMonth() === month - 1 &&
    date.getDate() === day
  )
}

/** Add calendar days to an ISO date without introducing a timezone offset. */
export function addDays(dateISO: string, days: number): string {
  const [year, month, day] = dateISO.split("-").map(Number)
  const date = new Date(year, month - 1, day)
  date.setDate(date.getDate() + Math.trunc(days))
  return isoDate(date)
}

/**
 * Lunes de la semana ART que contiene `dateISO` (0 = lunes … 6 = domingo).
 * Puro: opera sobre el string de fecha, sin depender del timezone del server.
 */
export function startOfWeekISO(dateISO: string): string {
  const date = new Date(`${dateISO}T00:00:00Z`)
  const weekday = (date.getUTCDay() + 6) % 7
  return addDays(dateISO, -weekday)
}

/** ISO date N days from today (negative = past). */
export function daysFromNow(days: number): string {
  return addDays(todayISO(), days)
}

/** All ISO dates inside an inclusive [start, end] range. */
export function eachDateInRange(start: string, end: string): string[] {
  if (start > end) {
    return []
  }

  const dates: string[] = []
  let cursor = start
  while (cursor <= end) {
    dates.push(cursor)
    cursor = addDays(cursor, 1)
  }
  return dates
}

/** Index any date-range records by every date they cover, inclusively. */
export function indexTimeOffByDate<T extends DateRange>(entries: T[]): Record<string, T[]> {
  const index: Record<string, T[]> = {}
  for (const entry of entries) {
    for (const date of eachDateInRange(entry.startDate, entry.endDate)) {
      ;(index[date] ??= []).push(entry)
    }
  }
  return index
}

/** Max days in a /seguimiento date range: the range report renders one day section per date. */
export const SEGUIMIENTO_RANGE_MAX_DAYS = 31

export type SeguimientoRange = { desde: string; hasta: string }

/**
 * Resolve ?desde=/¿hasta= (legacy ?fecha= alias → desde=hasta=fecha) into a
 * closed [desde, hasta] range. Invalid/missing values fall back to today
 * (single day, same as the old ?fecha= behavior); inverted ranges are
 * swapped; longer ranges are clamped to SEGUIMIENTO_RANGE_MAX_DAYS.
 */
export function resolveDateRange(params: { desde?: string; hasta?: string; fecha?: string }): SeguimientoRange {
  const today = todayISO()
  const rawDesde = params.desde && isISODate(params.desde) ? params.desde : null
  const rawHasta = params.hasta && isISODate(params.hasta) ? params.hasta : null
  const legacy = params.fecha && isISODate(params.fecha) ? params.fecha : null
  let desde = rawDesde ?? legacy ?? today
  let hasta = rawHasta ?? legacy ?? desde
  if (desde > hasta) [desde, hasta] = [hasta, desde]
  const maxEnd = addDays(desde, SEGUIMIENTO_RANGE_MAX_DAYS - 1)
  if (hasta > maxEnd) hasta = maxEnd
  return { desde, hasta }
}
