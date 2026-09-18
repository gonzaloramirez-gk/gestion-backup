/**
 * slack-person-links switched facade — same public API as ./slack-person-links.
 *
 * Delegates to ./slack-person-links-drizzle when DB_DRIVER=supabase, otherwise to
 * ./slack-person-links (libsql, default). Generated at cutover; keep in lockstep with
 * ./slack-person-links.ts (the behavioral source of truth).
 */
import * as live from "./slack-person-links";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  SlackPersonLink,
} from "./slack-person-links";

export async function getSlackPersonLink(...args: Parameters<typeof live.getSlackPersonLink>): ReturnType<typeof live.getSlackPersonLink> {
  if (useSupabase()) {
    const mod = await import("./slack-person-links-drizzle");
    return mod.getSlackPersonLinkDrizzle(...args);
  }
  return live.getSlackPersonLink(...args);
}

export async function upsertSlackPersonLink(...args: Parameters<typeof live.upsertSlackPersonLink>): ReturnType<typeof live.upsertSlackPersonLink> {
  if (useSupabase()) {
    const mod = await import("./slack-person-links-drizzle");
    return mod.upsertSlackPersonLinkDrizzle(...args);
  }
  return live.upsertSlackPersonLink(...args);
}

export async function deleteSlackPersonLink(...args: Parameters<typeof live.deleteSlackPersonLink>): ReturnType<typeof live.deleteSlackPersonLink> {
  if (useSupabase()) {
    const mod = await import("./slack-person-links-drizzle");
    return mod.deleteSlackPersonLinkDrizzle(...args);
  }
  return live.deleteSlackPersonLink(...args);
}

export async function listSlackPersonLinks(...args: Parameters<typeof live.listSlackPersonLinks>): ReturnType<typeof live.listSlackPersonLinks> {
  if (useSupabase()) {
    const mod = await import("./slack-person-links-drizzle");
    return mod.listSlackPersonLinksDrizzle(...args);
  }
  return live.listSlackPersonLinks(...args);
}
