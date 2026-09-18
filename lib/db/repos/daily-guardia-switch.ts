/**
 * daily-guardia switched facade — same public API as ./daily-guardia.
 *
 * Delegates to ./daily-guardia-drizzle when DB_DRIVER=supabase, otherwise to
 * ./daily-guardia (libsql, default). Generated at cutover; keep in lockstep with
 * ./daily-guardia.ts (the behavioral source of truth).
 */
import * as live from "./daily-guardia";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  DailyGuardiaStatus,
  DailyGuardiaPost,
} from "./daily-guardia";

export {
  hashFunFact,
} from "./daily-guardia";

export async function getDailyGuardiaPost(...args: Parameters<typeof live.getDailyGuardiaPost>): ReturnType<typeof live.getDailyGuardiaPost> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.getDailyGuardiaPostDrizzle(...args);
  }
  return live.getDailyGuardiaPost(...args);
}

export async function claimDailyGuardiaPost(...args: Parameters<typeof live.claimDailyGuardiaPost>): ReturnType<typeof live.claimDailyGuardiaPost> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.claimDailyGuardiaPostDrizzle(...args);
  }
  return live.claimDailyGuardiaPost(...args);
}

export async function completeDailyGuardiaPost(...args: Parameters<typeof live.completeDailyGuardiaPost>): ReturnType<typeof live.completeDailyGuardiaPost> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.completeDailyGuardiaPostDrizzle(...args);
  }
  return live.completeDailyGuardiaPost(...args);
}

export async function markDailyGuardiaFactAttempted(...args: Parameters<typeof live.markDailyGuardiaFactAttempted>): ReturnType<typeof live.markDailyGuardiaFactAttempted> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.markDailyGuardiaFactAttemptedDrizzle(...args);
  }
  return live.markDailyGuardiaFactAttempted(...args);
}

export async function deleteDailyGuardiaPost(...args: Parameters<typeof live.deleteDailyGuardiaPost>): ReturnType<typeof live.deleteDailyGuardiaPost> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.deleteDailyGuardiaPostDrizzle(...args);
  }
  return live.deleteDailyGuardiaPost(...args);
}

export async function markDailyGuardiaSkipped(...args: Parameters<typeof live.markDailyGuardiaSkipped>): ReturnType<typeof live.markDailyGuardiaSkipped> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.markDailyGuardiaSkippedDrizzle(...args);
  }
  return live.markDailyGuardiaSkipped(...args);
}

export async function upsertDailyGuardiaFunFact(...args: Parameters<typeof live.upsertDailyGuardiaFunFact>): ReturnType<typeof live.upsertDailyGuardiaFunFact> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.upsertDailyGuardiaFunFactDrizzle(...args);
  }
  return live.upsertDailyGuardiaFunFact(...args);
}

export async function listDailyGuardiaPosts(...args: Parameters<typeof live.listDailyGuardiaPosts>): ReturnType<typeof live.listDailyGuardiaPosts> {
  if (useSupabase()) {
    const mod = await import("./daily-guardia-drizzle");
    return mod.listDailyGuardiaPostsDrizzle(...args);
  }
  return live.listDailyGuardiaPosts(...args);
}
