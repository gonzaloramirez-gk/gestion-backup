/**
 * sequence switched facade — same public API as ./sequence.
 *
 * Delegates to ./sequence-drizzle when DB_DRIVER=supabase, otherwise to
 * ./sequence (libsql, default). Generated at cutover; keep in lockstep with
 * ./sequence.ts (the behavioral source of truth).
 */
import * as live from "./sequence";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export async function nextSequence(...args: Parameters<typeof live.nextSequence>): ReturnType<typeof live.nextSequence> {
  if (useSupabase()) {
    const mod = await import("./sequence-drizzle");
    return mod.nextSequenceDrizzle(...args);
  }
  return live.nextSequence(...args);
}
