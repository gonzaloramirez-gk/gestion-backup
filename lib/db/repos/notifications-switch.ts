/**
 * notifications switched facade — same public API as ./notifications.
 *
 * Delegates to ./notifications-drizzle when DB_DRIVER=supabase, otherwise to
 * ./notifications (libsql, default). Generated at cutover; keep in lockstep with
 * ./notifications.ts (the behavioral source of truth).
 */
import * as live from "./notifications";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  NotificationInsert,
} from "./notifications";

export async function insertIdempotent(...args: Parameters<typeof live.insertIdempotent>): ReturnType<typeof live.insertIdempotent> {
  if (useSupabase()) {
    const mod = await import("./notifications-drizzle");
    return mod.insertIdempotentDrizzle(...args);
  }
  return live.insertIdempotent(...args);
}

export async function listUnread(...args: Parameters<typeof live.listUnread>): ReturnType<typeof live.listUnread> {
  if (useSupabase()) {
    const mod = await import("./notifications-drizzle");
    return mod.listUnreadDrizzle(...args);
  }
  return live.listUnread(...args);
}

export async function listAll(...args: Parameters<typeof live.listAll>): ReturnType<typeof live.listAll> {
  if (useSupabase()) {
    const mod = await import("./notifications-drizzle");
    return mod.listAllDrizzle(...args);
  }
  return live.listAll(...args);
}

export async function markRead(...args: Parameters<typeof live.markRead>): ReturnType<typeof live.markRead> {
  if (useSupabase()) {
    const mod = await import("./notifications-drizzle");
    return mod.markReadDrizzle(...args);
  }
  return live.markRead(...args);
}

export async function markAllRead(...args: Parameters<typeof live.markAllRead>): ReturnType<typeof live.markAllRead> {
  if (useSupabase()) {
    const mod = await import("./notifications-drizzle");
    return mod.markAllReadDrizzle(...args);
  }
  return live.markAllRead(...args);
}

export async function getById(...args: Parameters<typeof live.getById>): ReturnType<typeof live.getById> {
  if (useSupabase()) {
    const mod = await import("./notifications-drizzle");
    return mod.getByIdDrizzle(...args);
  }
  return live.getById(...args);
}
