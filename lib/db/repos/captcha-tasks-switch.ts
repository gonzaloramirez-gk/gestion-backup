/**
 * captcha-tasks switched facade — same public API as ./captcha-tasks.
 *
 * Delegates to ./captcha-tasks-drizzle when DB_DRIVER=supabase, otherwise to
 * ./captcha-tasks (libsql, default). Generated at cutover; keep in lockstep with
 * ./captcha-tasks.ts (the behavioral source of truth).
 */
import * as live from "./captcha-tasks";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  CaptchaTaskRow,
} from "./captcha-tasks";

export async function upsertCaptchaTasks(...args: Parameters<typeof live.upsertCaptchaTasks>): ReturnType<typeof live.upsertCaptchaTasks> {
  if (useSupabase()) {
    const mod = await import("./captcha-tasks-drizzle");
    return mod.upsertCaptchaTasksDrizzle(...args);
  }
  return live.upsertCaptchaTasks(...args);
}

export async function listCaptchaTasksByDate(...args: Parameters<typeof live.listCaptchaTasksByDate>): ReturnType<typeof live.listCaptchaTasksByDate> {
  if (useSupabase()) {
    const mod = await import("./captcha-tasks-drizzle");
    return mod.listCaptchaTasksByDateDrizzle(...args);
  }
  return live.listCaptchaTasksByDate(...args);
}

export async function listCaptchaTasksByRange(...args: Parameters<typeof live.listCaptchaTasksByRange>): ReturnType<typeof live.listCaptchaTasksByRange> {
  if (useSupabase()) {
    const mod = await import("./captcha-tasks-drizzle");
    return mod.listCaptchaTasksByRangeDrizzle(...args);
  }
  return live.listCaptchaTasksByRange(...args);
}

export async function countCaptchaTasksByDate(...args: Parameters<typeof live.countCaptchaTasksByDate>): ReturnType<typeof live.countCaptchaTasksByDate> {
  if (useSupabase()) {
    const mod = await import("./captcha-tasks-drizzle");
    return mod.countCaptchaTasksByDateDrizzle(...args);
  }
  return live.countCaptchaTasksByDate(...args);
}

export async function listCaptchaTasksByRangeForEmails(...args: Parameters<typeof live.listCaptchaTasksByRangeForEmails>): ReturnType<typeof live.listCaptchaTasksByRangeForEmails> {
  if (useSupabase()) {
    const mod = await import("./captcha-tasks-drizzle");
    return mod.listCaptchaTasksByRangeForEmailsDrizzle(...args);
  }
  return live.listCaptchaTasksByRangeForEmails(...args);
}
