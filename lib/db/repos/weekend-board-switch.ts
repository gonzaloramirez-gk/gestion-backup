/**
 * weekend-board switched facade — same public API as ./weekend-board.
 *
 * Delegates to ./weekend-board-drizzle when DB_DRIVER=supabase, otherwise to
 * ./weekend-board (libsql, default). Generated at cutover; keep in lockstep with
 * ./weekend-board.ts (the behavioral source of truth).
 */
import * as live from "./weekend-board";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  BoardState,
  WeekendLifecycleInput,
  WeekendLifecycleOutcome,
} from "./weekend-board";

export {
  DEFAULT_BOARD_ID,
} from "./weekend-board";

export async function getBoardState(...args: Parameters<typeof live.getBoardState>): ReturnType<typeof live.getBoardState> {
  if (useSupabase()) {
    const mod = await import("./weekend-board-drizzle");
    return mod.getBoardStateDrizzle(...args);
  }
  return live.getBoardState(...args);
}

export async function applyBoardMutation(...args: Parameters<typeof live.applyBoardMutation>): ReturnType<typeof live.applyBoardMutation> {
  if (useSupabase()) {
    const mod = await import("./weekend-board-drizzle");
    return mod.applyBoardMutationDrizzle(...args);
  }
  return live.applyBoardMutation(...args);
}

export async function getBoardLifecycle(...args: Parameters<typeof live.getBoardLifecycle>): ReturnType<typeof live.getBoardLifecycle> {
  if (useSupabase()) {
    const mod = await import("./weekend-board-drizzle");
    return mod.getBoardLifecycleDrizzle(...args);
  }
  return live.getBoardLifecycle(...args);
}

export async function ensureWeekendLifecycle(...args: Parameters<typeof live.ensureWeekendLifecycle>): ReturnType<typeof live.ensureWeekendLifecycle> {
  if (useSupabase()) {
    const mod = await import("./weekend-board-drizzle");
    return mod.ensureWeekendLifecycleDrizzle(...args);
  }
  return live.ensureWeekendLifecycle(...args);
}
