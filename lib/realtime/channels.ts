/**
 * Realtime channel/event names shared by client AND server.
 *
 * Isomorphic on purpose: no node imports here, so the browser hook and the
 * server-only Soketi publisher read the same single source of truth.
 */

/** Single board room for the aggregated guardias view. */
export const GUARDIAS_CHANNEL = "presence-guardias-general"

/**
 * Server→clients board state push. Unprefixed on purpose: Pusher/Soketi only
 * lets browsers trigger `client-`-prefixed events, so this name is
 * server-only and cannot be forged by a client.
 */
export const GUARDIAS_BOARD_EVENT = "board-state"
