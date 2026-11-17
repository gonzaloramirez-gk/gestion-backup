/**
 * captcha-day-stats switched facade — same public API as ./captcha-day-stats.
 *
 * Delegates to ./captcha-day-stats-drizzle when DB_DRIVER=supabase, otherwise
 * to ./captcha-day-stats (libsql, default). Keep in lockstep with the libsql
 * module, which is the behavioral source of truth.
 */
import * as live from "./captcha-day-stats";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type { CaptchaDayStatsRow } from "./captcha-day-stats";

export async function replaceCaptchaDayStats(
  ...args: Parameters<typeof live.replaceCaptchaDayStats>
): ReturnType<typeof live.replaceCaptchaDayStats> {
  if (useSupabase()) {
    const mod = await import("./captcha-day-stats-drizzle");
    return mod.replaceCaptchaDayStatsDrizzle(...args);
  }
  return live.replaceCaptchaDayStats(...args);
}

export async function listCaptchaDayStatsByRange(
  ...args: Parameters<typeof live.listCaptchaDayStatsByRange>
): ReturnType<typeof live.listCaptchaDayStatsByRange> {
  if (useSupabase()) {
    const mod = await import("./captcha-day-stats-drizzle");
    return mod.listCaptchaDayStatsByRangeDrizzle(...args);
  }
  return live.listCaptchaDayStatsByRange(...args);
}

export async function pruneCaptchaTasks(
  ...args: Parameters<typeof live.pruneCaptchaTasks>
): ReturnType<typeof live.pruneCaptchaTasks> {
  if (useSupabase()) {
    const mod = await import("./captcha-day-stats-drizzle");
    return mod.pruneCaptchaTasksDrizzle(...args);
  }
  return live.pruneCaptchaTasks(...args);
}

export async function listCaptchaRollupDays(
  ...args: Parameters<typeof live.listCaptchaRollupDays>
): ReturnType<typeof live.listCaptchaRollupDays> {
  if (useSupabase()) {
    const mod = await import("./captcha-day-stats-drizzle");
    return mod.listCaptchaRollupDaysDrizzle(...args);
  }
  return live.listCaptchaRollupDays(...args);
}
