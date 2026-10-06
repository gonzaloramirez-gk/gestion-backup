/**
 * weekend switched facade — same public API as ./weekend.
 *
 * Delegates to ./weekend-drizzle when DB_DRIVER=supabase, otherwise to
 * ./weekend (libsql, default). Generated at cutover; keep in lockstep with
 * ./weekend.ts (the behavioral source of truth).
 */
import * as live from "./weekend";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  WeekendPoll,
  WeekendPollReaction,
  WeekendAssignment,
  WeekendAssignmentWithName,
  WeekendPollWithReactions,
  WeekendReactionInput,
  WeekendPollChannelCount,
  WeekendDraft,
  WeekendSyncKind,
  WeekendSyncRequest,
  WeekendSyncStatus,
} from "./weekend";

export async function upsertWeekendPoll(...args: Parameters<typeof live.upsertWeekendPoll>): ReturnType<typeof live.upsertWeekendPoll> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.upsertWeekendPollDrizzle(...args);
  }
  return live.upsertWeekendPoll(...args);
}

export async function getWeekendPoll(...args: Parameters<typeof live.getWeekendPoll>): ReturnType<typeof live.getWeekendPoll> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWeekendPollDrizzle(...args);
  }
  return live.getWeekendPoll(...args);
}

export async function listWeekendPolls(...args: Parameters<typeof live.listWeekendPolls>): ReturnType<typeof live.listWeekendPolls> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.listWeekendPollsDrizzle(...args);
  }
  return live.listWeekendPolls(...args);
}

export async function listWeekendPollsWithReactions(...args: Parameters<typeof live.listWeekendPollsWithReactions>): ReturnType<typeof live.listWeekendPollsWithReactions> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.listWeekendPollsWithReactionsDrizzle(...args);
  }
  return live.listWeekendPollsWithReactions(...args);
}

export async function listWeekendPollChannelCounts(...args: Parameters<typeof live.listWeekendPollChannelCounts>): ReturnType<typeof live.listWeekendPollChannelCounts> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.listWeekendPollChannelCountsDrizzle(...args);
  }
  return live.listWeekendPollChannelCounts(...args);
}

export async function deleteWeekendPollsExcept(...args: Parameters<typeof live.deleteWeekendPollsExcept>): ReturnType<typeof live.deleteWeekendPollsExcept> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.deleteWeekendPollsExceptDrizzle(...args);
  }
  return live.deleteWeekendPollsExcept(...args);
}

export async function setWeekendPollDates(...args: Parameters<typeof live.setWeekendPollDates>): ReturnType<typeof live.setWeekendPollDates> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.setWeekendPollDatesDrizzle(...args);
  }
  return live.setWeekendPollDates(...args);
}

export async function replaceWeekendPollReactions(...args: Parameters<typeof live.replaceWeekendPollReactions>): ReturnType<typeof live.replaceWeekendPollReactions> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.replaceWeekendPollReactionsDrizzle(...args);
  }
  return live.replaceWeekendPollReactions(...args);
}

export async function backfillWeekendReactionPerson(...args: Parameters<typeof live.backfillWeekendReactionPerson>): ReturnType<typeof live.backfillWeekendReactionPerson> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.backfillWeekendReactionPersonDrizzle(...args);
  }
  return live.backfillWeekendReactionPerson(...args);
}

export async function clearWeekendReactionPerson(...args: Parameters<typeof live.clearWeekendReactionPerson>): ReturnType<typeof live.clearWeekendReactionPerson> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.clearWeekendReactionPersonDrizzle(...args);
  }
  return live.clearWeekendReactionPerson(...args);
}

export async function hasWeekendScanSince(...args: Parameters<typeof live.hasWeekendScanSince>): ReturnType<typeof live.hasWeekendScanSince> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.hasWeekendScanSinceDrizzle(...args);
  }
  return live.hasWeekendScanSince(...args);
}

export async function upsertWeekendAssignment(...args: Parameters<typeof live.upsertWeekendAssignment>): ReturnType<typeof live.upsertWeekendAssignment> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.upsertWeekendAssignmentDrizzle(...args);
  }
  return live.upsertWeekendAssignment(...args);
}

export async function setWeekendOnDuty(...args: Parameters<typeof live.setWeekendOnDuty>): ReturnType<typeof live.setWeekendOnDuty> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.setWeekendOnDutyDrizzle(...args);
  }
  return live.setWeekendOnDuty(...args);
}

export async function deleteWeekendAssignment(...args: Parameters<typeof live.deleteWeekendAssignment>): ReturnType<typeof live.deleteWeekendAssignment> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.deleteWeekendAssignmentDrizzle(...args);
  }
  return live.deleteWeekendAssignment(...args);
}

export async function deleteWeekendAssignmentsForDate(...args: Parameters<typeof live.deleteWeekendAssignmentsForDate>): ReturnType<typeof live.deleteWeekendAssignmentsForDate> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.deleteWeekendAssignmentsForDateDrizzle(...args);
  }
  return live.deleteWeekendAssignmentsForDate(...args);
}

export async function getWeekendAssignmentsInRange(...args: Parameters<typeof live.getWeekendAssignmentsInRange>): ReturnType<typeof live.getWeekendAssignmentsInRange> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWeekendAssignmentsInRangeDrizzle(...args);
  }
  return live.getWeekendAssignmentsInRange(...args);
}

export async function getWeekendAssignmentsWithNamesInRange(...args: Parameters<typeof live.getWeekendAssignmentsWithNamesInRange>): ReturnType<typeof live.getWeekendAssignmentsWithNamesInRange> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWeekendAssignmentsWithNamesInRangeDrizzle(...args);
  }
  return live.getWeekendAssignmentsWithNamesInRange(...args);
}

export async function getWorkedLastWeekendByDay(...args: Parameters<typeof live.getWorkedLastWeekendByDay>): ReturnType<typeof live.getWorkedLastWeekendByDay> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWorkedLastWeekendByDayDrizzle(...args);
  }
  return live.getWorkedLastWeekendByDay(...args);
}

export async function getWorkedLastWeekend(...args: Parameters<typeof live.getWorkedLastWeekend>): ReturnType<typeof live.getWorkedLastWeekend> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWorkedLastWeekendDrizzle(...args);
  }
  return live.getWorkedLastWeekend(...args);
}

export async function getGuardHistory(...args: Parameters<typeof live.getGuardHistory>): ReturnType<typeof live.getGuardHistory> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getGuardHistoryDrizzle(...args);
  }
  return live.getGuardHistory(...args);
}

export async function upsertWeekendQuota(...args: Parameters<typeof live.upsertWeekendQuota>): ReturnType<typeof live.upsertWeekendQuota> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.upsertWeekendQuotaDrizzle(...args);
  }
  return live.upsertWeekendQuota(...args);
}

export async function getWeekendQuota(...args: Parameters<typeof live.getWeekendQuota>): ReturnType<typeof live.getWeekendQuota> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWeekendQuotaDrizzle(...args);
  }
  return live.getWeekendQuota(...args);
}

export async function deleteWeekendQuota(...args: Parameters<typeof live.deleteWeekendQuota>): ReturnType<typeof live.deleteWeekendQuota> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.deleteWeekendQuotaDrizzle(...args);
  }
  return live.deleteWeekendQuota(...args);
}

export async function addManualCandidate(...args: Parameters<typeof live.addManualCandidate>): ReturnType<typeof live.addManualCandidate> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.addManualCandidateDrizzle(...args);
  }
  return live.addManualCandidate(...args);
}

export async function deleteManualCandidate(...args: Parameters<typeof live.deleteManualCandidate>): ReturnType<typeof live.deleteManualCandidate> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.deleteManualCandidateDrizzle(...args);
  }
  return live.deleteManualCandidate(...args);
}

export async function deleteAllManualCandidates(...args: Parameters<typeof live.deleteAllManualCandidates>): ReturnType<typeof live.deleteAllManualCandidates> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.deleteAllManualCandidatesDrizzle(...args);
  }
  return live.deleteAllManualCandidates(...args);
}

export async function listManualCandidates(...args: Parameters<typeof live.listManualCandidates>): ReturnType<typeof live.listManualCandidates> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.listManualCandidatesDrizzle(...args);
  }
  return live.listManualCandidates(...args);
}

export async function getWeekendDraft(...args: Parameters<typeof live.getWeekendDraft>): ReturnType<typeof live.getWeekendDraft> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWeekendDraftDrizzle(...args);
  }
  return live.getWeekendDraft(...args);
}

export async function upsertWeekendDraft(...args: Parameters<typeof live.upsertWeekendDraft>): ReturnType<typeof live.upsertWeekendDraft> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.upsertWeekendDraftDrizzle(...args);
  }
  return live.upsertWeekendDraft(...args);
}

export async function clearWeekendDraft(...args: Parameters<typeof live.clearWeekendDraft>): ReturnType<typeof live.clearWeekendDraft> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.clearWeekendDraftDrizzle(...args);
  }
  return live.clearWeekendDraft(...args);
}

export async function listAllWeekendCelulas(...args: Parameters<typeof live.listAllWeekendCelulas>): ReturnType<typeof live.listAllWeekendCelulas> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.listAllWeekendCelulasDrizzle(...args);
  }
  return live.listAllWeekendCelulas(...args);
}

export async function getLastWeekendScanAt(...args: Parameters<typeof live.getLastWeekendScanAt>): ReturnType<typeof live.getLastWeekendScanAt> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getLastWeekendScanAtDrizzle(...args);
  }
  return live.getLastWeekendScanAt(...args);
}

export async function getWeekendSyncStatus(...args: Parameters<typeof live.getWeekendSyncStatus>): ReturnType<typeof live.getWeekendSyncStatus> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.getWeekendSyncStatusDrizzle(...args);
  }
  return live.getWeekendSyncStatus(...args);
}

export async function requestWeekendScan(...args: Parameters<typeof live.requestWeekendScan>): ReturnType<typeof live.requestWeekendScan> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.requestWeekendScanDrizzle(...args);
  }
  return live.requestWeekendScan(...args);
}

export async function requestWeekendPost(...args: Parameters<typeof live.requestWeekendPost>): ReturnType<typeof live.requestWeekendPost> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.requestWeekendPostDrizzle(...args);
  }
  return live.requestWeekendPost(...args);
}

export async function claimNextWeekendSyncRequest(...args: Parameters<typeof live.claimNextWeekendSyncRequest>): ReturnType<typeof live.claimNextWeekendSyncRequest> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.claimNextWeekendSyncRequestDrizzle(...args);
  }
  return live.claimNextWeekendSyncRequest(...args);
}

export async function completeWeekendSyncRequest(...args: Parameters<typeof live.completeWeekendSyncRequest>): ReturnType<typeof live.completeWeekendSyncRequest> {
  if (useSupabase()) {
    const mod = await import("./weekend-drizzle");
    return mod.completeWeekendSyncRequestDrizzle(...args);
  }
  return live.completeWeekendSyncRequest(...args);
}
