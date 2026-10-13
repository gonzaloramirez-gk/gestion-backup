/**
 * captcha-sync switched facade — same public API as ./captcha-sync.
 *
 * Delegates to ./captcha-sync-drizzle when DB_DRIVER=supabase, otherwise to
 * ./captcha-sync (libsql, default). Generated at cutover; keep in lockstep with
 * ./captcha-sync.ts (the behavioral source of truth).
 */
import * as live from "./captcha-sync";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  CaptchaSyncState,
} from "./captcha-sync";

export async function getCaptchaSyncState(...args: Parameters<typeof live.getCaptchaSyncState>): ReturnType<typeof live.getCaptchaSyncState> {
  if (useSupabase()) {
    const mod = await import("./captcha-sync-drizzle");
    return mod.getCaptchaSyncStateDrizzle(...args);
  }
  return live.getCaptchaSyncState(...args);
}

export async function saveCaptchaSession(...args: Parameters<typeof live.saveCaptchaSession>): ReturnType<typeof live.saveCaptchaSession> {
  if (useSupabase()) {
    const mod = await import("./captcha-sync-drizzle");
    return mod.saveCaptchaSessionDrizzle(...args);
  }
  return live.saveCaptchaSession(...args);
}

export async function recordCaptchaTick(...args: Parameters<typeof live.recordCaptchaTick>): ReturnType<typeof live.recordCaptchaTick> {
  if (useSupabase()) {
    const mod = await import("./captcha-sync-drizzle");
    return mod.recordCaptchaTickDrizzle(...args);
  }
  return live.recordCaptchaTick(...args);
}
