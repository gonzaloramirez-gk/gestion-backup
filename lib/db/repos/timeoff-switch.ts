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

export async function listTimeOffCovering(...args: Parameters<typeof live.listTimeOffCovering>): ReturnType<typeof live.listTimeOffCovering> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.listTimeOffCoveringDrizzle(...args);
  }
  return live.listTimeOffCovering(...args);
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

// AUTHORIZATION INPUT: sanctions gate marking daily tasks and assigning
// guardias. An unwired branch here would read PRODUCTION sanctions (or none at
// all) under DB_DRIVER=supabase — failing OPEN, silently.
export async function listSanctionsCovering(...args: Parameters<typeof live.listSanctionsCovering>): ReturnType<typeof live.listSanctionsCovering> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.listSanctionsCoveringDrizzle(...args);
  }
  return live.listSanctionsCovering(...args);
}

export async function listSanctionsUpTo(...args: Parameters<typeof live.listSanctionsUpTo>): ReturnType<typeof live.listSanctionsUpTo> {
  if (useSupabase()) {
    const mod = await import("./timeoff-drizzle");
    return mod.listSanctionsUpToDrizzle(...args);
  }
  return live.listSanctionsUpTo(...args);
}
