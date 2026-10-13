/**
 * captcha-slack-bot switched facade — same public API as ./captcha-slack-bot.
 *
 * Delegates to ./captcha-slack-bot-drizzle when DB_DRIVER=supabase, otherwise to
 * ./captcha-slack-bot (libsql, default). Generated at cutover; keep in lockstep
 * with ./captcha-slack-bot.ts (the behavioral source of truth).
 */
import * as live from "./captcha-slack-bot";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  CaptchaBotConfig,
  CaptchaBotKind,
  CaptchaBotMessage,
  CaptchaBotTemplate,
} from "./captcha-slack-bot";

export {
  CAPTCHA_BOT_CONFIG_DEFAULTS,
  normalizeCaptchaBotKind,
} from "./captcha-slack-bot";

export async function getCaptchaBotConfig(...args: Parameters<typeof live.getCaptchaBotConfig>): ReturnType<typeof live.getCaptchaBotConfig> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.getCaptchaBotConfigDrizzle(...args);
  }
  return live.getCaptchaBotConfig(...args);
}

export async function upsertCaptchaBotConfig(...args: Parameters<typeof live.upsertCaptchaBotConfig>): ReturnType<typeof live.upsertCaptchaBotConfig> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.upsertCaptchaBotConfigDrizzle(...args);
  }
  return live.upsertCaptchaBotConfig(...args);
}

export async function setCaptchaBotPendingAbove(...args: Parameters<typeof live.setCaptchaBotPendingAbove>): ReturnType<typeof live.setCaptchaBotPendingAbove> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.setCaptchaBotPendingAboveDrizzle(...args);
  }
  return live.setCaptchaBotPendingAbove(...args);
}

export async function listCaptchaBotTemplates(...args: Parameters<typeof live.listCaptchaBotTemplates>): ReturnType<typeof live.listCaptchaBotTemplates> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.listCaptchaBotTemplatesDrizzle(...args);
  }
  return live.listCaptchaBotTemplates(...args);
}

export async function getCaptchaBotTemplate(...args: Parameters<typeof live.getCaptchaBotTemplate>): ReturnType<typeof live.getCaptchaBotTemplate> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.getCaptchaBotTemplateDrizzle(...args);
  }
  return live.getCaptchaBotTemplate(...args);
}

export async function insertCaptchaBotTemplate(...args: Parameters<typeof live.insertCaptchaBotTemplate>): ReturnType<typeof live.insertCaptchaBotTemplate> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.insertCaptchaBotTemplateDrizzle(...args);
  }
  return live.insertCaptchaBotTemplate(...args);
}

export async function updateCaptchaBotTemplate(...args: Parameters<typeof live.updateCaptchaBotTemplate>): ReturnType<typeof live.updateCaptchaBotTemplate> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.updateCaptchaBotTemplateDrizzle(...args);
  }
  return live.updateCaptchaBotTemplate(...args);
}

export async function deleteCaptchaBotTemplate(...args: Parameters<typeof live.deleteCaptchaBotTemplate>): ReturnType<typeof live.deleteCaptchaBotTemplate> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.deleteCaptchaBotTemplateDrizzle(...args);
  }
  return live.deleteCaptchaBotTemplate(...args);
}

export async function claimCaptchaBotRankingSlot(...args: Parameters<typeof live.claimCaptchaBotRankingSlot>): ReturnType<typeof live.claimCaptchaBotRankingSlot> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.claimCaptchaBotRankingSlotDrizzle(...args);
  }
  return live.claimCaptchaBotRankingSlot(...args);
}

export async function finalizeCaptchaBotMessage(...args: Parameters<typeof live.finalizeCaptchaBotMessage>): ReturnType<typeof live.finalizeCaptchaBotMessage> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.finalizeCaptchaBotMessageDrizzle(...args);
  }
  return live.finalizeCaptchaBotMessage(...args);
}

export async function recordCaptchaBotPending(...args: Parameters<typeof live.recordCaptchaBotPending>): ReturnType<typeof live.recordCaptchaBotPending> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.recordCaptchaBotPendingDrizzle(...args);
  }
  return live.recordCaptchaBotPending(...args);
}

export async function recordCaptchaBotRankingManual(...args: Parameters<typeof live.recordCaptchaBotRankingManual>): ReturnType<typeof live.recordCaptchaBotRankingManual> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.recordCaptchaBotRankingManualDrizzle(...args);
  }
  return live.recordCaptchaBotRankingManual(...args);
}

export async function lastCaptchaBotMessage(...args: Parameters<typeof live.lastCaptchaBotMessage>): ReturnType<typeof live.lastCaptchaBotMessage> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.lastCaptchaBotMessageDrizzle(...args);
  }
  return live.lastCaptchaBotMessage(...args);
}

export async function listCaptchaBotMessages(...args: Parameters<typeof live.listCaptchaBotMessages>): ReturnType<typeof live.listCaptchaBotMessages> {
  if (useSupabase()) {
    const mod = await import("./captcha-slack-bot-drizzle");
    return mod.listCaptchaBotMessagesDrizzle(...args);
  }
  return live.listCaptchaBotMessages(...args);
}
