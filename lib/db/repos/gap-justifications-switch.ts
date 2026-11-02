/**
 * gap-justifications switched facade — same public API as ./gap-justifications.
 *
 * Delegates to ./gap-justifications-drizzle when DB_DRIVER=supabase, otherwise to
 * ./gap-justifications (libsql, default). Generated at cutover; keep in lockstep with
 * ./gap-justifications.ts (the behavioral source of truth).
 */
import * as live from "./gap-justifications";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  GapJustification,
  CreateJustificationInput,
  JustificationHistoryEntry,
  JustificationUserGroup,
  JustificationSupervisorGroup,
} from "./gap-justifications";

export {
  isSupabaseTaskId,
  gapJustificationKey,
  gapJustificationKeyOf,
  gapExcessJustificationKey,
  buildActiveJustificationIndex,
} from "./gap-justifications";

export async function createJustification(...args: Parameters<typeof live.createJustification>): ReturnType<typeof live.createJustification> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.createJustificationDrizzle(...args);
  }
  return live.createJustification(...args);
}

export async function voidJustificationById(...args: Parameters<typeof live.voidJustificationById>): ReturnType<typeof live.voidJustificationById> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.voidJustificationByIdDrizzle(...args);
  }
  return live.voidJustificationById(...args);
}

export async function getJustificationById(...args: Parameters<typeof live.getJustificationById>): ReturnType<typeof live.getJustificationById> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.getJustificationByIdDrizzle(...args);
  }
  return live.getJustificationById(...args);
}

export async function getActiveForRange(...args: Parameters<typeof live.getActiveForRange>): ReturnType<typeof live.getActiveForRange> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.getActiveForRangeDrizzle(...args);
  }
  return live.getActiveForRange(...args);
}

export async function listActiveForTaskMember(...args: Parameters<typeof live.listActiveForTaskMember>): ReturnType<typeof live.listActiveForTaskMember> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listActiveForTaskMemberDrizzle(...args);
  }
  return live.listActiveForTaskMember(...args);
}

export async function listActiveForTaskPerson(...args: Parameters<typeof live.listActiveForTaskPerson>): ReturnType<typeof live.listActiveForTaskPerson> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listActiveForTaskPersonDrizzle(...args);
  }
  return live.listActiveForTaskPerson(...args);
}

export async function listActiveForSupabaseTask(...args: Parameters<typeof live.listActiveForSupabaseTask>): ReturnType<typeof live.listActiveForSupabaseTask> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listActiveForSupabaseTaskDrizzle(...args);
  }
  return live.listActiveForSupabaseTask(...args);
}

export async function listVoidedForTaskMember(...args: Parameters<typeof live.listVoidedForTaskMember>): ReturnType<typeof live.listVoidedForTaskMember> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listVoidedForTaskMemberDrizzle(...args);
  }
  return live.listVoidedForTaskMember(...args);
}

export async function listVoidedForTaskPerson(...args: Parameters<typeof live.listVoidedForTaskPerson>): ReturnType<typeof live.listVoidedForTaskPerson> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listVoidedForTaskPersonDrizzle(...args);
  }
  return live.listVoidedForTaskPerson(...args);
}

export async function listHistoryGrouped(...args: Parameters<typeof live.listHistoryGrouped>): ReturnType<typeof live.listHistoryGrouped> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listHistoryGroupedDrizzle(...args);
  }
  return live.listHistoryGrouped(...args);
}

export async function getActiveExcessForRange(...args: Parameters<typeof live.getActiveExcessForRange>): ReturnType<typeof live.getActiveExcessForRange> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.getActiveExcessForRangeDrizzle(...args);
  }
  return live.getActiveExcessForRange(...args);
}

export async function listActiveExcessForTaskMember(...args: Parameters<typeof live.listActiveExcessForTaskMember>): ReturnType<typeof live.listActiveExcessForTaskMember> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listActiveExcessForTaskMemberDrizzle(...args);
  }
  return live.listActiveExcessForTaskMember(...args);
}

export async function listActiveExcessForTaskPerson(...args: Parameters<typeof live.listActiveExcessForTaskPerson>): ReturnType<typeof live.listActiveExcessForTaskPerson> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.listActiveExcessForTaskPersonDrizzle(...args);
  }
  return live.listActiveExcessForTaskPerson(...args);
}

export async function sumActiveJustificationMinutes(...args: Parameters<typeof live.sumActiveJustificationMinutes>): ReturnType<typeof live.sumActiveJustificationMinutes> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.sumActiveJustificationMinutesDrizzle(...args);
  }
  return live.sumActiveJustificationMinutes(...args);
}

export async function sumActiveJustificationMinutesByAnchor(...args: Parameters<typeof live.sumActiveJustificationMinutesByAnchor>): ReturnType<typeof live.sumActiveJustificationMinutesByAnchor> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.sumActiveJustificationMinutesByAnchorDrizzle(...args);
  }
  return live.sumActiveJustificationMinutesByAnchor(...args);
}

export async function sumActiveJustificationMinutesInRange(...args: Parameters<typeof live.sumActiveJustificationMinutesInRange>): ReturnType<typeof live.sumActiveJustificationMinutesInRange> {
  if (useSupabase()) {
    const mod = await import("./gap-justifications-drizzle");
    return mod.sumActiveJustificationMinutesInRangeDrizzle(...args);
  }
  return live.sumActiveJustificationMinutesInRange(...args);
}
