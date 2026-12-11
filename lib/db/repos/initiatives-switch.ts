/**
 * initiatives switched facade — same public API as ./initiatives.
 *
 * Delegates to ./initiatives-drizzle when DB_DRIVER=supabase, otherwise to
 * ./initiatives (libsql, default). The Drizzle module returns camelCase rows,
 * so the facade maps them back to the snake_case domain shape the libsql repo
 * (and every caller) expects.
 */
import * as live from "./initiatives";
import { getDbDriver } from "../driver";
import { withReadCache } from "../read-cache";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  InitiativeInput,
  DeliveryInput,
} from "./initiatives";

export type {
  InitiativeDailyGapStatsRow,
  InitiativeDeliveryDailyRow,
} from "../schema";

export {
  compareDeliveriesBySubmittedAt,
} from "./initiatives";

type DrizzleDelivery = Awaited<ReturnType<typeof import("./initiatives-drizzle").listDeliveriesByDateDrizzle>>[number];
type DrizzleInitiative = Awaited<ReturnType<typeof import("./initiatives-drizzle").listInitiativesDrizzle>>[number];

function fromDelivery(r: DrizzleDelivery) {
  return {
    event_id: r.eventId,
    schema_id: r.schemaId,
    task_id: r.taskId,
    rpc_user_id: r.rpcUserId,
    rpc_username: r.rpcUsername,
    rpc_full_name: r.rpcFullName,
    task_type: r.taskType,
    submitted_at: r.submittedAt,
    art_date: r.artDate,
    duration_seconds: r.durationSeconds,
    attempt_number: r.attemptNumber,
    team_owner: r.teamOwner,
    bu: r.bu,
    track: r.track,
    activity: r.activity,
    initiative_name: r.initiativeName,
  };
}

function fromInitiative(r: DrizzleInitiative) {
  return {
    schema_id: r.schemaId,
    name: r.name,
    team_owner: r.teamOwner,
    bu: r.bu,
    track: r.track,
    // Management surface (085): per-initiative gap tolerance and the reversible
    // archive flag. Same names/shape the libsql row has.
    max_gap_tolerance_seconds: r.maxGapToleranceSeconds,
    archived_at: r.archivedAt,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  };
}

export async function upsertInitiative(...args: Parameters<typeof live.upsertInitiative>): ReturnType<typeof live.upsertInitiative> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.upsertInitiativeDrizzle(...args);
  }
  return live.upsertInitiative(...args);
}

export async function upsertDelivery(...args: Parameters<typeof live.upsertDelivery>): ReturnType<typeof live.upsertDelivery> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.upsertDeliveryDrizzle(...args);
  }
  return live.upsertDelivery(...args);
}

export async function upsertDeliveriesBatch(...args: Parameters<typeof live.upsertDeliveriesBatch>): ReturnType<typeof live.upsertDeliveriesBatch> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.upsertDeliveriesBatchDrizzle(...args);
  }
  return live.upsertDeliveriesBatch(...args);
}

export async function listDeliveriesByDate(...args: Parameters<typeof live.listDeliveriesByDate>): ReturnType<typeof live.listDeliveriesByDate> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listDeliveriesByDateDrizzle(...args)).map(fromDelivery);
  }
  return live.listDeliveriesByDate(...args);
}

export async function listDeliveriesByDateAndSchema(...args: Parameters<typeof live.listDeliveriesByDateAndSchema>): ReturnType<typeof live.listDeliveriesByDateAndSchema> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listDeliveriesByDateAndSchemaDrizzle(...args)).map(fromDelivery);
  }
  return live.listDeliveriesByDateAndSchema(...args);
}

export async function listDeliveriesByRange(...args: Parameters<typeof live.listDeliveriesByRange>): ReturnType<typeof live.listDeliveriesByRange> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listDeliveriesByRangeDrizzle(...args)).map(fromDelivery);
  }
  return live.listDeliveriesByRange(...args);
}

export async function listDeliveriesByRangeAndSchema(...args: Parameters<typeof live.listDeliveriesByRangeAndSchema>): ReturnType<typeof live.listDeliveriesByRangeAndSchema> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listDeliveriesByRangeAndSchemaDrizzle(...args)).map(fromDelivery);
  }
  return live.listDeliveriesByRangeAndSchema(...args);
}

export async function listDeliveriesByRangeForUsernames(...args: Parameters<typeof live.listDeliveriesByRangeForUsernames>): ReturnType<typeof live.listDeliveriesByRangeForUsernames> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listDeliveriesByRangeForUsernamesDrizzle(...args)).map(fromDelivery);
  }
  return live.listDeliveriesByRangeForUsernames(...args);
}

// Both drivers already return `{ rpcUsername, rpcFullName }`, so no remap.
export async function listDeliveryActorUsernames(...args: Parameters<typeof live.listDeliveryActorUsernames>): ReturnType<typeof live.listDeliveryActorUsernames> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.listDeliveryActorUsernamesDrizzle(...args);
  }
  return live.listDeliveryActorUsernames(...args);
}

export async function listActiveInitiativeSchemas(...args: Parameters<typeof live.listActiveInitiativeSchemas>): ReturnType<typeof live.listActiveInitiativeSchemas> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listActiveInitiativeSchemasDrizzle(...args)).map(fromInitiative);
  }
  return live.listActiveInitiativeSchemas(...args);
}

export async function getInitiative(...args: Parameters<typeof live.getInitiative>): ReturnType<typeof live.getInitiative> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    const row = await mod.getInitiativeDrizzle(...args);
    return row ? fromInitiative(row) : undefined;
  }
  return live.getInitiative(...args);
}

export async function listInitiatives(...args: Parameters<typeof live.listInitiatives>): ReturnType<typeof live.listInitiatives> {
  // Fase 2 CPU Vercel (2026-12): catálogo de iniciativas de solo-lectura,
  // reutilizado con withReadCache (version-keyed: una escritura invalida).
  // OJO: NO aplicar a listDeliveriesByRange (contrato de frescura pinneado).
  return withReadCache("listInitiatives", [...args], async () => {
    if (useSupabase()) {
      const mod = await import("./initiatives-drizzle");
      return (await mod.listInitiativesDrizzle(...args)).map(fromInitiative);
    }
    return live.listInitiatives(...args);
  });
}

export async function deleteInitiative(...args: Parameters<typeof live.deleteInitiative>): ReturnType<typeof live.deleteInitiative> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.deleteInitiativeDrizzle(...args);
  }
  return live.deleteInitiative(...args);
}

export async function listDeliveryDailyForSchema(...args: Parameters<typeof live.listDeliveryDailyForSchema>): ReturnType<typeof live.listDeliveryDailyForSchema> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.listDeliveryDailyForSchemaDrizzle(...args);
  }
  return live.listDeliveryDailyForSchema(...args);
}

export async function listInitiativeDailyGapStats(...args: Parameters<typeof live.listInitiativeDailyGapStats>): ReturnType<typeof live.listInitiativeDailyGapStats> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.listInitiativeDailyGapStatsDrizzle(...args);
  }
  return live.listInitiativeDailyGapStats(...args);
}

export async function listActiveInitiatives(...args: Parameters<typeof live.listActiveInitiatives>): ReturnType<typeof live.listActiveInitiatives> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return (await mod.listActiveInitiativesDrizzle(...args)).map(fromInitiative);
  }
  return live.listActiveInitiatives(...args);
}

export async function getInitiativeToleranceSeconds(...args: Parameters<typeof live.getInitiativeToleranceSeconds>): ReturnType<typeof live.getInitiativeToleranceSeconds> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.getInitiativeToleranceSecondsDrizzle(...args);
  }
  return live.getInitiativeToleranceSeconds(...args);
}

export async function listInitiativeToleranceSeconds(...args: Parameters<typeof live.listInitiativeToleranceSeconds>): ReturnType<typeof live.listInitiativeToleranceSeconds> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.listInitiativeToleranceSecondsDrizzle(...args);
  }
  return live.listInitiativeToleranceSeconds(...args);
}

// The Drizzle read already returns the snake_case aggregate row shape
// (listDeliveryDailyByRangeDrizzle maps back to InitiativeDeliveryDailyRow), so
// no facade-level row mapping is needed here.
export async function listDeliveryDailyByRange(...args: Parameters<typeof live.listDeliveryDailyByRange>): ReturnType<typeof live.listDeliveryDailyByRange> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.listDeliveryDailyByRangeDrizzle(...args);
  }
  return live.listDeliveryDailyByRange(...args);
}

// The Drizzle read already returns the snake_case gap-stats row shape
// (listInitiativeDailyGapStatsByRangeDrizzle maps through toInitiativeGapStats),
// so no facade-level row mapping is needed here.
export async function listInitiativeDailyGapStatsByRange(...args: Parameters<typeof live.listInitiativeDailyGapStatsByRange>): ReturnType<typeof live.listInitiativeDailyGapStatsByRange> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.listInitiativeDailyGapStatsByRangeDrizzle(...args);
  }
  return live.listInitiativeDailyGapStatsByRange(...args);
}

export async function updateInitiativeConfig(...args: Parameters<typeof live.updateInitiativeConfig>): ReturnType<typeof live.updateInitiativeConfig> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    const row = await mod.updateInitiativeConfigDrizzle(...args);
    return row ? fromInitiative(row) : undefined;
  }
  return live.updateInitiativeConfig(...args);
}

// The dirty-partition repair maintenance path (090) is the one of these that
// already has a Postgres implementation. It lives in its own module because it
// shares the projection math with upsertDeliveriesBatchDrizzle.
export async function repairDirtyDeliveryProjection(...args: Parameters<typeof live.repairDirtyDeliveryProjection>): ReturnType<typeof live.repairDirtyDeliveryProjection> {
  if (useSupabase()) {
    const mod = await import("./initiative-delivery-projection-drizzle");
    return mod.repairDirtyDeliveryProjectionDrizzle(...args);
  }
  return live.repairDirtyDeliveryProjection(...args);
}

// Cross-schema recompute of `initiative_daily_gap_stats` for a set of ART days
// (main's supabase-sync calls it on the dates it touched).
export async function recomputeInitiativeGapStatsForDates(...args: Parameters<typeof live.recomputeInitiativeGapStatsForDates>): ReturnType<typeof live.recomputeInitiativeGapStatsForDates> {
  if (useSupabase()) {
    const mod = await import("./initiatives-drizzle");
    return mod.recomputeInitiativeGapStatsForDatesDrizzle(...args);
  }
  return live.recomputeInitiativeGapStatsForDates(...args);
}
