/**
 * vacation-config switched facade — same public API as ./vacation-config.
 *
 * Delegates to ./vacation-config-drizzle when DB_DRIVER=supabase, otherwise to
 * ./vacation-config (libsql, default). Generated at cutover; keep in lockstep with
 * ./vacation-config.ts (the behavioral source of truth).
 */
import * as live from "./vacation-config";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  VacationUserConfig,
} from "./vacation-config";

export {
  VACATION_CONFIG_DEFAULTS,
} from "./vacation-config";

export async function getVacationUserConfig(...args: Parameters<typeof live.getVacationUserConfig>): ReturnType<typeof live.getVacationUserConfig> {
  if (useSupabase()) {
    const mod = await import("./vacation-config-drizzle");
    return mod.getVacationUserConfigDrizzle(...args);
  }
  return live.getVacationUserConfig(...args);
}

export async function upsertVacationUserConfig(...args: Parameters<typeof live.upsertVacationUserConfig>): ReturnType<typeof live.upsertVacationUserConfig> {
  if (useSupabase()) {
    const mod = await import("./vacation-config-drizzle");
    return mod.upsertVacationUserConfigDrizzle(...args);
  }
  return live.upsertVacationUserConfig(...args);
}
