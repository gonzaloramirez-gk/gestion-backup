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

import { listGuardiasPreloadedUsers } from "@/lib/db/repos/users-switch"
import { normalizePersonName } from "@/lib/domain/person"
import {
  DEFAULT_BOARD_ID,
  applyBoardMutation,
  getBoardState,
} from "@/lib/db/repos/weekend-board-switch"
import { publishBoardState } from "@/lib/realtime/soketi-publish"
import {
  applyGuardiasOp,
  coerceBoardPayload,
  isPlaceOccupied,
  parseBoardOp,
  type BoardPayload,
} from "./guardias-board-core"
import { requireGuardiasUser } from "./guardias-auth"

export type GuardiasBoardResult =
  | {
      ok: true
      revision: number
      payload: BoardPayload
      /**
       * Additive: la op fue recibida pero no se aplicó como se esperaba. El
       * tablero YA se actualizó de forma autoritativa (por eso sigue `ok: true`),
       * pero el actor merece feedback específico en vez de ver su ficha
       * revertirse en silencio.
       *  - `"occupied"`: la celda pedida quedó en manos de otra persona.
       *  - `"contention"`: el CAS se agotó por ediciones simultáneas.
       */
      rejected?: "occupied" | "contention"
    }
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

/**
 * Claves `p:personId` del roster precargado de guardias (supervisores + PMs).
 * La MISMA fuente que el pool del cliente: así `packRows` ancla a los PMs en la
 * zona de supervisores idénticamente en ambos lados.
 */
async function loadGuardiasRosterPersonIds(): Promise<Set<string>> {
  const users = await listGuardiasPreloadedUsers()
  const ids = new Set<string>()
  for (const user of users) {
    const canonical = normalizePersonName(user.username)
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
    const rosterIds = await loadGuardiasRosterPersonIds()
    const state = await applyBoardMutation(
      (payload) =>
        applyGuardiasOp(payload, op, (key) => rosterIds.has(personIdOfKey(key))),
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
    // Feedback de rechazo (additive, `ok: true`: el tablero YA es autoritativo).
    // Contention gana: el CAS se agotó y la op nunca llegó a resolverse.
    //
    // `!state.changed` es OBLIGATORIO antes de mirar la celda: `applyPlace`
    // puede APLICAR el place reubicándolo (drop fuera de la zona preferida →
    // primer libre de la zona), y en ese caso la celda del índice original
    // queda en manos de otra persona aunque la colocación SÍ ocurrió. Mirar
    // sólo la celda daría un "ese lugar ya se ocupó" falso. Con `changed` en
    // true la op se aplicó: nunca es un rechazo.
    const rejected: "occupied" | "contention" | undefined =
      state.reason === "contention"
        ? "contention"
        : !state.changed && isPlaceOccupied(state.payload, op)
          ? "occupied"
          : undefined
    return rejected
      ? { ok: true, revision: state.revision, payload: state.payload, rejected }
      : { ok: true, revision: state.revision, payload: state.payload }
  } catch (error) {
    return toError(error)
  }
}
