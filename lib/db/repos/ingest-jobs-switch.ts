/**
 * ingest-jobs switched facade — same public API as ./ingest-jobs.
 *
 * Delegates to ./ingest-jobs-drizzle when DB_DRIVER=supabase, otherwise to
 * ./ingest-jobs (libsql, default). WRITE path: the whole ingest queue
 * (enqueue / claim / complete / fail) used to reach Turso directly, so under
 * DB_DRIVER=supabase a demo would enqueue against one database and a worker
 * would drain from another.
 */
import * as live from "./ingest-jobs";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export {
  INGEST_JOB_MAX_ATTEMPTS,
  INGEST_JOB_STALE_RUNNING_MS,
} from "./ingest-jobs";

export type {
  IngestJob,
  IngestJobStatus,
} from "./ingest-jobs";

export async function enqueueIngestJob(...args: Parameters<typeof live.enqueueIngestJob>): ReturnType<typeof live.enqueueIngestJob> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.enqueueIngestJobDrizzle(...args);
  }
  return live.enqueueIngestJob(...args);
}

export async function getIngestJob(...args: Parameters<typeof live.getIngestJob>): ReturnType<typeof live.getIngestJob> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.getIngestJobDrizzle(...args);
  }
  return live.getIngestJob(...args);
}

export async function countPendingIngestJobs(...args: Parameters<typeof live.countPendingIngestJobs>): ReturnType<typeof live.countPendingIngestJobs> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.countPendingIngestJobsDrizzle(...args);
  }
  return live.countPendingIngestJobs(...args);
}

export async function oldestPendingIngestAgeSeconds(...args: Parameters<typeof live.oldestPendingIngestAgeSeconds>): ReturnType<typeof live.oldestPendingIngestAgeSeconds> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.oldestPendingIngestAgeSecondsDrizzle(...args);
  }
  return live.oldestPendingIngestAgeSeconds(...args);
}

export async function listStaleRunningIngestJobs(...args: Parameters<typeof live.listStaleRunningIngestJobs>): ReturnType<typeof live.listStaleRunningIngestJobs> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.listStaleRunningIngestJobsDrizzle(...args);
  }
  return live.listStaleRunningIngestJobs(...args);
}

export async function reclaimStaleIngestJobs(...args: Parameters<typeof live.reclaimStaleIngestJobs>): ReturnType<typeof live.reclaimStaleIngestJobs> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.reclaimStaleIngestJobsDrizzle(...args);
  }
  return live.reclaimStaleIngestJobs(...args);
}

// CLAIM: the per-planilla mutual exclusion is DB-arbitrated on Postgres via a
// transaction-scoped advisory lock over the lane (see ingest-jobs-drizzle).
// The libsql version relies on SQLite serializing writers, which does not hold
// on Postgres — see that module's header for the full race analysis.
export async function claimNextIngestJob(...args: Parameters<typeof live.claimNextIngestJob>): ReturnType<typeof live.claimNextIngestJob> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.claimNextIngestJobDrizzle(...args);
  }
  return live.claimNextIngestJob(...args);
}

export async function claimNextIngestJobExcluding(...args: Parameters<typeof live.claimNextIngestJobExcluding>): ReturnType<typeof live.claimNextIngestJobExcluding> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.claimNextIngestJobExcludingDrizzle(...args);
  }
  return live.claimNextIngestJobExcluding(...args);
}

export async function claimNextIngestJobForPlanilla(...args: Parameters<typeof live.claimNextIngestJobForPlanilla>): ReturnType<typeof live.claimNextIngestJobForPlanilla> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.claimNextIngestJobForPlanillaDrizzle(...args);
  }
  return live.claimNextIngestJobForPlanilla(...args);
}

export async function completeIngestJob(...args: Parameters<typeof live.completeIngestJob>): ReturnType<typeof live.completeIngestJob> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.completeIngestJobDrizzle(...args);
  }
  return live.completeIngestJob(...args);
}

export async function failIngestJob(...args: Parameters<typeof live.failIngestJob>): ReturnType<typeof live.failIngestJob> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.failIngestJobDrizzle(...args);
  }
  return live.failIngestJob(...args);
}

export async function listIngestJobs(...args: Parameters<typeof live.listIngestJobs>): ReturnType<typeof live.listIngestJobs> {
  if (useSupabase()) {
    const mod = await import("./ingest-jobs-drizzle");
    return mod.listIngestJobsDrizzle(...args);
  }
  return live.listIngestJobs(...args);
}