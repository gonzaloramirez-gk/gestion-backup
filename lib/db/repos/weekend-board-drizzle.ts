/**
 * Guardia board — Drizzle (Supabase Postgres) parallel.
 *
 * One-to-one mirror of lib/db/repos/weekend-board.ts: authoritative board
 * state (one row per board, JSON payload + monotonic revision) + weekly
 * lifecycle. Writes are CAS on revision: read -> mutate in JS ->
 * conditional UPDATE. The CAS win is detected by re-reading the row (no
 * rowCount reliance): when the stored revision advanced to nextRevision,
 * this writer won. No transactions (same rule as the original). The libsql
 * functions stay the live path — nothing here is called by production code
 * yet (see lib/db/driver.ts).
 */
import { and, eq } from "drizzle-orm";

import { getDrizzleDb } from "../drizzle";
import { weekendBoardState } from "../drizzle-schema";
import { LINEUP_SLOTS } from "@/components/feature/guardias/guardias-shared";
import {
  normalizeBoardPayload,
  coerceBoardPayload,
  isValidWeekendKey,
  type BoardPayload,
} from "@/lib/actions/guardias-board-core";
import { deleteAllManualCandidatesDrizzle } from "./weekend-drizzle";
import type {
  BoardState,
  WeekendLifecycleInput,
  WeekendLifecycleOutcome,
} from "./weekend-board";

export { DEFAULT_BOARD_ID, type BoardState, type WeekendLifecycleInput, type WeekendLifecycleOutcome } from "./weekend-board";
import { DEFAULT_BOARD_ID } from "./weekend-board";

const CAS_MAX_ATTEMPTS = 8;

type BoardRow = typeof weekendBoardState.$inferSelect;

function emptyPayload(): BoardPayload {
  return {
    rows: Array.from({ length: LINEUP_SLOTS }, () => ({ sab: null, dom: null })),
    onDuty: [],
  };
}

function parseStored(row: BoardRow): BoardState {
  return {
    payload: coerceBoardPayload(safeJson(row.payload)),
    revision: Number(row.revision) || 0,
    changed: false,
  };
}

function safeJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** Board state. Creates it (seeded or empty) when missing — idempotent. */
export async function getBoardStateDrizzle(
  boardId = DEFAULT_BOARD_ID,
  seed?: BoardPayload,
): Promise<BoardState> {
  const db = getDrizzleDb();
  const rows = await db.select().from(weekendBoardState).where(eq(weekendBoardState.id, boardId));
  if (rows[0]) return parseStored(rows[0]);

  const payload = seed ? normalizeBoardPayload(seed) : emptyPayload();
  await db
    .insert(weekendBoardState)
    .values({ id: boardId, payload: JSON.stringify(payload), revision: 0, updatedAt: new Date().toISOString() })
    .onConflictDoNothing({ target: weekendBoardState.id });

  const created = await db.select().from(weekendBoardState).where(eq(weekendBoardState.id, boardId));
  if (created[0]) return parseStored(created[0]);
  return { payload, revision: 0, changed: false };
}

/**
 * Applies a mutation with CAS. The mutator gets the current payload and
 * returns the next payload + changed; changed === false writes nothing.
 * On collision the fresh state is re-read and retried (up to
 * CAS_MAX_ATTEMPTS), then the authoritative state is returned unwritten.
 */
export async function applyBoardMutationDrizzle(
  mutator: (payload: BoardPayload) => { payload: BoardPayload; changed: boolean },
  boardId = DEFAULT_BOARD_ID,
): Promise<BoardState> {
  const db = getDrizzleDb();
  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const current = await getBoardStateDrizzle(boardId);
    const result = mutator(current.payload);
    if (!result.changed) {
      return {
        payload: result.payload,
        revision: current.revision,
        changed: false,
        reason: "noop",
      };
    }
    const nextRevision = current.revision + 1;
    // Atomic CAS: the revision guard lives in the UPDATE's WHERE, never in a
    // separate pre-check (a pre-check is TOCTOU and does not prevent a lost
    // update). zero returned rows means another writer moved the revision.
    const updated = await db
      .update(weekendBoardState)
      .set({
        payload: JSON.stringify(result.payload),
        revision: nextRevision,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(weekendBoardState.id, boardId), eq(weekendBoardState.revision, current.revision)))
      .returning({ revision: weekendBoardState.revision });
    if (updated.length > 0 && Number(updated[0].revision) === nextRevision) {
      return { payload: result.payload, revision: nextRevision, changed: true };
    }
    // CAS lost: another writer moved first; retry on the fresh state.
  }
  const final = await getBoardStateDrizzle(boardId);
  return { ...final, reason: "contention" };
}

/** Lifecycle metadata of the board (diagnostics/tests). */
export async function getBoardLifecycleDrizzle(
  boardId = DEFAULT_BOARD_ID,
): Promise<{ weekendKey: string | null; cleanedWeekendKey: string | null } | null> {
  const db = getDrizzleDb();
  const rows = await db.select().from(weekendBoardState).where(eq(weekendBoardState.id, boardId));
  const row = rows[0];
  if (!row) return null;
  return {
    weekendKey: row.weekendKey ?? null,
    cleanedWeekendKey: row.cleanedWeekendKey ?? null,
  };
}

/**
 * Weekly board lifecycle (same contract as the original): scope reset on
 * weekend change (NULL key adopts without reset), one-time manual-candidate
 * purge + payload reset when the weekend is over. NEVER touches
 * weekend_assignments. Idempotent and safe to run N times.
 */
export async function ensureWeekendLifecycleDrizzle(
  input: WeekendLifecycleInput,
  boardId = DEFAULT_BOARD_ID,
): Promise<WeekendLifecycleOutcome | null> {
  const { weekendKey, weekendOver } = input;
  if (!isValidWeekendKey(weekendKey)) return null;
  const db = getDrizzleDb();

  for (let attempt = 0; attempt < CAS_MAX_ATTEMPTS; attempt++) {
    const rows = await db.select().from(weekendBoardState).where(eq(weekendBoardState.id, boardId));
    const row = rows[0];
    if (!row) return null;

    const storedKey = row.weekendKey ?? null;
    const cleanedKey = row.cleanedWeekendKey ?? null;
    const keyUninitialized = storedKey === null;
    const scopeChanged = storedKey !== null && storedKey !== weekendKey;
    const endedCleanupPending = weekendOver && cleanedKey !== weekendKey;
    if (!keyUninitialized && !scopeChanged && !endedCleanupPending) return null;

    if (endedCleanupPending) {
      await deleteAllManualCandidatesDrizzle();
    }

    const shouldResetPayload = scopeChanged || endedCleanupPending;
    const currentPayload = coerceBoardPayload(safeJson(row.payload));
    const nextPayload = shouldResetPayload ? emptyPayload() : currentPayload;
    const currentRevision = Number(row.revision) || 0;
    const nextRevision = currentRevision + 1;
    // Atomic CAS on revision (never a separate pre-check: TOCTOU).
    const updated = await db
      .update(weekendBoardState)
      .set({
        payload: JSON.stringify(nextPayload),
        revision: nextRevision,
        weekendKey,
        cleanedWeekendKey: endedCleanupPending ? weekendKey : cleanedKey,
        updatedAt: new Date().toISOString(),
      })
      .where(and(eq(weekendBoardState.id, boardId), eq(weekendBoardState.revision, currentRevision)))
      .returning({ revision: weekendBoardState.revision });
    if (updated.length > 0 && Number(updated[0].revision) === nextRevision) {
      return { changed: true, revision: nextRevision, payload: nextPayload };
    }
    // CAS lost: another reader/writer moved the revision; retry.
  }
  const finalRow = await db.select().from(weekendBoardState).where(eq(weekendBoardState.id, boardId));
  if (!finalRow[0]) return null;
  return {
    changed: false,
    revision: Number(finalRow[0].revision) || 0,
    payload: coerceBoardPayload(safeJson(finalRow[0].payload)),
  };
}
