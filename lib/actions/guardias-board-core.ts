/**
 * Core PURO del tablero de guardias server-authoritative.
 *
 * Extraído del wrapper `"use server"` (`lib/actions/guardias-board.ts`) para
 * poder testearlo sin contexto de Next — mismo patrón que `pm-dashboard-core`.
 * No importa nada de Next ni de la base: recibe el payload y devuelve el
 * payload resultante.
 *
 * Modelo: el estado autoritativo es un payload con filas posicionales
 * (`{sab, dom}`) + flags on-duty (`fecha|clave`). Las ops son granulares
 * (`place` / `remove` / `toggle-onduty`) y el servidor las aplica con CAS.
 *
 * Reglas:
 * - `place` es un MOVE si la persona ya está en ese día (primero se vacía su
 *   celda actual).
 * - Primer-que-llega-gana: si la celda destino está ocupada por OTRA persona,
 *   la op NO se aplica (`changed: false`).
 * - Índice fuera de rango o fuera de la zona → clamp al primer lugar libre.
 * - Invariante de zona: ninguna persona NO-supervisor queda por debajo de la
 *   primera fila con supervisor (`packRows`, estable). La clasificación llega
 *   por parámetro (`isSupervisor`) para que el core sea puro.
 */
import {
  LINEUP_SLOTS,
  LINEUP_DAY_ORDER,
  lineupDay,
  setLineupDay,
  type LineupDayKey,
  type LineupRow,
} from "@/components/feature/guardias/guardias-shared"
import { addDays, eachDateInRange, isISODate } from "@/lib/domain/date"

export type BoardPayload = {
  rows: LineupRow[]
  onDuty: string[]
}

export type BoardOp =
  | { kind: "place"; day: LineupDayKey; personKey: string; index: number }
  | { kind: "remove"; day: LineupDayKey; personKey: string }
  | { kind: "toggle-onduty"; day: string; personKey: string; on: boolean }

/** Clasificación supervisor/no-supervisor de una clave (`p:…`), por parámetro. */
export type IsSupervisor = (personKey: string) => boolean

export type ApplyResult = { payload: BoardPayload; changed: boolean }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

/** true si `value` es una columna válida del armado (vie|sab|dom|lun|mar). */
function isLineupDayKey(value: unknown): value is LineupDayKey {
  return value === "vie" || value === "sab" || value === "dom" || value === "lun" || value === "mar"
}

function rowHasSupervisor(row: LineupRow, isSupervisor: IsSupervisor): boolean {
  return LINEUP_DAY_ORDER.some((day) => {
    const key = lineupDay(row, day)
    return key !== null && isSupervisor(key)
  })
}

/** Fila canónica: copia TODAS las columnas de `LINEUP_DAY_ORDER` (vie..mar),
 *  normalizando valores raros a null. Sin esto, `mar` se perdía al normalizar y
 *  el tablero devolvía el payload sin la columna del martes (el drop "no
 *  quedaba" y no había error). */
function rowFrom(source: Partial<Record<LineupDayKey, unknown>>): LineupRow {
  const row = {} as LineupRow
  for (const day of LINEUP_DAY_ORDER) {
    const value = source[day]
    row[day] = typeof value === "string" && value.length > 0 ? value : null
  }
  return row
}

function emptyRow(): LineupRow {
  return rowFrom({})
}

/** Quita duplicados de la MISMA persona dentro de un mismo día (defensa extra). */
function dedupeRows(rows: LineupRow[]): LineupRow[] {
  const seen = new Map<LineupDayKey, Set<string>>()
  for (const day of LINEUP_DAY_ORDER) seen.set(day, new Set())
  return rows.map((row) => {
    const next: LineupRow = rowFrom(row)
    for (const day of LINEUP_DAY_ORDER) {
      const key = lineupDay(row, day)
      if (key === null) {
        setLineupDay(next, day, null)
        continue
      }
      const set = seen.get(day)!
      if (set.has(key)) setLineupDay(next, day, null)
      else {
        set.add(key)
        setLineupDay(next, day, key)
      }
    }
    return next
  })
}

/**
 * Orden canónico: filas sin supervisor primero, filas con supervisor después,
 * preservando el orden relativo (partición ESTABLE). Garantiza que ningún
 * no-supervisor quede por debajo de la primera fila con supervisor.
 */
export function packRows(rows: LineupRow[], isSupervisor: IsSupervisor): LineupRow[] {
  const withoutSupervisor: LineupRow[] = []
  const withSupervisor: LineupRow[] = []
  for (const row of rows) {
    if (rowHasSupervisor(row, isSupervisor)) withSupervisor.push(row)
    else withoutSupervisor.push(row)
  }
  return [...withoutSupervisor, ...withSupervisor]
}

/** Filas exactas de LINEUP_SLOTS (rellena con nulos) + dedupe por día + zona. */
export function normalizeBoardPayload(
  payload: BoardPayload,
  isSupervisor: IsSupervisor = () => false,
): BoardPayload {
  const rows = Array.isArray(payload?.rows) ? payload.rows : []
  const clean: LineupRow[] = rows.map((row) => rowFrom(row))
  while (clean.length < LINEUP_SLOTS) clean.push(emptyRow())
  const deduped = dedupeRows(clean)
  const packed = packRows(deduped, isSupervisor)
  const onDuty = Array.isArray(payload?.onDuty)
    ? [...new Set(payload.onDuty.filter((key): key is string => typeof key === "string" && key.length > 0))]
    : []
  return { rows: packed, onDuty }
}

/** Coerción tolerante de `unknown` (payload leído de disco / semilla del cliente). */
export function coerceBoardPayload(raw: unknown): BoardPayload {
  const data = isRecord(raw) ? raw : {}
  const rowsRaw = Array.isArray(data.rows) ? data.rows : []
  const rows: LineupRow[] = rowsRaw.map((entry) => rowFrom(isRecord(entry) ? entry : {}))
  const onDutyRaw = Array.isArray(data.onDuty) ? data.onDuty : []
  const onDuty = onDutyRaw.filter(
    (key): key is string => typeof key === "string" && key.length > 0,
  )
  return normalizeBoardPayload({ rows, onDuty })
}

/**
 * Primera fila libre de una columna dentro de `[start, end)`. La celda propia
 * (`personKey`) cuenta como libre: si hay que reubicar a la persona, su celda
 * actual se libera al moverla.
 */
function firstFreeRowIndex(
  rows: LineupRow[],
  day: LineupDayKey,
  start: number,
  end: number,
  personKey: string,
): number | null {
  for (let i = start; i < end; i++) {
    const cell = lineupDay(rows[i], day)
    if (cell === null || cell === personKey) return i
  }
  return null
}

function indexOfPersonInDay(rows: LineupRow[], day: LineupDayKey, personKey: string): number {
  return rows.findIndex((row) => lineupDay(row, day) === personKey)
}

function clearPersonFromDay(rows: LineupRow[], day: LineupDayKey, personKey: string): boolean {
  let removed = false
  for (const row of rows) {
    if (lineupDay(row, day) === personKey) {
      setLineupDay(row, day, null)
      removed = true
    }
  }
  return removed
}

/**
 * Valida y aplica un `place` sobre `rows` (in-place). Devuelve false sin tocar
 * nada si la op no puede aplicarse (FWW o zona sin lugar).
 */
function applyPlace(
  rows: LineupRow[],
  op: Extract<BoardOp, { kind: "place" }>,
  isSupervisor: IsSupervisor,
): boolean {
  const { day, personKey, index } = op
  const currentIndex = indexOfPersonInDay(rows, day, personKey)

  const boundary = rows.findIndex((row) => rowHasSupervisor(row, isSupervisor))
  const hasSupervisor = boundary !== -1
  const supervisor = isSupervisor(personKey)
  // Sin supervisores aún, ambas zonas abarcan todo el tablero (packRows ancla
  // al supervisor abajo); con supervisores, usuario arriba y supervisor abajo.
  const zoneStart = supervisor ? (hasSupervisor ? boundary : 0) : 0
  const zoneEnd = supervisor ? rows.length : hasSupervisor ? boundary : rows.length

  const indexInBoard =
    Number.isInteger(index) && index >= 0 && index < rows.length
  const indexInZone = indexInBoard && index >= zoneStart && index < zoneEnd

  let target = index
  if (!indexInZone) {
    // Fuera de rango o fuera de la zona: primer libre de la zona preferida. Si
    // la zona está llena, se usa el primer libre del tablero (packRows vuelve
    // a garantizar el orden canónico tras el place).
    const freeInZone = firstFreeRowIndex(rows, day, zoneStart, zoneEnd, personKey)
    const freeAnywhere = firstFreeRowIndex(rows, day, 0, rows.length, personKey)
    const free = freeInZone ?? freeAnywhere
    if (free === null) return false
    target = free
  }

  const occupant = lineupDay(rows[target], day)
  // Primer-que-llega-gana: no se pisa a otra persona (op no aplica, sin MOVE).
  if (occupant !== null && occupant !== personKey) return false
  if (currentIndex === target) return true

  // MOVE: recién ahora se libera la celda actual y se coloca en el destino.
  if (currentIndex !== -1) setLineupDay(rows[currentIndex], day, null)
  setLineupDay(rows[target], day, personKey)
  return true
}

/**
 * Aplica UNA op sobre el payload (puro). Devuelve el payload resultante ya
 * normalizado y si hubo cambio respecto del input normalizado.
 */
export function applyGuardiasOp(
  payload: BoardPayload,
  op: BoardOp,
  isSupervisor: IsSupervisor = () => false,
): ApplyResult {
  const start = normalizeBoardPayload(payload, isSupervisor)
  const rows: LineupRow[] = start.rows.map((row) => ({ ...row }))
  const onDuty = new Set(start.onDuty)

  if (op.kind === "place") {
    if (typeof op.personKey === "string" && op.personKey.length > 0) {
      applyPlace(rows, op, isSupervisor)
    }
  } else if (op.kind === "remove") {
    clearPersonFromDay(rows, op.day, op.personKey)
  } else {
    const key = `${op.day}|${op.personKey}`
    if (op.on) onDuty.add(key)
    else onDuty.delete(key)
  }

  const result = normalizeBoardPayload({ rows, onDuty: [...onDuty] }, isSupervisor)
  return {
    payload: result,
    changed: JSON.stringify(start) !== JSON.stringify(result),
  }
}

/** Reduce de ops (swap/move = varias ops) reusando el mismo camino puro. */
export function applyGuardiasOps(
  payload: BoardPayload,
  ops: BoardOp[],
  isSupervisor: IsSupervisor = () => false,
): ApplyResult {
  let current = normalizeBoardPayload(payload, isSupervisor)
  let changed = false
  for (const op of ops) {
    const result = applyGuardiasOp(current, op, isSupervisor)
    current = result.payload
    changed = changed || result.changed
  }
  return { payload: current, changed }
}

/**
 * Detección PURA de un `place` perdido por celda ocupada: en el payload
 * autoritativo, la fila `index` del día pertenece a OTRA persona (primer-que-
 * llega-gana). Devuelve `false` si no es un `place`, si el índice cae fuera de
 * `[0, LINEUP_SLOTS)` (el clamp defensivo del server nunca debe producir un
 * aviso falso) o si la celda quedó vacía (no hay una clave distinta).
 */
export function isPlaceOccupied(payload: BoardPayload, op: BoardOp): boolean {
  if (op.kind !== "place") return false
  if (!Number.isInteger(op.index) || op.index < 0 || op.index >= LINEUP_SLOTS) {
    return false
  }
  const cell = lineupDay(payload.rows[op.index], op.day)
  return cell !== null && cell !== op.personKey
}

/**
 * Parser estricto de op remota (`unknown` → tipado). Errores en español: el
 * action los devuelve tal cual y nunca escupe un throw crudo al cliente.
 */
export function parseBoardOp(raw: unknown): BoardOp {
  if (!isRecord(raw)) throw new Error("Operación inválida")
  const kind = raw.kind
  if (kind !== "place" && kind !== "remove" && kind !== "toggle-onduty") {
    throw new Error("Operación desconocida")
  }
  const personKey = raw.personKey
  if (typeof personKey !== "string" || personKey.trim() === "") {
    throw new Error("Falta la persona de la operación")
  }
  const day = raw.day
  if (kind === "toggle-onduty") {
    if (typeof day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      throw new Error("Día inválido en la operación")
    }
    if (typeof raw.on !== "boolean") throw new Error("Estado de guardia inválido")
    return { kind, day, personKey, on: raw.on }
  }
  if (!isLineupDayKey(day)) throw new Error("Día inválido en la operación")
  if (kind === "place") {
    const index = raw.index
    if (typeof index !== "number" || !Number.isInteger(index) || index < 0) {
      throw new Error("Posición inválida en la operación")
    }
    return { kind, day, personKey, index }
  }
  return { kind, day, personKey }
}

// ---------------------------------------------------------------------------
// Ciclo de vida semanal (migration 068)
// ---------------------------------------------------------------------------

/** Clave del fin de semana efectivo: `sábado|domingo` (ISO). */
export function weekendKeyOf(saturdayISO: string, sundayISO: string): string {
  return `${saturdayISO}|${sundayISO}`
}

/**
 * `YYYY-MM-DD|YYYY-MM-DD` (finde normal) o `YYYY-MM-DD|YYYY-MM-DD|YYYY-MM-DD`
 * (ventana estirada por un feriado pegado: viernes o lunes). El parser es
 * tolerante: cualquier entrada que no cumpla devuelve false (nunca lanza).
 * El formato legacy de 2 partes sigue siendo válido.
 */
export function isValidWeekendKey(key: unknown): key is string {
  if (typeof key !== "string") return false
  const parts = key.split("|")
  // 2 = finde normal, 3..5 = ventana estirada (feriado y/o encuesta multi-día).
  if (parts.length < 2 || parts.length > 5) return false
  return parts.every((part) => isISODate(part))
}

/** Día real de la ventana de guardias. */
export type GuardiasDayKey = "friday" | "saturday" | "sunday" | "monday" | "tuesday"

/** Feriado pegado al finde que estira el armado. */
export type GuardiasExtraDay = "friday" | "monday"

export type GuardiasWindow = {
  /** Feriado pegado que estira la ventana; null = finde normal. */
  extraDay: GuardiasExtraDay | null
  /** Primera fecha de la ventana (ISO). */
  startDate: string
  /** Última fecha de la ventana (ISO); es la que decide si el finde terminó. */
  endDate: string
  /** Días reales de la ventana, en orden cronológico. */
  days: GuardiasDayKey[]
  /**
   * Fechas ISO reales de la ventana, en el mismo orden que `days`. NO es
   * necesariamente contiguo (ej. sáb/dom/mar sin lunes): por eso NO se puede
   * derivar como `startDate + index`.
   */
  dates: string[]
  /** Clave del finde: 2 partes (normal) o 3 partes (feriado pegado). */
  weekendKey: string
}

/**
 * Ventana de guardias automática: si el viernes o el lunes pegado al finde es
 * feriado, el armado se estira a 3 días (Vie..Dom o Sáb..Lun). PURO: el set de
 * feriados entra por parámetro (`getHolidaysSet` lo resuelve en el caller).
 *
 * Cuando ambos lados son feriado la ventana cubre Vie..Lun (4 días) y
 * `extraDay` reporta la extensión inicial (`friday`); `days` es la fuente
 * autoritativa de los días reales. Fechas inválidas → finde normal defensivo.
 */
export function resolveGuardiasWindow(
  saturdayISO: string,
  sundayISO: string,
  holidayDates: Set<string> = new Set(),
  pollExtraDates: ReadonlyArray<string> | string | null = null,
): GuardiasWindow {
  const normal: GuardiasWindow = {
    extraDay: null,
    startDate: saturdayISO,
    endDate: sundayISO,
    days: ["saturday", "sunday"],
    dates: [saturdayISO, sundayISO],
    weekendKey: weekendKeyOf(saturdayISO, sundayISO),
  }
  if (!isISODate(saturdayISO) || !isISODate(sundayISO)) return normal

  // Encuesta multi-día (2026-11-04, pedido Meli sáb 7 → mar 10): la ventana
  // puede estirarse por MÁS de un día. Acepta una lista de fechas además del
  // formato histórico de una sola (feriado pegado).
  const extras = new Set<string>(
    (Array.isArray(pollExtraDates) ? pollExtraDates : pollExtraDates ? [pollExtraDates] : []).filter((date) => isISODate(date)),
  )
  const marked = (date: string): boolean => holidayDates.has(date) || extras.has(date)

  const friday = addDays(saturdayISO, -1)
  const monday = addDays(sundayISO, 1)
  const tuesday = addDays(sundayISO, 2)
  const hasFriday = marked(friday)
  const hasMonday = marked(monday)
  // El martes estira si está marcado (feriado o día de la encuesta), aunque el
  // lunes NO lo esté: el pedido Meli puede pedir guardias un martes feriado
  // saltándose el lunes (que se trabaja normal). Antes exigía contigüidad con
  // el lunes, lo que impedía el caso sáb/dom/mar sin lunes.
  const hasTuesday = marked(tuesday)

  const entries: Array<[GuardiasDayKey, string]> = [
    ...(hasFriday ? ([["friday", friday]] as Array<[GuardiasDayKey, string]>) : []),
    ["saturday", saturdayISO],
    ["sunday", sundayISO],
    ...(hasMonday ? ([["monday", monday]] as Array<[GuardiasDayKey, string]>) : []),
    ...(hasTuesday ? ([["tuesday", tuesday]] as Array<[GuardiasDayKey, string]>) : []),
  ]
  if (entries.length === 2) return normal
  return {
    extraDay: hasFriday ? "friday" : hasMonday ? "monday" : null,
    startDate: entries[0]![1],
    endDate: entries[entries.length - 1]![1],
    days: entries.map(([key]) => key),
    dates: entries.map(([, date]) => date),
    weekendKey: entries.map(([, date]) => date).join("|"),
  }
}

/**
 * true si el finde ya terminó: hoy es posterior al domingo (regla de negocio:
 * desde el lunes el tablero queda vacío hasta la encuesta del finde siguiente).
 * Fechas inválidas → false (vista activa, nunca se rompe).
 */
export function isWeekendOver(todayISO: string, sundayISO: string): boolean {
  if (!isISODate(todayISO) || !isISODate(sundayISO)) return false
  return todayISO > sundayISO
}

// ---------------------------------------------------------------------------
// Historial read-only (T1) — agrupado puro de asignaciones por día
// ---------------------------------------------------------------------------

/** Asignación de historial ya resuelta con el nombre de la persona. */
export type GuardiasHistorialAssignment = {
  date: string
  personId: string
  displayName: string
  /** Supervisor de guardia ese día (migración 060); ausente = false. */
  isOnDuty?: boolean
}

/** Persona del historial por día, con su flag de guardia. */
export type GuardiasHistorialPerson = {
  personId: string
  displayName: string
  onDuty: boolean
}

export type GuardiasHistorialDay = {
  date: string
  /** Guardias regulares (no supervisores), ordenados por nombre. */
  users: GuardiasHistorialPerson[]
  /** Supervisores (incluye PMs, misma clasificación que el tablero), on-duty primero. */
  supervisors: GuardiasHistorialPerson[]
}

/**
 * Agrupa asignaciones (ya resueltas con nombre) por día para el historial
 * read-only de /guardias. Los días core (sáb/dom) SIEMPRE aparecen, aunque
 * estén vacíos; el viernes o el lunes pegado solo cuando tiene asignaciones
 * (no hay feriado que consultar: el historial muestra lo realmente trabajado).
 * Deduplica persona por día, separa usuarios de supervisores con el
 * clasificador recibido (la MISMA fuente que `packRows` en el tablero) y
 * ordena de forma determinista: usuarios por nombre; supervisores con el
 * "de guardia" primero y luego por nombre. Sin clasificador todo cae en
 * `users` (compatible con llamadas viejas). PURO: no toca la base.
 */
export function buildGuardiasHistorialDays(
  rows: GuardiasHistorialAssignment[],
  saturdayISO: string,
  sundayISO: string,
  isSupervisor: (personId: string) => boolean = () => false,
): GuardiasHistorialDay[] {
  if (!isISODate(saturdayISO) || !isISODate(sundayISO)) return []
  const start = saturdayISO <= sundayISO ? saturdayISO : sundayISO
  const end = saturdayISO <= sundayISO ? sundayISO : saturdayISO
  const lowerBound = addDays(start, -1)
  const upperBound = addDays(end, 1)

  const byDate = new Map<string, Map<string, GuardiasHistorialPerson>>()
  for (const row of rows) {
    if (row.date < lowerBound || row.date > upperBound) continue
    const people = byDate.get(row.date) ?? new Map<string, GuardiasHistorialPerson>()
    if (!people.has(row.personId)) {
      people.set(row.personId, {
        personId: row.personId,
        displayName: row.displayName,
        onDuty: row.isOnDuty === true,
      })
    }
    byDate.set(row.date, people)
  }

  const dates = [...eachDateInRange(start, end)]
  for (const extra of [lowerBound, upperBound]) {
    if (byDate.has(extra) && !dates.includes(extra)) dates.push(extra)
  }
  dates.sort()

  const byName = (a: GuardiasHistorialPerson, b: GuardiasHistorialPerson) =>
    a.displayName.localeCompare(b.displayName, "es")

  return dates.map((date) => {
    const people = [...(byDate.get(date) ?? new Map<string, GuardiasHistorialPerson>()).values()]
    return {
      date,
      users: people.filter((person) => !isSupervisor(person.personId)).sort(byName),
      supervisors: people
        .filter((person) => isSupervisor(person.personId))
        .sort((a, b) => Number(b.onDuty) - Number(a.onDuty) || byName(a, b)),
    }
  })
}
