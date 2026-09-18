/**
 * slack-assign-state switched facade — same public API as ./slack-assign-state.
 *
 * Delegates to ./slack-assign-state-drizzle when DB_DRIVER=supabase, otherwise to
 * ./slack-assign-state (libsql, default). Generated at cutover; keep in lockstep with
 * ./slack-assign-state.ts (the behavioral source of truth).
 */
import * as live from "./slack-assign-state";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export async function recordAssignNotified(...args: Parameters<typeof live.recordAssignNotified>): ReturnType<typeof live.recordAssignNotified> {
  if (useSupabase()) {
    const mod = await import("./slack-assign-state-drizzle");
    return mod.recordAssignNotifiedDrizzle(...args);
  }
  return live.recordAssignNotified(...args);
}
