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

export type LineupRow = { sab: string | null; dom: string | null }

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
 * Baseline persistido por el Guardar (mismas claves que el board:
 * `p:personId` en sab/dom y `fecha|p:personId` en duty). El board compara su
 * grilla contra esto para calcular `dirty`.
 */
export type SavedBaseline = {
  sab: string[]
  dom: string[]
  duty: string[]
  quotaSab: number
  quotaDom: number
}

/**
 * Capacidad FIJA del armado: 20 lugares por día (sábado y domingo), sin
 * configuración. No se agregan filas extra: si una columna se llena, no
 * entran más personas ese día.
 */
export const LINEUP_SLOTS = 20

/** `sab:3` / `dom:12` — stable positional cell ids (module-internal). */
function parsePositionalCellId(cellId: string): { day: "sab" | "dom"; index: number } | null {
  const sep = cellId.indexOf(":")
  if (sep === -1) return null
  const day = cellId.slice(0, sep)
  if (day !== "sab" && day !== "dom") return null
  const index = Number(cellId.slice(sep + 1))
  if (!Number.isInteger(index) || index < 0 || index > 500) return null
  return { day, index }
}

/**
 * Deterministic rows from positional cells. Same input (cells) in every client
 * → identical rows and numbering. Holes are preserved (no compaction); the
 * grid always renders LINEUP_SLOTS rows.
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
      sab: cells.get(`sab:${i}`)?.personKey ?? null,
      dom: cells.get(`dom:${i}`)?.personKey ?? null,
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
  for (const key of bothInSabOrder) rows.push({ sab: key, dom: key })
  const tail = Math.max(sabOnly.length, domOnly.length)
  for (let i = 0; i < tail; i++) {
    rows.push({ sab: sabOnly[i] ?? null, dom: domOnly[i] ?? null })
  }
  while (rows.length < LINEUP_SLOTS) rows.push({ sab: null, dom: null })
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
    const sab = typeof row?.sab === "string" ? row.sab : null
    const dom = typeof row?.dom === "string" ? row.dom : null
    cells.set(`sab:${index}`, { personKey: sab, v: { ...v }, actorName })
    cells.set(`dom:${index}`, { personKey: dom, v: { ...v }, actorName })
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
