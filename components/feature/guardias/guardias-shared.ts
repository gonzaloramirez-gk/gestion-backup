/**
 * Guardias Finde — shared board grid helpers.
 *
 * El estado autoritativo vive en el servidor (tabla `weekend_board_state`,
 * ver `lib/actions/guardias-board-core.ts`): el cliente solo renderiza las
 * filas posicionales (`sab:<índice>` / `dom:<índice>`) y los flags on-duty
 * (`fecha|clave`). Estas utilidades convierten entre payload posicional y el
 * modelo de render (Map de celdas + Map de on-duty), y firman el borrador.
 *
 * Identifiers and comments stay in English; user-facing strings (outside
 * this module) stay in neutral Spanish.
 */

export type CellVersion = { lamport: number; actor: string }

/**
 * Claves de columna del armado. `sab`/`dom` son las históricas; `vie`/`lun`
 * son el día extra por feriado pegado (T6). El payload guarda las cuatro para
 * que la serialización sea determinista y el legacy `{sab,dom}` siga cargando.
 */
export type LineupDayKey = "vie" | "sab" | "dom" | "lun" | "mar"

/** Orden canónico de columnas (cronológico en la ventana estirada). */
export const LINEUP_DAY_ORDER: readonly LineupDayKey[] = ["vie", "sab", "dom", "lun", "mar"]

export type LineupRow = {
  sab: string | null
  dom: string | null
  /** Día extra (viernes feriado). Opcional para mantener cargable el legacy. */
  vie?: string | null
  /** Día extra (lunes feriado o encuesta multi-día). Opcional (legacy). */
  lun?: string | null
  /** Día extra (martes de la encuesta multi-día). Opcional (legacy). */
  mar?: string | null
}

/** Lectura tolerante de una columna del armado (undefined/"" → null). */
export function lineupDay(row: LineupRow | undefined, day: LineupDayKey): string | null {
  const value = row?.[day]
  return typeof value === "string" && value.length > 0 ? value : null
}

/** Escritura de una columna del armado. */
export function setLineupDay(row: LineupRow, day: LineupDayKey, value: string | null): void {
  row[day] = value
}

export type CellState = {
  personKey: string | null
  v: CellVersion
  actorName: string
}

export type OnDutyState = {
  on: boolean
  v: CellVersion
  actorName: string
}

/**
 * Baseline persistido por el Guardar (claves por columna del armado:
 * `p:personId` en vie/sab/dom/lun) + flags on-duty (`fecha|p:personId`). El
 * board compara su grilla contra esto para calcular `dirty`.
 */
export type SavedBaseline = {
  /** Claves asignadas por cada columna del armado. */
  days: Record<LineupDayKey, string[]>
  duty: string[]
}

/**
 * Capacidad FIJA del armado: 20 lugares por día (sábado y domingo), sin
 * configuración. No se agregan filas extra: si una columna se llena, no
 * entran más personas ese día.
 */
export const LINEUP_SLOTS = 20

/** `vie:3` / `sab:3` / `dom:12` / `lun:7` — stable positional cell ids. */
function parsePositionalCellId(cellId: string): { day: LineupDayKey; index: number } | null {
  const sep = cellId.indexOf(":")
  if (sep === -1) return null
  const day = cellId.slice(0, sep)
  if (
    day !== "vie" &&
    day !== "sab" &&
    day !== "dom" &&
    day !== "lun" &&
    day !== "mar"
  )
    return null
  const index = Number(cellId.slice(sep + 1))
  if (!Number.isInteger(index) || index < 0 || index > 500) return null
  return { day, index }
}

/**
 * Deterministic rows from positional cells. Same input (cells) in every client
 * → identical rows and numbering. Holes are preserved (no compaction); the
 * grid always renders LINEUP_SLOTS rows. All four columns are materialized so
 * legacy two-day cells stay loadable (extra columns default to null).
 */
export function cellsToRows(cells: Map<string, CellState>): LineupRow[] {
  let maxOccupied = -1
  for (const [id, cell] of cells) {
    if (cell.personKey === null) continue
    const parsed = parsePositionalCellId(id)
    if (!parsed) continue
    if (parsed.index > maxOccupied) maxOccupied = parsed.index
  }
  const total = Math.max(LINEUP_SLOTS, maxOccupied + 1)
  const rows: LineupRow[] = []
  for (let i = 0; i < total; i++) {
    rows.push({
      vie: cells.get(`vie:${i}`)?.personKey ?? null,
      sab: cells.get(`sab:${i}`)?.personKey ?? null,
      dom: cells.get(`dom:${i}`)?.personKey ?? null,
      lun: cells.get(`lun:${i}`)?.personKey ?? null,
      mar: cells.get(`mar:${i}`)?.personKey ?? null,
    })
  }
  return rows
}

/** Packed deterministic layout for a fresh snapshot (both-days first), padded to LINEUP_SLOTS. */
export function packKeysToRows(sabKeys: string[], domKeys: string[]): LineupRow[] {
  const domSet = new Set(domKeys)
  const bothInSabOrder = sabKeys.filter((key) => domSet.has(key))
  const bothSet = new Set(bothInSabOrder)
  const sabOnly = sabKeys.filter((key) => !bothSet.has(key))
  const domOnly = domKeys.filter((key) => !bothSet.has(key))
  const rows: LineupRow[] = []
  for (const key of bothInSabOrder) rows.push({ vie: null, sab: key, dom: key, lun: null })
  const tail = Math.max(sabOnly.length, domOnly.length)
  for (let i = 0; i < tail; i++) {
    rows.push({ vie: null, sab: sabOnly[i] ?? null, dom: domOnly[i] ?? null, lun: null })
  }
  while (rows.length < LINEUP_SLOTS) rows.push({ vie: null, sab: null, dom: null, lun: null })
  return rows
}

/** Snapshot rows → positional cells with a single shared version. */
export function snapshotRowsToCells(
  rows: LineupRow[],
  v: CellVersion,
  actorName: string,
): Map<string, CellState> {
  const cells = new Map<string, CellState>()
  rows.forEach((row, index) => {
    for (const day of LINEUP_DAY_ORDER) {
      const personKey = typeof row?.[day] === "string" ? (row[day] as string) : null
      cells.set(`${day}:${index}`, { personKey, v: { ...v }, actorName })
    }
  })
  return cells
}

/** Snapshot `date|key` on-duty list → versioned map (on = true). */
export function snapshotDutyToMap(
  onDutyKeys: string[],
  v: CellVersion,
  actorName: string,
): Map<string, OnDutyState> {
  const map = new Map<string, OnDutyState>()
  for (const key of onDutyKeys) {
    if (typeof key !== "string" || key.length === 0) continue
    map.set(key, { on: true, v: { ...v }, actorName })
  }
  return map
}

/** Deterministic signature for persist dedupe (sorted, no Map order effects). */
export function gridSig(cells: Map<string, CellState>, onDuty: Map<string, OnDutyState>): string {
  const cellEntries = [...cells.entries()]
    .filter(([, cell]) => cell.personKey !== null)
    .map(([id, cell]) => `${id}=${cell.personKey ?? ""}@${cell.v.lamport}:${cell.v.actor}`)
    .sort()
  const dutyEntries = [...onDuty.entries()]
    .filter(([, state]) => state.on === true)
    .map(([key, state]) => `${key}@${state.v.lamport}:${state.v.actor}`)
    .sort()
  return JSON.stringify({ cells: cellEntries, duty: dutyEntries })
}
