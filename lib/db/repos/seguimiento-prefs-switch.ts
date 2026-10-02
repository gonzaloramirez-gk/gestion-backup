/**
 * seguimiento-prefs switched facade — same public API as ./seguimiento-prefs.
 *
 * Delegates to ./seguimiento-prefs-drizzle when DB_DRIVER=supabase, otherwise
 * to ./seguimiento-prefs (libsql, default). The prefs row is per-user state
 * that /seguimiento and /pm/seguimiento both read: leaving it on libsql meant
 * the demo's saved pills silently came from and went to another database.
 */
import * as live from "./seguimiento-prefs";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export {
  MAX_SEGUIMIENTO_PREFS,
} from "./seguimiento-prefs";

export async function getSeguimientoPrefs(...args: Parameters<typeof live.getSeguimientoPrefs>): ReturnType<typeof live.getSeguimientoPrefs> {
  if (useSupabase()) {
    const mod = await import("./seguimiento-prefs-drizzle");
    return mod.getSeguimientoPrefsDrizzle(...args);
  }
  return live.getSeguimientoPrefs(...args);
}

export async function setSeguimientoPrefs(...args: Parameters<typeof live.setSeguimientoPrefs>): ReturnType<typeof live.setSeguimientoPrefs> {
  if (useSupabase()) {
    const mod = await import("./seguimiento-prefs-drizzle");
    return mod.setSeguimientoPrefsDrizzle(...args);
  }
  return live.setSeguimientoPrefs(...args);
}