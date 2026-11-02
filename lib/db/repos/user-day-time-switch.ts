/**
 * user-day-time switched facade — same public API as ./user-day-time.
 *
 * Delegates to ./user-day-time-drizzle when DB_DRIVER=supabase, otherwise to
 * ./user-day-time (libsql, default). Generated at cutover; keep in lockstep with
 * ./user-day-time.ts (the behavioral source of truth).
 */
import * as live from "./user-day-time";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  UserDayTimeDbRow,
  UserDayTimePairRow,
} from "./user-day-time";

export async function replaceSheetUserDayTime(...args: Parameters<typeof live.replaceSheetUserDayTime>): ReturnType<typeof live.replaceSheetUserDayTime> {
  if (useSupabase()) {
    const mod = await import("./user-day-time-drizzle");
    return mod.replaceSheetUserDayTimeDrizzle(...args);
  }
  return live.replaceSheetUserDayTime(...args);
}

export async function listUserDayTimeByScope(...args: Parameters<typeof live.listUserDayTimeByScope>): ReturnType<typeof live.listUserDayTimeByScope> {
  if (useSupabase()) {
    const mod = await import("./user-day-time-drizzle");
    return mod.listUserDayTimeByScopeDrizzle(...args);
  }
  return live.listUserDayTimeByScope(...args);
}

export async function listUserDayTimeForUser(...args: Parameters<typeof live.listUserDayTimeForUser>): ReturnType<typeof live.listUserDayTimeForUser> {
  if (useSupabase()) {
    const mod = await import("./user-day-time-drizzle");
    return mod.listUserDayTimeForUserDrizzle(...args);
  }
  return live.listUserDayTimeForUser(...args);
}

export async function listUserDayTimePairsInRange(...args: Parameters<typeof live.listUserDayTimePairsInRange>): ReturnType<typeof live.listUserDayTimePairsInRange> {
  if (useSupabase()) {
    const mod = await import("./user-day-time-drizzle");
    return mod.listUserDayTimePairsInRangeDrizzle(...args);
  }
  return live.listUserDayTimePairsInRange(...args);
}

export async function listUserDayTimeInRange(...args: Parameters<typeof live.listUserDayTimeInRange>): ReturnType<typeof live.listUserDayTimeInRange> {
  if (useSupabase()) {
    const mod = await import("./user-day-time-drizzle");
    return mod.listUserDayTimeInRangeDrizzle(...args);
  }
  return live.listUserDayTimeInRange(...args);
}
