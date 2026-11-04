/**
 * holidays switched facade — same public API as ./holidays.
 *
 * Delegates to ./holidays-drizzle when DB_DRIVER=supabase, otherwise to
 * ./holidays (libsql, default). Generated at cutover; keep in lockstep with
 * ./holidays.ts (the behavioral source of truth).
 */
import * as live from "./holidays";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export async function upsertHolidays(...args: Parameters<typeof live.upsertHolidays>): ReturnType<typeof live.upsertHolidays> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.upsertHolidaysDrizzle(...args);
  }
  return live.upsertHolidays(...args);
}

export async function getHolidaysByRange(...args: Parameters<typeof live.getHolidaysByRange>): ReturnType<typeof live.getHolidaysByRange> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.getHolidaysByRangeDrizzle(...args);
  }
  return live.getHolidaysByRange(...args);
}

export async function getAllHolidays(...args: Parameters<typeof live.getAllHolidays>): ReturnType<typeof live.getAllHolidays> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.getAllHolidaysDrizzle(...args);
  }
  return live.getAllHolidays(...args);
}

export async function getHolidayMeta(...args: Parameters<typeof live.getHolidayMeta>): ReturnType<typeof live.getHolidayMeta> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.getHolidayMetaDrizzle(...args);
  }
  return live.getHolidayMeta(...args);
}

export async function setHolidayMeta(...args: Parameters<typeof live.setHolidayMeta>): ReturnType<typeof live.setHolidayMeta> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.setHolidayMetaDrizzle(...args);
  }
  return live.setHolidayMeta(...args);
}

export async function removeHoliday(...args: Parameters<typeof live.removeHoliday>): ReturnType<typeof live.removeHoliday> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.removeHolidayDrizzle(...args);
  }
  return live.removeHoliday(...args);
}

export async function addHolidayRemoval(...args: Parameters<typeof live.addHolidayRemoval>): ReturnType<typeof live.addHolidayRemoval> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.addHolidayRemovalDrizzle(...args);
  }
  return live.addHolidayRemoval(...args);
}

export async function clearHolidayRemoval(...args: Parameters<typeof live.clearHolidayRemoval>): ReturnType<typeof live.clearHolidayRemoval> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.clearHolidayRemovalDrizzle(...args);
  }
  return live.clearHolidayRemoval(...args);
}

export async function listHolidayRemovals(...args: Parameters<typeof live.listHolidayRemovals>): ReturnType<typeof live.listHolidayRemovals> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.listHolidayRemovalsDrizzle(...args);
  }
  return live.listHolidayRemovals(...args);
}

export async function listManualHolidayDates(...args: Parameters<typeof live.listManualHolidayDates>): ReturnType<typeof live.listManualHolidayDates> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.listManualHolidayDatesDrizzle(...args);
  }
  return live.listManualHolidayDates(...args);
}

export async function deleteOverridesNotIn(...args: Parameters<typeof live.deleteOverridesNotIn>): ReturnType<typeof live.deleteOverridesNotIn> {
  if (useSupabase()) {
    const mod = await import("./holidays-drizzle");
    return mod.deleteOverridesNotInDrizzle(...args);
  }
  return live.deleteOverridesNotIn(...args);
}
