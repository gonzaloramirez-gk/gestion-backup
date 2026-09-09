/**
 * Guardias Finde — convergent shared grid (op-based, single global state).
 *
 * Single source of truth: the shared grid is a set of stable cells
 * (`sab:<index>` / `dom:<index>`) plus on-duty flags per (`date|personKey`).
 * Every cell carries `{personKey|null, v:{lamport, actor}, actorName}`.
 * All clients process the SAME log of granular ops in a deterministic,
 * order-independent way: each client applies an op iff `op.v > cell.v`
 * (Lamport clock + actor tiebreak). No queues, no mine-vs-theirs.
 *
 * Visual order is deterministic: rows are positional (`index` order) via
 * `cellsToRows`, identical in every client given the same cells + quotas.
 * Day-guard rejection is deterministic in every client.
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

export type SetCellOp = {
  kind: "set-cell"
  cellId: string
  personKey: string | null
  v: CellVersion
  actorName: string
}

export type ToggleOnDutyOp = {
  kind: "toggle-onduty"
  personKey: string
  day: string
  on: boolean
  v: CellVersion
  actorName: string
}

export type GuardOp = SetCellOp | ToggleOnDutyOp

const MISSING_VERSION: CellVersion = { lamport: -1, actor: "" }

/** Total order for versions: higher Lamport wins, tie broken by actor id. */
export function compareVersion(a: CellVersion, b: CellVersion): number {
  if (a.lamport !== b.lamport) return a.lamport < b.lamport ? -1 : 1
  if (a.actor === b.actor) return 0
  return a.actor < b.actor ? -1 : 1
}

/** `sab:3` / `dom:12` — stable positional cell ids. */
export function cellIdFor(day: "sab" | "dom", index: number): string {
  return `${day}:${index}`
}

export function parseCellId(cellId: string): { day: "sab" | "dom"; index: number } | null {
  const sep = cellId.indexOf(":")
  if (sep === -1) return null
  const day = cellId.slice(0, sep)
  if (day !== "sab" && day !== "dom") return null
  const index = Number(cellId.slice(sep + 1))
  if (!Number.isInteger(index) || index < 0 || index > 500) return null
  return { day, index }
}

/** Calendar date behind a positional cell id. */
export function dateForCellId(cellId: string, saturdayDate: string, sundayDate: string): string | null {
  const parsed = parseCellId(cellId)
  if (!parsed) return null
  return parsed.day === "sab" ? saturdayDate : sundayDate
}

export function dayPrefixForDate(
  date: string,
  saturdayDate: string,
  sundayDate: string,
): "sab" | "dom" | null {
  if (date === saturdayDate) return "sab"
  if (date === sundayDate) return "dom"
  return null
}

/**
 * Deterministic rows from positional cells. Same input (cells + quotas) in
 * every client → identical rows and numbering. Holes are preserved (no
 * compaction); only the tail is trimmed to `max(quota,20)` plus one spare
 * empty row, mirroring the legacy layout.
 */
export function cellsToRows(
  cells: Map<string, CellState>,
  quotaSab: number,
  quotaDom: number,
): LineupRow[] {
  let maxOccupied = -1
  for (const [id, cell] of cells) {
    if (cell.personKey === null) continue
    const parsed = parseCellId(id)
    if (!parsed) continue
    if (parsed.index > maxOccupied) maxOccupied = parsed.index
  }
  const minRows = Math.max(Number.isFinite(quotaSab) ? quotaSab : 0, Number.isFinite(quotaDom) ? quotaDom : 0, 20)
  const total = Math.max(minRows, maxOccupied + 1)
  const rows: LineupRow[] = []
  for (let i = 0; i < total; i++) {
    rows.push({
      sab: cells.get(`sab:${i}`)?.personKey ?? null,
      dom: cells.get(`dom:${i}`)?.personKey ?? null,
    })
  }
  const hasEmptySab = rows.some((row) => row.sab === null)
  const hasEmptyDom = rows.some((row) => row.dom === null)
  if (!hasEmptySab || !hasEmptyDom) rows.push({ sab: null, dom: null })
  return rows
}

/** Packed deterministic layout for a fresh snapshot (both-days first). */
export function packKeysToRows(
  sabKeys: string[],
  domKeys: string[],
  quotaSab: number,
  quotaDom: number,
): LineupRow[] {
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
  const minRows = Math.max(quotaSab, quotaDom, 20, rows.length)
  while (rows.length < minRows) rows.push({ sab: null, dom: null })
  const hasEmptySab = rows.some((row) => row.sab === null)
  const hasEmptyDom = rows.some((row) => row.dom === null)
  if (!hasEmptySab || !hasEmptyDom) rows.push({ sab: null, dom: null })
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

/** LWW guard for a positional cell (no day-guard here — caller validates). */
export function shouldApplySetCell(
  cells: Map<string, CellState>,
  op: SetCellOp,
): boolean {
  if (!parseCellId(op.cellId)) return false
  const existing = cells.get(op.cellId)
  const existingV = existing?.v ?? MISSING_VERSION
  return compareVersion(op.v, existingV) > 0
}

/** LWW guard for an on-duty flag. */
export function shouldApplyToggle(
  onDuty: Map<string, OnDutyState>,
  op: ToggleOnDutyOp,
): boolean {
  const key = `${op.day}|${op.personKey}`
  const existing = onDuty.get(key)
  const existingV = existing?.v ?? MISSING_VERSION
  return compareVersion(op.v, existingV) > 0
}

/** Runtime validation for ops arriving over the socket (narrow `unknown`). */
export function parseGuardOp(raw: unknown): GuardOp | null {
  if (!raw || typeof raw !== "object") return null
  const data = raw as Record<string, unknown>
  const vRaw = data.v as { lamport?: unknown; actor?: unknown } | undefined
  const lamport = typeof vRaw?.lamport === "number" ? vRaw.lamport : NaN
  const actor = typeof vRaw?.actor === "string" ? vRaw.actor : ""
  if (!Number.isFinite(lamport) || !actor) return null
  const actorName = typeof data.actorName === "string" && data.actorName ? data.actorName : "Otro supervisor"
  const v: CellVersion = { lamport: Math.floor(lamport), actor }
  if (data.kind === "set-cell") {
    if (typeof data.cellId !== "string" || !parseCellId(data.cellId)) return null
    const personKey = data.personKey
    if (personKey !== null && typeof personKey !== "string") return null
    return { kind: "set-cell", cellId: data.cellId, personKey, v, actorName }
  }
  if (data.kind === "toggle-onduty") {
    if (typeof data.personKey !== "string" || !data.personKey) return null
    if (typeof data.day !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(data.day)) return null
    if (typeof data.on !== "boolean") return null
    return { kind: "toggle-onduty", personKey: data.personKey, day: data.day, on: data.on, v, actorName }
  }
  return null
}
