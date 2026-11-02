/**
 * login-logs switched facade — same public API as ./login-logs.
 *
 * Delegates to ./login-logs-drizzle when DB_DRIVER=supabase, otherwise to
 * ./login-logs (libsql, default). Generated at cutover; keep in lockstep with
 * ./login-logs.ts (the behavioral source of truth).
 */
import * as live from "./login-logs";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  LoginLogInput,
  LoginLog,
  AccessLogEntry,
  AccessLogGroup,
  LogPage,
} from "./login-logs";

export async function insertLog(...args: Parameters<typeof live.insertLog>): ReturnType<typeof live.insertLog> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.insertLogDrizzle(...args);
  }
  return live.insertLog(...args);
}

export async function updateLocation(...args: Parameters<typeof live.updateLocation>): ReturnType<typeof live.updateLocation> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.updateLocationDrizzle(...args);
  }
  return live.updateLocation(...args);
}

export async function updateIpIntel(...args: Parameters<typeof live.updateIpIntel>): ReturnType<typeof live.updateIpIntel> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.updateIpIntelDrizzle(...args);
  }
  return live.updateIpIntel(...args);
}

export async function listUnmatched(...args: Parameters<typeof live.listUnmatched>): ReturnType<typeof live.listUnmatched> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.listUnmatchedDrizzle(...args);
  }
  return live.listUnmatched(...args);
}

export async function listRecentByPerson(...args: Parameters<typeof live.listRecentByPerson>): ReturnType<typeof live.listRecentByPerson> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.listRecentByPersonDrizzle(...args);
  }
  return live.listRecentByPerson(...args);
}

export async function hasEarlierLoginToday(...args: Parameters<typeof live.hasEarlierLoginToday>): ReturnType<typeof live.hasEarlierLoginToday> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.hasEarlierLoginTodayDrizzle(...args);
  }
  return live.hasEarlierLoginToday(...args);
}

export async function listAccessLogs(...args: Parameters<typeof live.listAccessLogs>): ReturnType<typeof live.listAccessLogs> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.listAccessLogsDrizzle(...args);
  }
  return live.listAccessLogs(...args);
}

export async function listLogsByPerson(...args: Parameters<typeof live.listLogsByPerson>): ReturnType<typeof live.listLogsByPerson> {
  if (useSupabase()) {
    const mod = await import("./login-logs-drizzle");
    return mod.listLogsByPersonDrizzle(...args);
  }
  return live.listLogsByPerson(...args);
}
