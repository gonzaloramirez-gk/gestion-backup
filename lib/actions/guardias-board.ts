"use server"

/**
 * Server actions del tablero de guardias server-authoritative (migration 067).
 *
 * El cliente nunca converge por ops P2P: cada mutación local se aplica
 * optimista y viaja acá. El servidor reaplica la op con CAS sobre
 * `weekend_board_state` y devuelve `{ ok, revision, payload }` autoritativo.
 * El polling de revisión solo transporta metadatos.
 */
import { after } from "next/server"

import { listUsersByRole } from "@/lib/db/repos/users"
import { normalizePersonName } from "@/lib/domain/person"
import {
  DEFAULT_BOARD_ID,
  applyBoardMutation,
  getBoardState,
} from "@/lib/db/repos/weekend-board"
import { publishBoardState } from "@/lib/realtime/soketi-publish"
import {
  applyGuardiasOp,
  coerceBoardPayload,
  parseBoardOp,
  type BoardPayload,
} from "./guardias-board-core"
import { requireGuardiasUser } from "./guardias-auth"

export type GuardiasBoardResult =
  | { ok: true; revision: number; payload: BoardPayload }
  | { ok: false; error: string }

export type GuardiasBoardRevisionResult =
  | { ok: true; revision: number }
  | { ok: false; error: string }

function toError(error: unknown): { ok: false; error: string } {
  return {
    ok: false,
    error: error instanceof Error ? error.message : "Error inesperado",
  }
}

/** Claves `p:personId` de los supervisores del sistema (roster del server). */
async function loadSupervisorPersonIds(): Promise<Set<string>> {
  const supervisors = await listUsersByRole("supervisor").catch(() => [])
  const ids = new Set<string>()
  for (const supervisor of supervisors) {
    const canonical = normalizePersonName(supervisor.username)
    if (canonical) ids.add(canonical)
  }
  return ids
}

function personIdOfKey(key: string): string {
  return key.startsWith("p:") ? key.slice(2) : key
}

/**
 * Estado completo del tablero. `seed` (opcional) solo aplica en la creación:
 * el primer cliente inicializa el tablero con el armado que ya veía la UI.
 */
export async function getGuardiasBoardStateAction(
  seed?: unknown,
): Promise<GuardiasBoardResult> {
  try {
    await requireGuardiasUser()
    const initial = seed === undefined ? undefined : coerceBoardPayload(seed)
    const state = await getBoardState(DEFAULT_BOARD_ID, initial)
    return { ok: true, revision: state.revision, payload: state.payload }
  } catch (error) {
    return toError(error)
  }
}

/** Chequeo barato de revisión para el polling (sin payload). */
export async function getGuardiasBoardRevisionAction(): Promise<GuardiasBoardRevisionResult> {
  try {
    await requireGuardiasUser()
    const state = await getBoardState(DEFAULT_BOARD_ID)
    return { ok: true, revision: state.revision }
  } catch (error) {
    return toError(error)
  }
}

/** Aplica una op con CAS y devuelve el estado autoritativo resultante. */
export async function applyGuardiasBoardOpAction(
  rawOp: unknown,
): Promise<GuardiasBoardResult> {
  try {
    await requireGuardiasUser()
    const op = parseBoardOp(rawOp)
    const supervisorIds = await loadSupervisorPersonIds()
    const state = await applyBoardMutation(
      (payload) =>
        applyGuardiasOp(payload, op, (key) => supervisorIds.has(personIdOfKey(key))),
      DEFAULT_BOARD_ID,
    )
    // Push autoritativo SOLO cuando el CAS realmente escribió: el actor ya
    // recibe el payload en esta respuesta, los demás clientes lo adoptan al
    // instante. `after()` no bloquea ni puede fallar la respuesta y
    // `publishBoardState` nunca lanza (best-effort): sin envs de Soketi es un
    // no-op y el tablero degrada a polling como siempre.
    if (state.changed) {
      const { revision, payload } = state
      try {
        after(async () => {
          await publishBoardState({ revision, payload })
        })
      } catch {
        // Programar el push es best-effort: un fallo del scheduler (p. ej.
        // fuera de un request scope) JAMÁS puede afectar la mutación.
      }
    }
    return { ok: true, revision: state.revision, payload: state.payload }
  } catch (error) {
    return toError(error)
  }
}
