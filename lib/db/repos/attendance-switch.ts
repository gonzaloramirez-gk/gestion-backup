/**
 * attendance switched facade — same public API as ./attendance.
 *
 * Delegates to ./attendance-drizzle when DB_DRIVER=supabase, otherwise to
 * ./attendance (libsql, default). Generated at cutover; keep in lockstep with
 * ./attendance.ts (the behavioral source of truth).
 */
import * as live from "./attendance";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export async function listAttendanceByMember(...args: Parameters<typeof live.listAttendanceByMember>): ReturnType<typeof live.listAttendanceByMember> {
  if (useSupabase()) {
    const mod = await import("./attendance-drizzle");
    return mod.listAttendanceByMemberDrizzle(...args);
  }
  return live.listAttendanceByMember(...args);
}

export async function listAttendanceByDate(...args: Parameters<typeof live.listAttendanceByDate>): ReturnType<typeof live.listAttendanceByDate> {
  if (useSupabase()) {
    const mod = await import("./attendance-drizzle");
    return mod.listAttendanceByDateDrizzle(...args);
  }
  return live.listAttendanceByDate(...args);
}

export async function markAttendance(...args: Parameters<typeof live.markAttendance>): ReturnType<typeof live.markAttendance> {
  if (useSupabase()) {
    const mod = await import("./attendance-drizzle");
    return mod.markAttendanceDrizzle(...args);
  }
  return live.markAttendance(...args);
}

export async function unmarkAttendance(...args: Parameters<typeof live.unmarkAttendance>): ReturnType<typeof live.unmarkAttendance> {
  if (useSupabase()) {
    const mod = await import("./attendance-drizzle");
    return mod.unmarkAttendanceDrizzle(...args);
  }
  return live.unmarkAttendance(...args);
}
