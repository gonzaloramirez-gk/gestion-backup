/**
 * task-open-events switched facade — same public API as ./task-open-events.
 *
 * Delegates to ./task-open-events-drizzle when DB_DRIVER=supabase, otherwise to
 * ./task-open-events (libsql, default). Generated at cutover; keep in lockstep with
 * ./task-open-events.ts (the behavioral source of truth).
 */
import * as live from "./task-open-events";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  OpenEventInput,
  OpenEvent,
  AssignmentTracking,
} from "./task-open-events";

export async function recordOpen(...args: Parameters<typeof live.recordOpen>): ReturnType<typeof live.recordOpen> {
  if (useSupabase()) {
    const mod = await import("./task-open-events-drizzle");
    return mod.recordOpenDrizzle(...args);
  }
  return live.recordOpen(...args);
}

export async function firstOpen(...args: Parameters<typeof live.firstOpen>): ReturnType<typeof live.firstOpen> {
  if (useSupabase()) {
    const mod = await import("./task-open-events-drizzle");
    return mod.firstOpenDrizzle(...args);
  }
  return live.firstOpen(...args);
}

export async function openCount(...args: Parameters<typeof live.openCount>): ReturnType<typeof live.openCount> {
  if (useSupabase()) {
    const mod = await import("./task-open-events-drizzle");
    return mod.openCountDrizzle(...args);
  }
  return live.openCount(...args);
}

export async function summaryForDate(...args: Parameters<typeof live.summaryForDate>): ReturnType<typeof live.summaryForDate> {
  if (useSupabase()) {
    const mod = await import("./task-open-events-drizzle");
    return mod.summaryForDateDrizzle(...args);
  }
  return live.summaryForDate(...args);
}
