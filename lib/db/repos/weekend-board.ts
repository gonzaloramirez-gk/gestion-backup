/**
 * Tablero de guardias — estado autoritativo (migration 067) + ciclo de vida
 * semanal (migration 068).
 *
 * UNA fila por tablero con `payload` JSON + `revision` monótona. La escritura
 * es CAS por `revision`: leer → mutar en JS → `UPDATE ... WHERE revision = ?`;
 * si `rowsAffected === 0` otro escritor ganó la carrera y se reintenta con el
 * estado fresco. SIN `transaction()` (libsql deja conexión huérfana — ver
 * comentario en supervisor-vacations): statements autocommit + CAS + retry.
 */
import { mutate, queryOne } from "../query"
import type { InValue } from "@libsql/client"
import type { WeekendBoardStateRow } from "../schema"
import { LINEUP_SLOTS } from "@/components/feature/guardias/guardias-shared"
import {
  normalizeBoardPayload,
  coerceBoardPayload,
  isValidWeekendKey,
  type BoardPayload,
} from "@/lib/actions/guardias-board-core"
import { deleteAllManualCandidates } from "./weekend"

/** Tablero único del armado agregado de guardias. */
export const DEFAULT_BOARD_ID = "guardias"

const CAS_MAX_ATTEMPTS = 8
const BUSY_MAX_RETRIES = 6
const BUSY_BASE_DELAY_MS = 20

export type BoardState = {
  payload: BoardPayload
  revision: number
  /** true SOLO cuando applyBoardMutation escribió (UPDATE ganador del CAS). */
  changed: boolean
  /**
   * Motivo cuando NO hubo escritura: `"noop"` si el mutator no cambió nada,
   * `"contention"` si el CAS se agotó sin ganar. Ausente cuando `changed` es
   * true.
   */
  reason?: "noop" | "contention"
}

function emptyPayload(): BoardPayload {
  return {
    rows: Array.from({ length: LINEUP_SLOTS }, () => ({
      vie: null,
      sab: null,
      dom: null,
      lun: null,
      mar: null,
    })),
    onDuty: [],
  }
}

function isBusyError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("database is locked")
}

function busyDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, BUSY_BASE_DELAY_MS * (attempt + 1)))
}

/** Statement autocommit con retry acotado por SQLITE_BUSY (nunca transaction()). */
async function mutateWithBusyRetry(sql: string, args: InValue[] = []): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await mutate(sql, args)
    } catch (error) {
      if (isBusyError(error) && attempt < BUSY_MAX_RETRIES) {
        await busyDelay(attempt)
        continue
      }
      throw error
    }
  }
}

function parseStored(row: WeekendBoardStateRow): BoardState {
  return {
    payload: coerceBoardPayload(safeJson(row.payload)),
    revision: Number(row.revision) || 0,
    changed: false,
  }
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return null
  }
}

/**
 * Estado del tablero. Si no existe lo crea: con `seed` (primer render del
 * cliente, para no perder el armado ya guardado) o vacío (20 filas nulas).
 * El `INSERT ... ON CONFLICT DO NOTHING` hace la creación idempotente.
 */
export async function getBoardState(
  boardId = DEFAULT_BOARD_ID,
  seed?: BoardPayload,
): Promise<BoardState> {
  const row = await queryOne<WeekendBoardStateRow>(
    "SELECT * FROM weekend_board_state WHERE id = ?",
    [boardId],
  )
  if (row) return parseStored(row)

  const payload = seed ? normalizeBoardPayload(seed) : emptyPayload()
  await mutateWithBusyRetry(
    `INSERT INTO weekend_board_state (id, payload, revision, updated_at)
     VALUES (?, ?, 0, ?)
     ON CONFLICT (id) DO NOTHING`,
    [boardId, JSON.stringify(payload), new Date().toISOString()],
  )

  const created = await queryOne<WeekendBoardStateRow>(
    "SELECT * FROM weekend_board_state WHERE id = ?",
    [boardId],
  )
  if (created) return parseStored(created)
  return { payload, revision: 0, changed: false }
}

/**
 * Aplica una mutación con CAS. El mutator recibe el payload vigente y devuelve
 * el nuevo payload + `changed`; si `changed === false` no se escribe ni avanza
 * la revisión. Ante colisión (otro escritor ganó) se relee y reintenta hasta
 * `CAS_MAX_ATTEMPTS`, devolviendo el estado final (autoritativo).
 */
export async function applyBoardMutation(
  mutator: (payload: BoardPayload) => { payload: BoardPayload; changed: boolean },
  boardId = DEFAULT_BOARD_ID,
): Promise<BoardState> {
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const current = await getBoardState(boardId)
    const result = mutator(current.payload)
    if (!result.changed) {
      return {
        payload: result.payload,
        revision: current.revision,
        changed: false,
        reason: "noop",
      }
    }
    const nextRevision = current.revision + 1
    const rows = await mutateWithBusyRetry(
      `UPDATE weekend_board_state
          SET payload = ?, revision = ?, updated_at = ?
        WHERE id = ? AND revision = ?`,
      [
        JSON.stringify(result.payload),
        nextRevision,
        new Date().toISOString(),
        boardId,
        current.revision,
      ],
    )
    if (rows > 0) {
      return { payload: result.payload, revision: nextRevision, changed: true }
    }
    // CAS perdido: otro escritor cambió la revisión; se reintenta con el estado fresco.
  }
  // CAS agotado: se devuelve el estado autoritativo sin haber escrito.
  const final = await getBoardState(boardId)
  return { ...final, reason: "contention" }
}

// ---------------------------------------------------------------------------
// Ciclo de vida semanal (migration 068)
// ---------------------------------------------------------------------------

export type WeekendLifecycleInput = {
  /** Fin de semana efectivo que la página está mostrando: `sábado|domingo` (ISO). */
  weekendKey: string
  /** true cuando hoy es posterior al domingo (el finde terminó). */
  weekendOver: boolean
}

/** Metadatos de ciclo de vida del tablero (para diagnóstico/tests). */
export async function getBoardLifecycle(
  boardId = DEFAULT_BOARD_ID,
): Promise<{ weekendKey: string | null; cleanedWeekendKey: string | null } | null> {
  const row = await queryOne<WeekendBoardStateRow>(
    "SELECT * FROM weekend_board_state WHERE id = ?",
    [boardId],
  )
  if (!row) return null
  return {
    weekendKey: row.weekend_key ?? null,
    cleanedWeekendKey: row.cleaned_weekend_key ?? null,
  }
}

/**
 * Ciclo de vida semanal del tablero. Se ejecuta en el primer read de
 * /guardias, antes de renderizar. Idempotente y seguro de correr N veces:
 *
 * - **Scope por finde**: si el `weekend_key` guardado difiere del efectivo, el
 *   payload viejo se resetea (mismas `LINEUP_SLOTS` filas nulas) para que un
 *   tablero de un finde viejo no se muestre en el nuevo. Un `weekend_key` NULL
 *   (fila creada antes de la migración 068) se ADOPTA sin resetear: preserva el
 *   armado en curso al desplegar a mitad de finde.
 * - **Limpieza de finde terminado**: cuando `weekendOver`, borra TODOS los
 *   candidatos manuales y resetea el payload, UNA sola vez por finde (guard en
 *   `cleaned_weekend_key`). Si la fila no existe todavía, no hace nada: el
 *   tablero la crea al primer render con la semilla del cliente.
 *
 * NUNCA toca `weekend_assignments`: es la fuente de "quién trabajó el finde
 * pasado" para los colores de sugerencia.
 *
 * Devuelve el resultado del ciclo: `null` cuando no había nada que hacer (sin
 * fila, key inválida o finde ya adoptado/limpiado). `changed: true` SOLO cuando
 * este proceso ganó el UPDATE del CAS, junto con la `revision` y el `payload`
 * resultantes para que el caller pueda publicarlos por realtime. Un CAS agotado
 * devuelve el estado autoritativo con `changed: false`.
 */
export type WeekendLifecycleOutcome = {
  changed: boolean
  revision: number
  payload: BoardPayload
}

export async function ensureWeekendLifecycle(
  input: WeekendLifecycleInput,
  boardId = DEFAULT_BOARD_ID,
): Promise<WeekendLifecycleOutcome | null> {
  const { weekendKey, weekendOver } = input
  if (!isValidWeekendKey(weekendKey)) return null

  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const row = await queryOne<WeekendBoardStateRow>(
      "SELECT * FROM weekend_board_state WHERE id = ?",
      [boardId],
    )
    if (!row) return null

    const storedKey = row.weekend_key ?? null
    const cleanedKey = row.cleaned_weekend_key ?? null
    const keyUninitialized = storedKey === null
    const scopeChanged = storedKey !== null && storedKey !== weekendKey
    const endedCleanupPending = weekendOver && cleanedKey !== weekendKey
    if (!keyUninitialized && !scopeChanged && !endedCleanupPending) return null

    // 1) Candidatos manuales: se borran EXACTAMENTE una vez por finde terminado.
    if (endedCleanupPending) {
      await deleteAllManualCandidates()
    }

    // 2) Payload: se resetea al cambiar el finde o al terminar el finde vigente.
    const shouldResetPayload = scopeChanged || endedCleanupPending
    const currentPayload = coerceBoardPayload(safeJson(row.payload))
    const nextPayload = shouldResetPayload ? emptyPayload() : currentPayload
    const currentRevision = Number(row.revision) || 0
    const nextRevision = currentRevision + 1
    const rows = await mutateWithBusyRetry(
      `UPDATE weekend_board_state
          SET payload = ?, revision = ?, weekend_key = ?, cleaned_weekend_key = ?, updated_at = ?
        WHERE id = ? AND revision = ?`,
      [
        JSON.stringify(nextPayload),
        nextRevision,
        weekendKey,
        endedCleanupPending ? weekendKey : cleanedKey,
        new Date().toISOString(),
        boardId,
        currentRevision,
      ],
    )
    if (rows > 0) {
      return { changed: true, revision: nextRevision, payload: nextPayload }
    }
    // CAS perdido: otro lector/escritor cambió la revisión; se reintenta.
  }
  // CAS agotado: no se escribió. Se reporta el estado autoritativo sin cambio
  // (el caller NO publica); el próximo read reintenta el ciclo.
  const finalRow = await queryOne<WeekendBoardStateRow>(
    "SELECT * FROM weekend_board_state WHERE id = ?",
    [boardId],
  )
  if (!finalRow) return null
  return {
    changed: false,
    revision: Number(finalRow.revision) || 0,
    payload: coerceBoardPayload(safeJson(finalRow.payload)),
  }
}
