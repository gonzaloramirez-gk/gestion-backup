/**
 * peopleforce switched facade — same public API as ./peopleforce.
 *
 * Delegates to ./peopleforce-drizzle when DB_DRIVER=supabase, otherwise to
 * ./peopleforce (libsql, default). Generated at cutover; keep in lockstep with
 * ./peopleforce.ts (the behavioral source of truth).
 */
import * as live from "./peopleforce";
import { getDbDriver } from "../driver";
import { normalizeRowTimestamps } from "./normalize-row";

function useSupabase(): boolean {
  return getDbDriver() === "supabase";
}

export type {
  PeopleForceLeaveInput,
  OfficialOnDateRow,
} from "./peopleforce";

// The Drizzle module returns camelCase rows; the libsql repo (and every
// caller) expects the snake_case domain shape, so map at the facade boundary.
type DrizzleLeave = Awaited<ReturnType<typeof import("./peopleforce-drizzle").getPeopleForceLeavesByRangeDrizzle>>[number];
type DrizzleUnmatched = Awaited<ReturnType<typeof import("./peopleforce-drizzle").listPeopleForceUnmatchedDrizzle>>[number];

function fromLeave(r: DrizzleLeave) {
  return normalizeRowTimestamps({
    id: r.id,
    person_id: r.personId,
    member_id: r.memberId,
    leave_type: r.leaveType,
    starts_on: r.startsOn,
    ends_on: r.endsOn,
    half_day: r.halfDay as "morning" | "afternoon" | null,
    official: r.official,
    employee_email: r.employeeEmail,
    employee_name: r.employeeName,
    comment: r.comment,
    approvals_json: r.approvalsJson,
    attachments_json: r.attachmentsJson,
    created_at: r.createdAt,
    updated_at: r.updatedAt,
  });
}

function fromUnmatched(r: DrizzleUnmatched) {
  return normalizeRowTimestamps({
    id: r.id,
    employee_name: r.employeeName,
    email: r.email,
    leave_type: r.leaveType,
    starts_on: r.startsOn,
    ends_on: r.endsOn,
    created_at: r.createdAt,
  });
}

export async function upsertPeopleForceLeaves(...args: Parameters<typeof live.upsertPeopleForceLeaves>): ReturnType<typeof live.upsertPeopleForceLeaves> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.upsertPeopleForceLeavesDrizzle(...args);
  }
  return live.upsertPeopleForceLeaves(...args);
}

export async function getPeopleForceLeavesByRange(...args: Parameters<typeof live.getPeopleForceLeavesByRange>): ReturnType<typeof live.getPeopleForceLeavesByRange> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return (await mod.getPeopleForceLeavesByRangeDrizzle(...args)).map(fromLeave);
  }
  return live.getPeopleForceLeavesByRange(...args);
}

export async function getPeopleForceMeta(...args: Parameters<typeof live.getPeopleForceMeta>): ReturnType<typeof live.getPeopleForceMeta> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.getPeopleForceMetaDrizzle(...args);
  }
  return live.getPeopleForceMeta(...args);
}

export async function setPeopleForceMeta(...args: Parameters<typeof live.setPeopleForceMeta>): ReturnType<typeof live.setPeopleForceMeta> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.setPeopleForceMetaDrizzle(...args);
  }
  return live.setPeopleForceMeta(...args);
}

export async function listPeopleForceUnmatched(...args: Parameters<typeof live.listPeopleForceUnmatched>): ReturnType<typeof live.listPeopleForceUnmatched> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return (await mod.listPeopleForceUnmatchedDrizzle(...args)).map(fromUnmatched);
  }
  return live.listPeopleForceUnmatched(...args);
}

export async function upsertPeopleForceUnmatched(...args: Parameters<typeof live.upsertPeopleForceUnmatched>): ReturnType<typeof live.upsertPeopleForceUnmatched> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.upsertPeopleForceUnmatchedDrizzle(...args);
  }
  return live.upsertPeopleForceUnmatched(...args);
}

export async function deletePeopleForceLeavesOutsideWindow(...args: Parameters<typeof live.deletePeopleForceLeavesOutsideWindow>): ReturnType<typeof live.deletePeopleForceLeavesOutsideWindow> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.deletePeopleForceLeavesOutsideWindowDrizzle(...args);
  }
  return live.deletePeopleForceLeavesOutsideWindow(...args);
}

export async function deletePeopleForceLeavesExceptNotIn(...args: Parameters<typeof live.deletePeopleForceLeavesExceptNotIn>): ReturnType<typeof live.deletePeopleForceLeavesExceptNotIn> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.deletePeopleForceLeavesExceptNotInDrizzle(...args);
  }
  return live.deletePeopleForceLeavesExceptNotIn(...args);
}

export async function deletePeopleForceUnmatched(...args: Parameters<typeof live.deletePeopleForceUnmatched>): ReturnType<typeof live.deletePeopleForceUnmatched> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.deletePeopleForceUnmatchedDrizzle(...args);
  }
  return live.deletePeopleForceUnmatched(...args);
}

export async function listOfficialOnDate(...args: Parameters<typeof live.listOfficialOnDate>): ReturnType<typeof live.listOfficialOnDate> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.listOfficialOnDateDrizzle(...args);
  }
  return live.listOfficialOnDate(...args);
}

export async function getPeopleForceLeaveById(...args: Parameters<typeof live.getPeopleForceLeaveById>): ReturnType<typeof live.getPeopleForceLeaveById> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.getPeopleForceLeaveByIdDrizzle(...args);
  }
  return live.getPeopleForceLeaveById(...args);
}

export async function listCancelledPfLeaveIds(...args: Parameters<typeof live.listCancelledPfLeaveIds>): ReturnType<typeof live.listCancelledPfLeaveIds> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.listCancelledPfLeaveIdsDrizzle(...args);
  }
  return live.listCancelledPfLeaveIds(...args);
}

export async function cancelPeopleForceLeave(...args: Parameters<typeof live.cancelPeopleForceLeave>): ReturnType<typeof live.cancelPeopleForceLeave> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.cancelPeopleForceLeaveDrizzle(...args);
  }
  return live.cancelPeopleForceLeave(...args);
}

export async function reactivatePeopleForceLeave(...args: Parameters<typeof live.reactivatePeopleForceLeave>): ReturnType<typeof live.reactivatePeopleForceLeave> {
  if (useSupabase()) {
    const mod = await import("./peopleforce-drizzle");
    return mod.reactivatePeopleForceLeaveDrizzle(...args);
  }
  return live.reactivatePeopleForceLeave(...args);
}
