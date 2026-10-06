/**
 * api-tokens switched facade — same public API as ./api-tokens.
 *
 * Delegates to ./api-tokens-drizzle when DB_DRIVER=supabase, otherwise to
 * ./api-tokens (libsql, default). The Drizzle module returns camelCase rows,
 * the domain shape is camelCase here too, so no facade-level remap is needed.
 */
import * as live from "./api-tokens";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type { ApiToken } from "./api-tokens";

export async function insertApiToken(...args: Parameters<typeof live.insertApiToken>): ReturnType<typeof live.insertApiToken> {
  if (useSupabase()) {
    const mod = await import("./api-tokens-drizzle");
    return mod.insertApiTokenDrizzle(...args);
  }
  return live.insertApiToken(...args);
}

export async function findActiveApiTokenByHash(...args: Parameters<typeof live.findActiveApiTokenByHash>): ReturnType<typeof live.findActiveApiTokenByHash> {
  if (useSupabase()) {
    const mod = await import("./api-tokens-drizzle");
    return mod.findActiveApiTokenByHashDrizzle(...args);
  }
  return live.findActiveApiTokenByHash(...args);
}

export async function revokeApiToken(...args: Parameters<typeof live.revokeApiToken>): ReturnType<typeof live.revokeApiToken> {
  if (useSupabase()) {
    const mod = await import("./api-tokens-drizzle");
    return mod.revokeApiTokenDrizzle(...args);
  }
  return live.revokeApiToken(...args);
}

export async function listApiTokensByUser(...args: Parameters<typeof live.listApiTokensByUser>): ReturnType<typeof live.listApiTokensByUser> {
  if (useSupabase()) {
    const mod = await import("./api-tokens-drizzle");
    return mod.listApiTokensByUserDrizzle(...args);
  }
  return live.listApiTokensByUser(...args);
}

export async function getApiFeedbackRequest(...args: Parameters<typeof live.getApiFeedbackRequest>): ReturnType<typeof live.getApiFeedbackRequest> {
  if (useSupabase()) {
    const mod = await import("./api-tokens-drizzle");
    return mod.getApiFeedbackRequestDrizzle(...args);
  }
  return live.getApiFeedbackRequest(...args);
}

export async function insertApiFeedbackRequest(...args: Parameters<typeof live.insertApiFeedbackRequest>): ReturnType<typeof live.insertApiFeedbackRequest> {
  if (useSupabase()) {
    const mod = await import("./api-tokens-drizzle");
    return mod.insertApiFeedbackRequestDrizzle(...args);
  }
  return live.insertApiFeedbackRequest(...args);
}
