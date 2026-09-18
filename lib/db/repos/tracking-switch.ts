/**
 * tracking switched facade — same public API as ./tracking.
 *
 * Delegates to ./tracking-drizzle when DB_DRIVER=supabase, otherwise to
 * ./tracking (libsql, default). Generated at cutover; keep in lockstep with
 * ./tracking.ts (the behavioral source of truth).
 */
import * as live from "./tracking";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  NewTrackingTask,
  NewTrackingEvaluation,
  NewTrackingRecord,
  UpdateTrackingRecord,
  TrackingEvaluationWithRecord,
} from "./tracking";

export async function listTrackingRecords(...args: Parameters<typeof live.listTrackingRecords>): ReturnType<typeof live.listTrackingRecords> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.listTrackingRecordsDrizzle(...args);
  }
  return live.listTrackingRecords(...args);
}

export async function listTrackingByMember(...args: Parameters<typeof live.listTrackingByMember>): ReturnType<typeof live.listTrackingByMember> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.listTrackingByMemberDrizzle(...args);
  }
  return live.listTrackingByMember(...args);
}

export async function getTrackingById(...args: Parameters<typeof live.getTrackingById>): ReturnType<typeof live.getTrackingById> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.getTrackingByIdDrizzle(...args);
  }
  return live.getTrackingById(...args);
}

export async function insertTrackingRecord(...args: Parameters<typeof live.insertTrackingRecord>): ReturnType<typeof live.insertTrackingRecord> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.insertTrackingRecordDrizzle(...args);
  }
  return live.insertTrackingRecord(...args);
}

export async function updateTrackingRecord(...args: Parameters<typeof live.updateTrackingRecord>): ReturnType<typeof live.updateTrackingRecord> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.updateTrackingRecordDrizzle(...args);
  }
  return live.updateTrackingRecord(...args);
}

export async function deleteTrackingRecord(...args: Parameters<typeof live.deleteTrackingRecord>): ReturnType<typeof live.deleteTrackingRecord> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.deleteTrackingRecordDrizzle(...args);
  }
  return live.deleteTrackingRecord(...args);
}

export async function listTrackingTasksByRecords(...args: Parameters<typeof live.listTrackingTasksByRecords>): ReturnType<typeof live.listTrackingTasksByRecords> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.listTrackingTasksByRecordsDrizzle(...args);
  }
  return live.listTrackingTasksByRecords(...args);
}

export async function insertTrackingTask(...args: Parameters<typeof live.insertTrackingTask>): ReturnType<typeof live.insertTrackingTask> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.insertTrackingTaskDrizzle(...args);
  }
  return live.insertTrackingTask(...args);
}

export async function deleteTrackingTask(...args: Parameters<typeof live.deleteTrackingTask>): ReturnType<typeof live.deleteTrackingTask> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.deleteTrackingTaskDrizzle(...args);
  }
  return live.deleteTrackingTask(...args);
}

export async function listEvaluationsByRecords(...args: Parameters<typeof live.listEvaluationsByRecords>): ReturnType<typeof live.listEvaluationsByRecords> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.listEvaluationsByRecordsDrizzle(...args);
  }
  return live.listEvaluationsByRecords(...args);
}

export async function replaceTrackingEvaluations(...args: Parameters<typeof live.replaceTrackingEvaluations>): ReturnType<typeof live.replaceTrackingEvaluations> {
  if (useSupabase()) {
    const mod = await import("./tracking-drizzle");
    return mod.replaceTrackingEvaluationsDrizzle(...args);
  }
  return live.replaceTrackingEvaluations(...args);
}
