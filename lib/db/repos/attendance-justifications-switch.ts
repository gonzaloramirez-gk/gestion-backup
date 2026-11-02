/**
 * attendance-justifications switched facade — same public API as
 * ./attendance-justifications.
 *
 * Delegates to ./attendance-justifications-drizzle when DB_DRIVER=supabase,
 * otherwise to ./attendance-justifications (libsql, default). Keep in lockstep
 * with ./attendance-justifications.ts (the behavioral source of truth).
 */
import * as live from "./attendance-justifications";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type { NewAttendanceJustification } from "./attendance-justifications";

export async function listActiveJustificationsByMembers(...args: Parameters<typeof live.listActiveJustificationsByMembers>): ReturnType<typeof live.listActiveJustificationsByMembers> {
  if (useSupabase()) {
    const mod = await import("./attendance-justifications-drizzle");
    return mod.listActiveJustificationsByMembersDrizzle(...args);
  }
  return live.listActiveJustificationsByMembers(...args);
}

export async function getActiveJustification(...args: Parameters<typeof live.getActiveJustification>): ReturnType<typeof live.getActiveJustification> {
  if (useSupabase()) {
    const mod = await import("./attendance-justifications-drizzle");
    return mod.getActiveJustificationDrizzle(...args);
  }
  return live.getActiveJustification(...args);
}

export async function listActiveJustificationsByMembersAndDates(...args: Parameters<typeof live.listActiveJustificationsByMembersAndDates>): ReturnType<typeof live.listActiveJustificationsByMembersAndDates> {
  if (useSupabase()) {
    const mod = await import("./attendance-justifications-drizzle");
    return mod.listActiveJustificationsByMembersAndDatesDrizzle(...args);
  }
  return live.listActiveJustificationsByMembersAndDates(...args);
}

export async function createAttendanceJustification(...args: Parameters<typeof live.createAttendanceJustification>): ReturnType<typeof live.createAttendanceJustification> {
  if (useSupabase()) {
    const mod = await import("./attendance-justifications-drizzle");
    return mod.createAttendanceJustificationDrizzle(...args);
  }
  return live.createAttendanceJustification(...args);
}

export async function voidAttendanceJustification(...args: Parameters<typeof live.voidAttendanceJustification>): ReturnType<typeof live.voidAttendanceJustification> {
  if (useSupabase()) {
    const mod = await import("./attendance-justifications-drizzle");
    return mod.voidAttendanceJustificationDrizzle(...args);
  }
  return live.voidAttendanceJustification(...args);
}
