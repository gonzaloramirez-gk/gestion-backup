/**
 * vacations switched facade — same public API as ./vacations.
 *
 * Delegates to ./vacations-drizzle when DB_DRIVER=supabase, otherwise to
 * ./vacations (libsql, default). Generated at cutover; keep in lockstep with
 * ./vacations.ts (the behavioral source of truth).
 */
import * as live from "./vacations";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  VacationBlock,
  VacationRequest,
  NewVacationRequest,
} from "./vacations";

export {
  VacationConflictError,
  VacationOwnConflictError,
} from "./vacations";

export async function insertVacationRequest(...args: Parameters<typeof live.insertVacationRequest>): ReturnType<typeof live.insertVacationRequest> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.insertVacationRequestDrizzle(...args);
  }
  return live.insertVacationRequest(...args);
}

export async function updateVacationRequestBlocks(...args: Parameters<typeof live.updateVacationRequestBlocks>): ReturnType<typeof live.updateVacationRequestBlocks> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.updateVacationRequestBlocksDrizzle(...args);
  }
  return live.updateVacationRequestBlocks(...args);
}

export async function cancelVacationRequest(...args: Parameters<typeof live.cancelVacationRequest>): ReturnType<typeof live.cancelVacationRequest> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.cancelVacationRequestDrizzle(...args);
  }
  return live.cancelVacationRequest(...args);
}

export async function getVacationRequest(...args: Parameters<typeof live.getVacationRequest>): ReturnType<typeof live.getVacationRequest> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.getVacationRequestDrizzle(...args);
  }
  return live.getVacationRequest(...args);
}

export async function listVacationsByCelula(...args: Parameters<typeof live.listVacationsByCelula>): ReturnType<typeof live.listVacationsByCelula> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.listVacationsByCelulaDrizzle(...args);
  }
  return live.listVacationsByCelula(...args);
}

export async function listVacationsByMember(...args: Parameters<typeof live.listVacationsByMember>): ReturnType<typeof live.listVacationsByMember> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.listVacationsByMemberDrizzle(...args);
  }
  return live.listVacationsByMember(...args);
}

export async function setVacationApproval(...args: Parameters<typeof live.setVacationApproval>): ReturnType<typeof live.setVacationApproval> {
  if (useSupabase()) {
    const mod = await import("./vacations-drizzle");
    return mod.setVacationApprovalDrizzle(...args);
  }
  return live.setVacationApproval(...args);
}
