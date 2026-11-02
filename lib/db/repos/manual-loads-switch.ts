/**
 * manual-loads switched facade — same public API as ./manual-loads.
 *
 * Delegates to ./manual-loads-drizzle when DB_DRIVER=supabase, otherwise to
 * ./manual-loads (libsql, default). Keep in lockstep with ./manual-loads.ts
 * (the behavioral source of truth).
 *
 * `valuesOf` is a pure mapper, so it is re-exported straight from the live
 * module: one implementation, no driver in the path.
 */
import * as live from "./manual-loads";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  ManualLoadProfile,
  ManualLoadSyncStatus,
  ManualTaskLoad,
} from "./manual-loads";

export {
  MANUAL_LOAD_SYNC_MAX_ATTEMPTS,
  MANUAL_LOAD_SYNC_STALE_MS,
  valuesOf,
} from "./manual-loads";

export async function listActiveProfiles(...args: Parameters<typeof live.listActiveProfiles>): ReturnType<typeof live.listActiveProfiles> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.listActiveProfilesDrizzle(...args);
  }
  return live.listActiveProfiles(...args);
}

export async function listProfiles(...args: Parameters<typeof live.listProfiles>): ReturnType<typeof live.listProfiles> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.listProfilesDrizzle(...args);
  }
  return live.listProfiles(...args);
}

export async function hasActiveProfile(...args: Parameters<typeof live.hasActiveProfile>): ReturnType<typeof live.hasActiveProfile> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.hasActiveProfileDrizzle(...args);
  }
  return live.hasActiveProfile(...args);
}

export async function findActiveProfile(...args: Parameters<typeof live.findActiveProfile>): ReturnType<typeof live.findActiveProfile> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.findActiveProfileDrizzle(...args);
  }
  return live.findActiveProfile(...args);
}

export async function upsertProfile(...args: Parameters<typeof live.upsertProfile>): ReturnType<typeof live.upsertProfile> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.upsertProfileDrizzle(...args);
  }
  return live.upsertProfile(...args);
}

export async function listLoadsForDay(...args: Parameters<typeof live.listLoadsForDay>): ReturnType<typeof live.listLoadsForDay> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.listLoadsForDayDrizzle(...args);
  }
  return live.listLoadsForDay(...args);
}

export async function getLoadById(...args: Parameters<typeof live.getLoadById>): ReturnType<typeof live.getLoadById> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.getLoadByIdDrizzle(...args);
  }
  return live.getLoadById(...args);
}

export async function upsertLoad(...args: Parameters<typeof live.upsertLoad>): ReturnType<typeof live.upsertLoad> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.upsertLoadDrizzle(...args);
  }
  return live.upsertLoad(...args);
}

export async function claimLoadForSync(...args: Parameters<typeof live.claimLoadForSync>): ReturnType<typeof live.claimLoadForSync> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.claimLoadForSyncDrizzle(...args);
  }
  return live.claimLoadForSync(...args);
}

export async function claimNextPendingSync(...args: Parameters<typeof live.claimNextPendingSync>): ReturnType<typeof live.claimNextPendingSync> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.claimNextPendingSyncDrizzle(...args);
  }
  return live.claimNextPendingSync(...args);
}

export async function markLoadSynced(...args: Parameters<typeof live.markLoadSynced>): ReturnType<typeof live.markLoadSynced> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.markLoadSyncedDrizzle(...args);
  }
  return live.markLoadSynced(...args);
}

export async function markLoadSyncError(...args: Parameters<typeof live.markLoadSyncError>): ReturnType<typeof live.markLoadSyncError> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.markLoadSyncErrorDrizzle(...args);
  }
  return live.markLoadSyncError(...args);
}

export async function reclaimStaleSyncs(...args: Parameters<typeof live.reclaimStaleSyncs>): ReturnType<typeof live.reclaimStaleSyncs> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.reclaimStaleSyncsDrizzle(...args);
  }
  return live.reclaimStaleSyncs(...args);
}

export async function countPendingSyncs(...args: Parameters<typeof live.countPendingSyncs>): ReturnType<typeof live.countPendingSyncs> {
  if (useSupabase()) {
    const mod = await import("./manual-loads-drizzle");
    return mod.countPendingSyncsDrizzle(...args);
  }
  return live.countPendingSyncs(...args);
}
