/**
 * task-recompute-queue switched facade — same public API as
 * ./task-recompute-queue.
 *
 * Delegates to ./task-recompute-queue-drizzle when DB_DRIVER=supabase,
 * otherwise to ./task-recompute-queue (libsql, default).
 */
import * as live from "./task-recompute-queue";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export async function enqueueRecomputeDates(...args: Parameters<typeof live.enqueueRecomputeDates>): ReturnType<typeof live.enqueueRecomputeDates> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.enqueueRecomputeDatesDrizzle(...args);
  }
  return live.enqueueRecomputeDates(...args);
}

export async function listRecomputeTaskIds(...args: Parameters<typeof live.listRecomputeTaskIds>): ReturnType<typeof live.listRecomputeTaskIds> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.listRecomputeTaskIdsDrizzle(...args);
  }
  return live.listRecomputeTaskIds(...args);
}

export async function listRecomputeDates(...args: Parameters<typeof live.listRecomputeDates>): ReturnType<typeof live.listRecomputeDates> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.listRecomputeDatesDrizzle(...args);
  }
  return live.listRecomputeDates(...args);
}

export async function clearRecomputeDates(...args: Parameters<typeof live.clearRecomputeDates>): ReturnType<typeof live.clearRecomputeDates> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.clearRecomputeDatesDrizzle(...args);
  }
  return live.clearRecomputeDates(...args);
}

export async function countRecomputeDates(...args: Parameters<typeof live.countRecomputeDates>): ReturnType<typeof live.countRecomputeDates> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.countRecomputeDatesDrizzle(...args);
  }
  return live.countRecomputeDates(...args);
}

export async function listRecomputeCountsByTask(...args: Parameters<typeof live.listRecomputeCountsByTask>): ReturnType<typeof live.listRecomputeCountsByTask> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.listRecomputeCountsByTaskDrizzle(...args);
  }
  return live.listRecomputeCountsByTask(...args);
}

export async function oldestRecomputeAgeSeconds(...args: Parameters<typeof live.oldestRecomputeAgeSeconds>): ReturnType<typeof live.oldestRecomputeAgeSeconds> {
  if (useSupabase()) {
    const mod = await import("./task-recompute-queue-drizzle");
    return mod.oldestRecomputeAgeSecondsDrizzle(...args);
  }
  return live.oldestRecomputeAgeSeconds(...args);
}
