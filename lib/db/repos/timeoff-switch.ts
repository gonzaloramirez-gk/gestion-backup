/**
 * timeoff switched facade — same public API as ./timeoff.
 *
 * Delegates to ./timeoff-drizzle when DB_DRIVER=supabase, otherwise to
 * ./timeoff (libsql, default). Generated at cutover; keep in lockstep with
 * ./timeoff.ts (the behavioral source of truth).
 */
import * as live from "./timeoff";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  NewTimeOff,
  UpdateTimeOff,
} from "./timeoff";

export async function listTimeOffByMember(...args: Parameters<typeof live.listTimeOffByMember>): ReturnType<typeof live.listTimeOffByMember> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.listTimeOffByMemberDrizzle(...args);
  }
  return live.listTimeOffByMember(...args);
}

export async function insertTimeOff(...args: Parameters<typeof live.insertTimeOff>): ReturnType<typeof live.insertTimeOff> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.insertTimeOffDrizzle(...args);
  }
  return live.insertTimeOff(...args);
}

export async function updateTimeOffStatus(...args: Parameters<typeof live.updateTimeOffStatus>): ReturnType<typeof live.updateTimeOffStatus> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.updateTimeOffStatusDrizzle(...args);
  }
  return live.updateTimeOffStatus(...args);
}

export async function deleteTimeOff(...args: Parameters<typeof live.deleteTimeOff>): ReturnType<typeof live.deleteTimeOff> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.deleteTimeOffDrizzle(...args);
  }
  return live.deleteTimeOff(...args);
}

// Merge main→migrations-supabase: sin equivalente Drizzle todavía; cae al
// repo libsql (re-adapt al switch pendiente). Funciona con el driver
// default; NO usar con DB_DRIVER=supabase hasta adaptarla.
export async function listSanctionsCovering(...args: Parameters<typeof live.listSanctionsCovering>): ReturnType<typeof live.listSanctionsCovering> {
  return live.listSanctionsCovering(...args);
}

// Merge main→migrations-supabase: sin equivalente Drizzle todavía; cae al
// repo libsql (re-adapt al switch pendiente). Funciona con el driver
// default; NO usar con DB_DRIVER=supabase hasta adaptarla.
export async function listSanctionsUpTo(...args: Parameters<typeof live.listSanctionsUpTo>): ReturnType<typeof live.listSanctionsUpTo> {
  return live.listSanctionsUpTo(...args);
}
