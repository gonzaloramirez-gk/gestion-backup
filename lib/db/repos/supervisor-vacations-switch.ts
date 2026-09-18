/**
 * supervisor-vacations switched facade — same public API as ./supervisor-vacations.
 *
 * Delegates to ./supervisor-vacations-drizzle when DB_DRIVER=supabase, otherwise to
 * ./supervisor-vacations (libsql, default). Generated at cutover; keep in lockstep with
 * ./supervisor-vacations.ts (the behavioral source of truth).
 */
import * as live from "./supervisor-vacations";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  SupervisorVacationBlock,
  SupervisorVacationRequest,
  NewSupervisorVacationRequest,
  SupervisorVacationConfig,
} from "./supervisor-vacations";

export {
  VacationConflictError,
  VacationOwnConflictError,
} from "./supervisor-vacations";

export async function insertSupervisorVacationRequest(...args: Parameters<typeof live.insertSupervisorVacationRequest>): ReturnType<typeof live.insertSupervisorVacationRequest> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.insertSupervisorVacationRequestDrizzle(...args);
  }
  return live.insertSupervisorVacationRequest(...args);
}

export async function setSupervisorVacationStatus(...args: Parameters<typeof live.setSupervisorVacationStatus>): ReturnType<typeof live.setSupervisorVacationStatus> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.setSupervisorVacationStatusDrizzle(...args);
  }
  return live.setSupervisorVacationStatus(...args);
}

export async function getSupervisorVacationRequest(...args: Parameters<typeof live.getSupervisorVacationRequest>): ReturnType<typeof live.getSupervisorVacationRequest> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.getSupervisorVacationRequestDrizzle(...args);
  }
  return live.getSupervisorVacationRequest(...args);
}

export async function listSupervisorVacationsByCelula(...args: Parameters<typeof live.listSupervisorVacationsByCelula>): ReturnType<typeof live.listSupervisorVacationsByCelula> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.listSupervisorVacationsByCelulaDrizzle(...args);
  }
  return live.listSupervisorVacationsByCelula(...args);
}

export async function listAllSupervisorVacations(...args: Parameters<typeof live.listAllSupervisorVacations>): ReturnType<typeof live.listAllSupervisorVacations> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.listAllSupervisorVacationsDrizzle(...args);
  }
  return live.listAllSupervisorVacations(...args);
}

export async function listSupervisorVacationsByUser(...args: Parameters<typeof live.listSupervisorVacationsByUser>): ReturnType<typeof live.listSupervisorVacationsByUser> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.listSupervisorVacationsByUserDrizzle(...args);
  }
  return live.listSupervisorVacationsByUser(...args);
}

export async function getSupervisorVacationConfig(...args: Parameters<typeof live.getSupervisorVacationConfig>): ReturnType<typeof live.getSupervisorVacationConfig> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.getSupervisorVacationConfigDrizzle(...args);
  }
  return live.getSupervisorVacationConfig(...args);
}

export async function upsertSupervisorVacationConfig(...args: Parameters<typeof live.upsertSupervisorVacationConfig>): ReturnType<typeof live.upsertSupervisorVacationConfig> {
  if (useSupabase()) {
    const mod = await import("./supervisor-vacations-drizzle");
    return mod.upsertSupervisorVacationConfigDrizzle(...args);
  }
  return live.upsertSupervisorVacationConfig(...args);
}
