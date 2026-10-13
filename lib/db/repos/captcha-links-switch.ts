/**
 * captcha-links switched facade — same public API as ./captcha-links.
 *
 * Delegates to ./captcha-links-drizzle when DB_DRIVER=supabase, otherwise to
 * ./captcha-links (libsql, default). Generated at cutover; keep in lockstep with
 * ./captcha-links.ts (the behavioral source of truth).
 */
import * as live from "./captcha-links";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export {
  normalizeCaptchaEmail,
} from "./captcha-links";

export async function getCaptchaEmailLinksMap(...args: Parameters<typeof live.getCaptchaEmailLinksMap>): ReturnType<typeof live.getCaptchaEmailLinksMap> {
  if (useSupabase()) {
    const mod = await import("./captcha-links-drizzle");
    return mod.getCaptchaEmailLinksMapDrizzle(...args);
  }
  return live.getCaptchaEmailLinksMap(...args);
}

export async function upsertCaptchaEmailLink(...args: Parameters<typeof live.upsertCaptchaEmailLink>): ReturnType<typeof live.upsertCaptchaEmailLink> {
  if (useSupabase()) {
    const mod = await import("./captcha-links-drizzle");
    return mod.upsertCaptchaEmailLinkDrizzle(...args);
  }
  return live.upsertCaptchaEmailLink(...args);
}

export async function deleteCaptchaEmailLink(...args: Parameters<typeof live.deleteCaptchaEmailLink>): ReturnType<typeof live.deleteCaptchaEmailLink> {
  if (useSupabase()) {
    const mod = await import("./captcha-links-drizzle");
    return mod.deleteCaptchaEmailLinkDrizzle(...args);
  }
  return live.deleteCaptchaEmailLink(...args);
}

export async function listCaptchaEmailLinks(...args: Parameters<typeof live.listCaptchaEmailLinks>): ReturnType<typeof live.listCaptchaEmailLinks> {
  if (useSupabase()) {
    const mod = await import("./captcha-links-drizzle");
    return mod.listCaptchaEmailLinksDrizzle(...args);
  }
  return live.listCaptchaEmailLinks(...args);
}

export async function getPersonIdsByEmails(...args: Parameters<typeof live.getPersonIdsByEmails>): ReturnType<typeof live.getPersonIdsByEmails> {
  if (useSupabase()) {
    const mod = await import("./captcha-links-drizzle");
    return mod.getPersonIdsByEmailsDrizzle(...args);
  }
  return live.getPersonIdsByEmails(...args);
}
