/**
 * reprimands switched facade — same public API as ./reprimands.
 *
 * Delegates to ./reprimands-drizzle when DB_DRIVER=supabase, otherwise to
 * ./reprimands (libsql, default). Keep in lockstep with ./reprimands.ts (the
 * behavioral source of truth).
 */
import * as live from "./reprimands";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type { NewReprimand } from "./reprimands";

export async function insertReprimand(...args: Parameters<typeof live.insertReprimand>): ReturnType<typeof live.insertReprimand> {
  if (useSupabase()) {
    const mod = await import("./reprimands-drizzle");
    return mod.insertReprimandDrizzle(...args);
  }
  return live.insertReprimand(...args);
}

export async function listReprimandsByPersonIds(...args: Parameters<typeof live.listReprimandsByPersonIds>): ReturnType<typeof live.listReprimandsByPersonIds> {
  if (useSupabase()) {
    const mod = await import("./reprimands-drizzle");
    return mod.listReprimandsByPersonIdsDrizzle(...args);
  }
  return live.listReprimandsByPersonIds(...args);
}

export async function getActiveReprimandById(...args: Parameters<typeof live.getActiveReprimandById>): ReturnType<typeof live.getActiveReprimandById> {
  if (useSupabase()) {
    const mod = await import("./reprimands-drizzle");
    return mod.getActiveReprimandByIdDrizzle(...args);
  }
  return live.getActiveReprimandById(...args);
}

export async function updateReprimand(...args: Parameters<typeof live.updateReprimand>): ReturnType<typeof live.updateReprimand> {
  if (useSupabase()) {
    const mod = await import("./reprimands-drizzle");
    return mod.updateReprimandDrizzle(...args);
  }
  return live.updateReprimand(...args);
}

export async function softDeleteReprimand(...args: Parameters<typeof live.softDeleteReprimand>): ReturnType<typeof live.softDeleteReprimand> {
  if (useSupabase()) {
    const mod = await import("./reprimands-drizzle");
    return mod.softDeleteReprimandDrizzle(...args);
  }
  return live.softDeleteReprimand(...args);
}
