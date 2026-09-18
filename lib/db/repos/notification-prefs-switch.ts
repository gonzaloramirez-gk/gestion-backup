/**
 * notification-prefs switched facade — same public API as ./notification-prefs.
 *
 * Delegates to ./notification-prefs-drizzle when DB_DRIVER=supabase, otherwise to
 * ./notification-prefs (libsql, default). Generated at cutover; keep in lockstep with
 * ./notification-prefs.ts (the behavioral source of truth).
 */
import * as live from "./notification-prefs";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  PrefsMap,
} from "./notification-prefs";

export {
  isTypeEnabled,
} from "./notification-prefs";

export async function getNotificationPrefs(...args: Parameters<typeof live.getNotificationPrefs>): ReturnType<typeof live.getNotificationPrefs> {
  if (useSupabase()) {
    const mod = await import("./notification-prefs-drizzle");
    return mod.getNotificationPrefsDrizzle(...args);
  }
  return live.getNotificationPrefs(...args);
}

export async function setNotificationPrefs(...args: Parameters<typeof live.setNotificationPrefs>): ReturnType<typeof live.setNotificationPrefs> {
  if (useSupabase()) {
    const mod = await import("./notification-prefs-drizzle");
    return mod.setNotificationPrefsDrizzle(...args);
  }
  return live.setNotificationPrefs(...args);
}
