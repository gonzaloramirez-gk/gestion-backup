/**
 * rpc-links switched facade — same public API as ./rpc-links.
 *
 * Delegates to ./rpc-links-drizzle when DB_DRIVER=supabase, otherwise to
 * ./rpc-links (libsql, default). Generated at cutover; keep in lockstep with
 * ./rpc-links.ts (the behavioral source of truth).
 */
import * as live from "./rpc-links";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  RpcPersonLink,
} from "./rpc-links";

export {
  normalizeRpcUsername,
} from "./rpc-links";

export async function getRpcPersonLink(...args: Parameters<typeof live.getRpcPersonLink>): ReturnType<typeof live.getRpcPersonLink> {
  if (useSupabase()) {
    const mod = await import("./rpc-links-drizzle");
    return mod.getRpcPersonLinkDrizzle(...args);
  }
  return live.getRpcPersonLink(...args);
}

export async function getRpcPersonLinksMap(...args: Parameters<typeof live.getRpcPersonLinksMap>): ReturnType<typeof live.getRpcPersonLinksMap> {
  if (useSupabase()) {
    const mod = await import("./rpc-links-drizzle");
    return mod.getRpcPersonLinksMapDrizzle(...args);
  }
  return live.getRpcPersonLinksMap(...args);
}

export async function upsertRpcPersonLink(...args: Parameters<typeof live.upsertRpcPersonLink>): ReturnType<typeof live.upsertRpcPersonLink> {
  if (useSupabase()) {
    const mod = await import("./rpc-links-drizzle");
    return mod.upsertRpcPersonLinkDrizzle(...args);
  }
  return live.upsertRpcPersonLink(...args);
}

export async function deleteRpcPersonLink(...args: Parameters<typeof live.deleteRpcPersonLink>): ReturnType<typeof live.deleteRpcPersonLink> {
  if (useSupabase()) {
    const mod = await import("./rpc-links-drizzle");
    return mod.deleteRpcPersonLinkDrizzle(...args);
  }
  return live.deleteRpcPersonLink(...args);
}

export async function listRpcPersonLinks(...args: Parameters<typeof live.listRpcPersonLinks>): ReturnType<typeof live.listRpcPersonLinks> {
  if (useSupabase()) {
    const mod = await import("./rpc-links-drizzle");
    return mod.listRpcPersonLinksDrizzle(...args);
  }
  return live.listRpcPersonLinks(...args);
}
