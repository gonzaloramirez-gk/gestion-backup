/**
 * task-bank switched facade — same public API as ./task-bank.
 *
 * Delegates to ./task-bank-drizzle when DB_DRIVER=supabase, otherwise to
 * ./task-bank (libsql, default). Generated at cutover; keep in lockstep with
 * ./task-bank.ts (the behavioral source of truth).
 */
import * as live from "./task-bank";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  NewBankTask,
  BankTask,
  MoveDirection,
  UpdateBankTaskInput,
} from "./task-bank";

export async function listVisibleBankTasks(...args: Parameters<typeof live.listVisibleBankTasks>): ReturnType<typeof live.listVisibleBankTasks> {
  if (useSupabase()) {
    const mod = await import("./task-bank-drizzle");
    return mod.listVisibleBankTasksDrizzle(...args);
  }
  return live.listVisibleBankTasks(...args);
}

export async function moveBankTask(...args: Parameters<typeof live.moveBankTask>): ReturnType<typeof live.moveBankTask> {
  if (useSupabase()) {
    const mod = await import("./task-bank-drizzle");
    return mod.moveBankTaskDrizzle(...args);
  }
  return live.moveBankTask(...args);
}

export async function getVisibleBankTask(...args: Parameters<typeof live.getVisibleBankTask>): ReturnType<typeof live.getVisibleBankTask> {
  if (useSupabase()) {
    const mod = await import("./task-bank-drizzle");
    return mod.getVisibleBankTaskDrizzle(...args);
  }
  return live.getVisibleBankTask(...args);
}

export async function createBankTask(...args: Parameters<typeof live.createBankTask>): ReturnType<typeof live.createBankTask> {
  if (useSupabase()) {
    const mod = await import("./task-bank-drizzle");
    return mod.createBankTaskDrizzle(...args);
  }
  return live.createBankTask(...args);
}

export async function updateBankTask(...args: Parameters<typeof live.updateBankTask>): ReturnType<typeof live.updateBankTask> {
  if (useSupabase()) {
    const mod = await import("./task-bank-drizzle");
    return mod.updateBankTaskDrizzle(...args);
  }
  return live.updateBankTask(...args);
}

export async function deleteBankTask(...args: Parameters<typeof live.deleteBankTask>): ReturnType<typeof live.deleteBankTask> {
  if (useSupabase()) {
    const mod = await import("./task-bank-drizzle");
    return mod.deleteBankTaskDrizzle(...args);
  }
  return live.deleteBankTask(...args);
}
