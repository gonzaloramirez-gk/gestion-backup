/**
 * task-assignments switched facade — same public API as ./task-assignments.
 *
 * Delegates to ./task-assignments-drizzle when DB_DRIVER=supabase, otherwise to
 * ./task-assignments (libsql, default). Generated at cutover; keep in lockstep with
 * ./task-assignments.ts (the behavioral source of truth).
 */
import * as live from "./task-assignments";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  AssignmentInput,
  Assignment,
  AssignmentWithDetails,
  AssignManyResult,
  AssignmentActivityRow,
} from "./task-assignments";

export async function assignMany(...args: Parameters<typeof live.assignMany>): ReturnType<typeof live.assignMany> {
  if (useSupabase()) {
    const mod = await import("./task-assignments-drizzle");
    return mod.assignManyDrizzle(...args);
  }
  return live.assignMany(...args);
}

export async function listByRange(...args: Parameters<typeof live.listByRange>): ReturnType<typeof live.listByRange> {
  if (useSupabase()) {
    const mod = await import("./task-assignments-drizzle");
    return mod.listByRangeDrizzle(...args);
  }
  return live.listByRange(...args);
}

export async function listByDate(...args: Parameters<typeof live.listByDate>): ReturnType<typeof live.listByDate> {
  if (useSupabase()) {
    const mod = await import("./task-assignments-drizzle");
    return mod.listByDateDrizzle(...args);
  }
  return live.listByDate(...args);
}

export async function unassign(...args: Parameters<typeof live.unassign>): ReturnType<typeof live.unassign> {
  if (useSupabase()) {
    const mod = await import("./task-assignments-drizzle");
    return mod.unassignDrizzle(...args);
  }
  return live.unassign(...args);
}

export async function listForPersonOnDate(...args: Parameters<typeof live.listForPersonOnDate>): ReturnType<typeof live.listForPersonOnDate> {
  if (useSupabase()) {
    const mod = await import("./task-assignments-drizzle");
    return mod.listForPersonOnDateDrizzle(...args);
  }
  return live.listForPersonOnDate(...args);
}

export async function movePersonAssignment(...args: Parameters<typeof live.movePersonAssignment>): ReturnType<typeof live.movePersonAssignment> {
  if (useSupabase()) {
    const mod = await import("./task-assignments-drizzle");
    return mod.movePersonAssignmentDrizzle(...args);
  }
  return live.movePersonAssignment(...args);
}
