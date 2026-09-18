/**
 * Weekend roster service — single-day read of the guardias roster
 * (`weekend_assignments`, the ONLY source of truth) for the in-modal group
 * sync in `TaskGroupDialog`.
 *
 * Rules:
 * - Day = exact `date` equality on the assignment rows (same pattern as
 *   /guardias). The on-duty flag is IGNORED: every assigned person is
 *   included, matching the RRHH list.
 * - Identity needs no mapping: both sides are `people.id`. Roster ids are
 *   re-validated with `getPersonById` (same rule as manual group editing);
 *   ids with no people row land in `unrecognized` instead of failing — the
 *   modal lists them for manual matching, nothing is dropped silently.
 * - No name inference, no group creation: the caller only ever updates the
 *   group the user already has open. Every roster id lands in exactly one of
 *   the two lists.
 */

import { getPersonById } from "@/lib/db/repos/people-switch"
import { getWeekendAssignmentsInRange } from "@/lib/db/repos/weekend-switch"
import { isISODate } from "@/lib/domain/date"

export type WeekendRoster = {
  /** Roster ids revalidated against people — safe to mirror into a group. */
  matched: string[]
  /** Roster ids with no people row — surfaced for manual matching, never fatal. */
  unrecognized: string[]
}

/**
 * Roster of ONE exact date split into matched vs unrecognized ids. Throws on
 * invalid input only; an empty day resolves to two empty lists.
 */
export async function getWeekendRosterForDate(date: string): Promise<WeekendRoster> {
  if (!isISODate(date)) {
    throw new Error("La fecha no es válida.")
  }
  const assignments = await getWeekendAssignmentsInRange(date, date)
  const rosterIds = [...new Set(assignments.map((row) => row.personId).filter(Boolean))]
  const matched: string[] = []
  const unrecognized: string[] = []
  for (const personId of rosterIds) {
    if (await getPersonById(personId)) matched.push(personId)
    else unrecognized.push(personId)
  }
  return { matched, unrecognized }
}
