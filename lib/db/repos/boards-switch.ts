/**
 * boards switched facade — same public API as ./boards.
 *
 * Delegates to ./boards-drizzle when DB_DRIVER=supabase, otherwise to
 * ./boards (libsql, default). Generated at cutover; keep in lockstep with
 * ./boards.ts (the behavioral source of truth).
 */
import * as live from "./boards";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  BoardWithScene,
} from "./boards";

export async function listBoards(...args: Parameters<typeof live.listBoards>): ReturnType<typeof live.listBoards> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.listBoardsDrizzle(...args);
  }
  return live.listBoards(...args);
}

export async function getBoard(...args: Parameters<typeof live.getBoard>): ReturnType<typeof live.getBoard> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.getBoardDrizzle(...args);
  }
  return live.getBoard(...args);
}

export async function getBoardWithScene(...args: Parameters<typeof live.getBoardWithScene>): ReturnType<typeof live.getBoardWithScene> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.getBoardWithSceneDrizzle(...args);
  }
  return live.getBoardWithScene(...args);
}

export async function insertBoard(...args: Parameters<typeof live.insertBoard>): ReturnType<typeof live.insertBoard> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.insertBoardDrizzle(...args);
  }
  return live.insertBoard(...args);
}

export async function renameBoard(...args: Parameters<typeof live.renameBoard>): ReturnType<typeof live.renameBoard> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.renameBoardDrizzle(...args);
  }
  return live.renameBoard(...args);
}

export async function updateBoardScene(...args: Parameters<typeof live.updateBoardScene>): ReturnType<typeof live.updateBoardScene> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.updateBoardSceneDrizzle(...args);
  }
  return live.updateBoardScene(...args);
}

export async function deleteBoard(...args: Parameters<typeof live.deleteBoard>): ReturnType<typeof live.deleteBoard> {
  if (useSupabase()) {
    const mod = await import("./boards-drizzle");
    return mod.deleteBoardDrizzle(...args);
  }
  return live.deleteBoard(...args);
}
