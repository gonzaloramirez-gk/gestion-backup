/**
 * initiative-metrics switched facade — same public API as
 * ./initiative-metrics.
 *
 * Delegates to ./initiative-metrics-drizzle when DB_DRIVER=supabase, otherwise
 * to ./initiative-metrics (libsql, default).
 */
import * as live from "./initiative-metrics";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  InitiativeMetricSource,
  InitiativeUserMetric,
  UpsertInitiativeUserMetricInput,
} from "./initiative-metrics";

// WRITE: the full-recompute replace runs in ONE transaction on Postgres so a
// reader never observes the DELETE/INSERT window — see
// replaceInitiativeUserMetricsDrizzle.
export async function replaceInitiativeUserMetrics(...args: Parameters<typeof live.replaceInitiativeUserMetrics>): ReturnType<typeof live.replaceInitiativeUserMetrics> {
  if (useSupabase()) {
    const mod = await import("./initiative-metrics-drizzle");
    return mod.replaceInitiativeUserMetricsDrizzle(...args);
  }
  return live.replaceInitiativeUserMetrics(...args);
}

export async function listInitiativeUserMetrics(...args: Parameters<typeof live.listInitiativeUserMetrics>): ReturnType<typeof live.listInitiativeUserMetrics> {
  if (useSupabase()) {
    const mod = await import("./initiative-metrics-drizzle");
    return mod.listInitiativeUserMetricsDrizzle(...args);
  }
  return live.listInitiativeUserMetrics(...args);
}

export async function listInitiativeUserMetricsByInitiatives(...args: Parameters<typeof live.listInitiativeUserMetricsByInitiatives>): ReturnType<typeof live.listInitiativeUserMetricsByInitiatives> {
  if (useSupabase()) {
    const mod = await import("./initiative-metrics-drizzle");
    return mod.listInitiativeUserMetricsByInitiativesDrizzle(...args);
  }
  return live.listInitiativeUserMetricsByInitiatives(...args);
}