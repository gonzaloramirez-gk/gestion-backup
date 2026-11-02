/**
 * task-sheets switched facade — same public API as ./task-sheets.
 *
 * Delegates to ./task-sheets-drizzle when DB_DRIVER=supabase, otherwise to
 * ./task-sheets (libsql, default). Generated at cutover; keep in lockstep with
 * ./task-sheets.ts (the behavioral source of truth).
 */
import * as live from "./task-sheets";
import { getDbDriver } from "../driver";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

// task_sheet_derived: the Drizzle row is camelCase, the domain shape is
// snake_case — normalize at the facade boundary.
type DrizzleDerived = Awaited<ReturnType<typeof import("./task-sheets-drizzle").getTaskSheetDerivedDrizzle>>;

function fromDerived(r: NonNullable<DrizzleDerived>) {
  return {
    task_id: r.taskId,
    payload: r.payload,
    gap_threshold_seconds: r.gapThresholdSeconds,
    computed_at: r.computedAt,
  };
}

export type {
  DayStatTimeStats,
  DayStatGapStats,
  DayStatInput,
  TaskSheetDerivedRow,
  TaskDayFirstRow,
  TaskDoneStatRow,
} from "./task-sheets";

export async function listTaskSheetMembers(...args: Parameters<typeof live.listTaskSheetMembers>): ReturnType<typeof live.listTaskSheetMembers> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listTaskSheetMembersDrizzle(...args);
  }
  return live.listTaskSheetMembers(...args);
}

export async function replaceTaskSheetMembers(...args: Parameters<typeof live.replaceTaskSheetMembers>): ReturnType<typeof live.replaceTaskSheetMembers> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.replaceTaskSheetMembersDrizzle(...args);
  }
  return live.replaceTaskSheetMembers(...args);
}

export async function upsertTaskSheetMember(...args: Parameters<typeof live.upsertTaskSheetMember>): ReturnType<typeof live.upsertTaskSheetMember> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.upsertTaskSheetMemberDrizzle(...args);
  }
  return live.upsertTaskSheetMember(...args);
}

export async function insertSheetRows(...args: Parameters<typeof live.insertSheetRows>): ReturnType<typeof live.insertSheetRows> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.insertSheetRowsDrizzle(...args);
  }
  return live.insertSheetRows(...args);
}

export async function listSheetRows(...args: Parameters<typeof live.listSheetRows>): ReturnType<typeof live.listSheetRows> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsDrizzle(...args);
  }
  return live.listSheetRows(...args);
}

export async function listAllSheetRows(...args: Parameters<typeof live.listAllSheetRows>): ReturnType<typeof live.listAllSheetRows> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listAllSheetRowsDrizzle(...args);
  }
  return live.listAllSheetRows(...args);
}

export async function listSheetRowsFromDate(...args: Parameters<typeof live.listSheetRowsFromDate>): ReturnType<typeof live.listSheetRowsFromDate> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsFromDateDrizzle(...args);
  }
  return live.listSheetRowsFromDate(...args);
}

export async function listSheetLastEndByTask(...args: Parameters<typeof live.listSheetLastEndByTask>): ReturnType<typeof live.listSheetLastEndByTask> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetLastEndByTaskDrizzle(...args);
  }
  return live.listSheetLastEndByTask(...args);
}

export async function listSheetRowsByDates(...args: Parameters<typeof live.listSheetRowsByDates>): ReturnType<typeof live.listSheetRowsByDates> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsByDatesDrizzle(...args);
  }
  return live.listSheetRowsByDates(...args);
}

export async function listSheetRowsByMemberAndDates(...args: Parameters<typeof live.listSheetRowsByMemberAndDates>): ReturnType<typeof live.listSheetRowsByMemberAndDates> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsByMemberAndDatesDrizzle(...args);
  }
  return live.listSheetRowsByMemberAndDates(...args);
}

export async function listSheetRowsByMembers(...args: Parameters<typeof live.listSheetRowsByMembers>): ReturnType<typeof live.listSheetRowsByMembers> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsByMembersDrizzle(...args);
  }
  return live.listSheetRowsByMembers(...args);
}

export async function listSheetRowsByMembersAndDate(...args: Parameters<typeof live.listSheetRowsByMembersAndDate>): ReturnType<typeof live.listSheetRowsByMembersAndDate> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsByMembersAndDateDrizzle(...args);
  }
  return live.listSheetRowsByMembersAndDate(...args);
}

export async function listSheetRowsByMembersAndDates(...args: Parameters<typeof live.listSheetRowsByMembersAndDates>): ReturnType<typeof live.listSheetRowsByMembersAndDates> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowsByMembersAndDatesDrizzle(...args);
  }
  return live.listSheetRowsByMembersAndDates(...args);
}

export async function upsertDayStat(...args: Parameters<typeof live.upsertDayStat>): ReturnType<typeof live.upsertDayStat> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.upsertDayStatDrizzle(...args);
  }
  return live.upsertDayStat(...args);
}

export async function upsertDayStatsBatch(...args: Parameters<typeof live.upsertDayStatsBatch>): ReturnType<typeof live.upsertDayStatsBatch> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.upsertDayStatsBatchDrizzle(...args);
  }
  return live.upsertDayStatsBatch(...args);
}

export async function listStatsInRange(...args: Parameters<typeof live.listStatsInRange>): ReturnType<typeof live.listStatsInRange> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listStatsInRangeDrizzle(...args);
  }
  return live.listStatsInRange(...args);
}

export async function listStatsAllTime(...args: Parameters<typeof live.listStatsAllTime>): ReturnType<typeof live.listStatsAllTime> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listStatsAllTimeDrizzle(...args);
  }
  return live.listStatsAllTime(...args);
}

export async function listStatsByDates(...args: Parameters<typeof live.listStatsByDates>): ReturnType<typeof live.listStatsByDates> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listStatsByDatesDrizzle(...args);
  }
  return live.listStatsByDates(...args);
}

export async function listDoneStatsByTask(...args: Parameters<typeof live.listDoneStatsByTask>): ReturnType<typeof live.listDoneStatsByTask> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listDoneStatsByTaskDrizzle(...args);
  }
  return live.listDoneStatsByTask(...args);
}

export async function listDoneStatsByMemberRange(...args: Parameters<typeof live.listDoneStatsByMemberRange>): ReturnType<typeof live.listDoneStatsByMemberRange> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listDoneStatsByMemberRangeDrizzle(...args);
  }
  return live.listDoneStatsByMemberRange(...args);
}

export async function listSheetCoverageByTask(...args: Parameters<typeof live.listSheetCoverageByTask>): ReturnType<typeof live.listSheetCoverageByTask> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetCoverageByTaskDrizzle(...args);
  }
  return live.listSheetCoverageByTask(...args);
}

export async function listSheetCoverageByMemberRange(...args: Parameters<typeof live.listSheetCoverageByMemberRange>): ReturnType<typeof live.listSheetCoverageByMemberRange> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetCoverageByMemberRangeDrizzle(...args);
  }
  return live.listSheetCoverageByMemberRange(...args);
}

export async function getTaskSheetDerived(...args: Parameters<typeof live.getTaskSheetDerived>): ReturnType<typeof live.getTaskSheetDerived> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    const row = await mod.getTaskSheetDerivedDrizzle(...args);
    return row ? fromDerived(row) : undefined;
  }
  return live.getTaskSheetDerived(...args);
}

export async function upsertTaskSheetDerived(...args: Parameters<typeof live.upsertTaskSheetDerived>): ReturnType<typeof live.upsertTaskSheetDerived> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.upsertTaskSheetDerivedDrizzle(...args);
  }
  return live.upsertTaskSheetDerived(...args);
}

export async function insertTaskGoal(...args: Parameters<typeof live.insertTaskGoal>): ReturnType<typeof live.insertTaskGoal> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.insertTaskGoalDrizzle(...args);
  }
  return live.insertTaskGoal(...args);
}

export async function listTaskGoals(...args: Parameters<typeof live.listTaskGoals>): ReturnType<typeof live.listTaskGoals> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listTaskGoalsDrizzle(...args);
  }
  return live.listTaskGoals(...args);
}

export async function listAllActiveDailyGoals(...args: Parameters<typeof live.listAllActiveDailyGoals>): ReturnType<typeof live.listAllActiveDailyGoals> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listAllActiveDailyGoalsDrizzle(...args);
  }
  return live.listAllActiveDailyGoals(...args);
}

export async function getTaskGoal(...args: Parameters<typeof live.getTaskGoal>): ReturnType<typeof live.getTaskGoal> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.getTaskGoalDrizzle(...args);
  }
  return live.getTaskGoal(...args);
}

export async function setTaskGoalStatus(...args: Parameters<typeof live.setTaskGoalStatus>): ReturnType<typeof live.setTaskGoalStatus> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.setTaskGoalStatusDrizzle(...args);
  }
  return live.setTaskGoalStatus(...args);
}

export async function archiveTaskGoalWithPeriod(...args: Parameters<typeof live.archiveTaskGoalWithPeriod>): ReturnType<typeof live.archiveTaskGoalWithPeriod> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.archiveTaskGoalWithPeriodDrizzle(...args);
  }
  return live.archiveTaskGoalWithPeriod(...args);
}

export async function updateTaskGoal(...args: Parameters<typeof live.updateTaskGoal>): ReturnType<typeof live.updateTaskGoal> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.updateTaskGoalDrizzle(...args);
  }
  return live.updateTaskGoal(...args);
}

export async function deleteTaskGoal(...args: Parameters<typeof live.deleteTaskGoal>): ReturnType<typeof live.deleteTaskGoal> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.deleteTaskGoalDrizzle(...args);
  }
  return live.deleteTaskGoal(...args);
}

export async function getLatestStatDate(...args: Parameters<typeof live.getLatestStatDate>): ReturnType<typeof live.getLatestStatDate> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.getLatestStatDateDrizzle(...args);
  }
  return live.getLatestStatDate(...args);
}

export async function getTaskElapsedSummary(...args: Parameters<typeof live.getTaskElapsedSummary>): ReturnType<typeof live.getTaskElapsedSummary> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.getTaskElapsedSummaryDrizzle(...args);
  }
  return live.getTaskElapsedSummary(...args);
}

export async function upsertTaskDayFirstRow(...args: Parameters<typeof live.upsertTaskDayFirstRow>): ReturnType<typeof live.upsertTaskDayFirstRow> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.upsertTaskDayFirstRowDrizzle(...args);
  }
  return live.upsertTaskDayFirstRow(...args);
}

export async function listTaskDayFirstRows(...args: Parameters<typeof live.listTaskDayFirstRows>): ReturnType<typeof live.listTaskDayFirstRows> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listTaskDayFirstRowsDrizzle(...args);
  }
  return live.listTaskDayFirstRows(...args);
}

export async function listSheetRowSpansByTaskIds(...args: Parameters<typeof live.listSheetRowSpansByTaskIds>): ReturnType<typeof live.listSheetRowSpansByTaskIds> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listSheetRowSpansByTaskIdsDrizzle(...args);
  }
  return live.listSheetRowSpansByTaskIds(...args);
}

// WRITE: the sheet_content_version CAS. Kept as ONE guarded statement on both
// drivers — see touchTaskSheetDerivedComputedAtDrizzle for why this needs no
// extra arbitration on Postgres.
export async function touchTaskSheetDerivedComputedAt(...args: Parameters<typeof live.touchTaskSheetDerivedComputedAt>): ReturnType<typeof live.touchTaskSheetDerivedComputedAt> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.touchTaskSheetDerivedComputedAtDrizzle(...args);
  }
  return live.touchTaskSheetDerivedComputedAt(...args);
}

export async function listDoneStatsInRange(...args: Parameters<typeof live.listDoneStatsInRange>): ReturnType<typeof live.listDoneStatsInRange> {
  if (useSupabase()) {
    const mod = await import("./task-sheets-drizzle");
    return mod.listDoneStatsInRangeDrizzle(...args);
  }
  return live.listDoneStatsInRange(...args);
}
