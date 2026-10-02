/**
 * gap-excess-buckets switched facade — same public API as
 * ./gap-excess-buckets.
 *
 * Delegates to ./gap-excess-buckets-drizzle when DB_DRIVER=supabase, otherwise
 * to ./gap-excess-buckets (libsql, default).
 */
import * as live from "./gap-excess-buckets";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export {
  gapExcessScopeKey,
} from "./gap-excess-buckets";

export type {
  GapExcessBucket,
  UpsertGapExcessBucketInput,
} from "./gap-excess-buckets";

// WRITE: the DELETE+INSERT replace runs in ONE transaction on Postgres so no
// reader observes the empty window — see replaceGapExcessBucketsForTaskDatesDrizzle.
export async function replaceGapExcessBucketsForTaskDates(...args: Parameters<typeof live.replaceGapExcessBucketsForTaskDates>): ReturnType<typeof live.replaceGapExcessBucketsForTaskDates> {
  if (useSupabase()) {
    const mod = await import("./gap-excess-buckets-drizzle");
    return mod.replaceGapExcessBucketsForTaskDatesDrizzle(...args);
  }
  return live.replaceGapExcessBucketsForTaskDates(...args);
}

export async function upsertGapExcessBuckets(...args: Parameters<typeof live.upsertGapExcessBuckets>): ReturnType<typeof live.upsertGapExcessBuckets> {
  if (useSupabase()) {
    const mod = await import("./gap-excess-buckets-drizzle");
    return mod.upsertGapExcessBucketsDrizzle(...args);
  }
  return live.upsertGapExcessBuckets(...args);
}

export async function listGapExcessBucketsByRange(...args: Parameters<typeof live.listGapExcessBucketsByRange>): ReturnType<typeof live.listGapExcessBucketsByRange> {
  if (useSupabase()) {
    const mod = await import("./gap-excess-buckets-drizzle");
    return mod.listGapExcessBucketsByRangeDrizzle(...args);
  }
  return live.listGapExcessBucketsByRange(...args);
}

/**
 * Statement builder for ONE task's bucket replacement, shared by the libsql
 * batch writers.
 *
 * DELIBERATELY NOT SWITCHED, and it is a pure function: it returns
 * `@libsql/client` `InStatement[]` — a libsql wire type with no Postgres
 * equivalent (the Drizzle side builds statements through the query builder
 * inside replaceGapExcessBucketsForTaskDatesDrizzle instead).
 *
 * Its only consumer is lib/db/repos/initiatives.ts, which is itself a libsql
 * repo: it builds these statements to hand to `client.batch()` inside the
 * libsql-only maintenance path. Routing it per driver would mean returning
 * `InStatement[]` on one engine and something else on the other behind one
 * signature — a type lie. There is no database access here, so this is not a
 * boundary crossing, and tests/db-driver-boundaries.test.ts correctly does not
 * treat it as an unwired facade (it only inspects `export async function`).
 */
export function gapExcessBucketStatements(...args: Parameters<typeof live.gapExcessBucketStatements>): ReturnType<typeof live.gapExcessBucketStatements> {
  return live.gapExcessBucketStatements(...args);
}