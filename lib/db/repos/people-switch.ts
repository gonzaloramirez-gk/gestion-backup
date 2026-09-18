/**
 * people switched facade — same public API as ./people.
 *
 * Delegates to ./people-drizzle when DB_DRIVER=supabase, otherwise to
 * ./people (libsql, default). Generated at cutover; keep in lockstep with
 * ./people.ts (the behavioral source of truth).
 */
import * as live from "./people";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  Person,
  CelulaPerson,
} from "./people";

export {
  toPerson,
} from "./people";

export async function getPersonByEmail(...args: Parameters<typeof live.getPersonByEmail>): ReturnType<typeof live.getPersonByEmail> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.getPersonByEmailDrizzle(...args);
  }
  return live.getPersonByEmail(...args);
}

export async function getPersonByCanonical(...args: Parameters<typeof live.getPersonByCanonical>): ReturnType<typeof live.getPersonByCanonical> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.getPersonByCanonicalDrizzle(...args);
  }
  return live.getPersonByCanonical(...args);
}

export async function getPersonById(...args: Parameters<typeof live.getPersonById>): ReturnType<typeof live.getPersonById> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.getPersonByIdDrizzle(...args);
  }
  return live.getPersonById(...args);
}

export async function getPersonsByIds(...args: Parameters<typeof live.getPersonsByIds>): ReturnType<typeof live.getPersonsByIds> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.getPersonsByIdsDrizzle(...args);
  }
  return live.getPersonsByIds(...args);
}

export async function listPeople(...args: Parameters<typeof live.listPeople>): ReturnType<typeof live.listPeople> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.listPeopleDrizzle(...args);
  }
  return live.listPeople(...args);
}

export async function upsertGoogleClaims(...args: Parameters<typeof live.upsertGoogleClaims>): ReturnType<typeof live.upsertGoogleClaims> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.upsertGoogleClaimsDrizzle(...args);
  }
  return live.upsertGoogleClaims(...args);
}

export async function setPersonEmail(...args: Parameters<typeof live.setPersonEmail>): ReturnType<typeof live.setPersonEmail> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.setPersonEmailDrizzle(...args);
  }
  return live.setPersonEmail(...args);
}

export async function listPersonsByCelula(...args: Parameters<typeof live.listPersonsByCelula>): ReturnType<typeof live.listPersonsByCelula> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.listPersonsByCelulaDrizzle(...args);
  }
  return live.listPersonsByCelula(...args);
}

export async function listCelulas(...args: Parameters<typeof live.listCelulas>): ReturnType<typeof live.listCelulas> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.listCelulasDrizzle(...args);
  }
  return live.listCelulas(...args);
}

export async function setGoogleRefreshToken(...args: Parameters<typeof live.setGoogleRefreshToken>): ReturnType<typeof live.setGoogleRefreshToken> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.setGoogleRefreshTokenDrizzle(...args);
  }
  return live.setGoogleRefreshToken(...args);
}

export async function getGoogleRefreshToken(...args: Parameters<typeof live.getGoogleRefreshToken>): ReturnType<typeof live.getGoogleRefreshToken> {
  if (useSupabase()) {
    const mod = await import("./people-drizzle");
    return mod.getGoogleRefreshTokenDrizzle(...args);
  }
  return live.getGoogleRefreshToken(...args);
}
