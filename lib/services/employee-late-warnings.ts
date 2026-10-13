import { arrivalPolicy, EMPLOYEE_WARNING_START } from "@/lib/domain/employee-late-warning"
import { getEmployeeArrival, finalizeEmployeeArrival, claimEmployeeWarning, finishEmployeeWarning, employeeWarningDays, blockEmployeeWarning } from "@/lib/db/repos/employee-late-warnings-switch"
import { query } from "@/lib/db/query-switch"
import { getHolidaysByRange, listHolidayRemovals } from "@/lib/db/repos/holidays-switch"
import { getPeopleForceMeta, listOfficialOnDate } from "@/lib/db/repos/peopleforce-switch"
import { todayISO } from "@/lib/domain/date"
import { ensureHolidaysCached } from "./holidays"
import { ensurePeopleForceCached, refreshPeopleForceIfStale, PF_CELL_SUPERVISOR_IDS } from "./peopleforce"
import { sendEmployeeWarningDm } from "./slack-notifications"

export async function employeeArrivalExclusion(personId: string, date: string): Promise<string | null> {
  await Promise.all([ensureHolidaysCached(), ensurePeopleForceCached()])
  // PF refresh is fail-open elsewhere. A stale mirror must NOT accuse an employee.
  if (await getPeopleForceMeta("last_sync") !== todayISO()) throw new Error("PeopleForce license cache unavailable or stale")
  const identities = await query<{ celula: string | null }>(
    "SELECT u.celula FROM members m JOIN users u ON u.id=m.user_id WHERE m.person_id=? AND m.status='active'", [personId],
  )
  if (!identities.length || identities.some(row => !row.celula || !PF_CELL_SUPERVISOR_IDS[row.celula]) || new Set(identities.map(row => row.celula)).size !== 1)
    throw new Error("PeopleForce identity scope unavailable or ambiguous")
  // Conservatively block if an overlapping approved request cannot be assigned.
  // Without reliable identity we cannot prove it is unrelated to this employee.
  const unmatched = await query<{ id: string }>(
    "SELECT id FROM peopleforce_unmatched WHERE starts_on<=? AND ends_on>=? LIMIT 1", [date, date],
  )
  if (unmatched.length) throw new Error("PeopleForce overlapping unmatched identity requires review")
  const [holidays, removals, leaves] = await Promise.all([getHolidaysByRange(date, date), listHolidayRemovals(), listOfficialOnDate([personId], date)])
  if (!removals.includes(date) && holidays.length) return "holiday"
  if (leaves.length) return "peopleforce-license"
  return null
}

export async function evaluateEmployeeArrival(logId: string, deps: { exclusion?: typeof employeeArrivalExclusion } = {}): Promise<string | null> {
  const day = await getEmployeeArrival(logId)
  if (!day || day.state !== "pending") return null
  const policy = arrivalPolicy(day.first_at)
  if (!policy.workday || !policy.inWindow) return finalizeEmployeeArrival(logId, !policy.workday ? "weekend" : "outside-window")
  let exclusion: string | null
  try {
    exclusion = await (deps.exclusion ?? employeeArrivalExclusion)(day.person_id, day.local_date)
  } catch (error) {
    console.error("[employee-warning] Exclusion evaluation failed:", error)
    return finalizeEmployeeArrival(logId, "exclusion-unavailable", true)
  }
  return finalizeEmployeeArrival(logId, exclusion)
}

let snapshotInFlight: Promise<boolean> | undefined
/** Concurrent threshold checks share one forced, validated request, not a daily stale snapshot. */
async function freshWarningSnapshot(): Promise<boolean> {
  if (!snapshotInFlight) {
    snapshotInFlight = refreshPeopleForceIfStale({}, true)
      .then(result => result.fetched && result.unmatched === 0)
      .finally(() => { snapshotInFlight = undefined })
  }
  return snapshotInFlight
}

export async function deliverEmployeeWarning(
  id: string,
  send = sendEmployeeWarningDm,
  deps: { refresh?: () => Promise<boolean>; exclusion?: typeof employeeArrivalExclusion } = {},
): Promise<void> {
  const days = await employeeWarningDays(id)
  if (days.length !== 3 || days.some(day => day.first_at < EMPLOYEE_WARNING_START)) return
  try {
    if (!await (deps.refresh ?? freshWarningSnapshot)()) throw new Error("Fresh complete PeopleForce snapshot unavailable")
    for (const day of days) {
      const policy = arrivalPolicy(day.first_at)
      if (!policy.workday || !policy.inWindow || await (deps.exclusion ?? employeeArrivalExclusion)(day.person_id, day.local_date))
        throw new Error("Warning eligibility changed; no message sent")
    }
  } catch (error) {
    await blockEmployeeWarning(id, `eligibility-unavailable: ${error instanceof Error ? error.message : String(error)}`)
    return
  }
  const warning = await claimEmployeeWarning(id)
  if (!warning) return
  try {
    await finishEmployeeWarning(id, await send(warning.email, warning.message))
  } catch (error) {
    // Once claimed, any unknown outcome must remain uncertain, never retried.
    await finishEmployeeWarning(id, { status: "uncertain", error: error instanceof Error ? error.message : "Unknown delivery error" })
  }
}

export async function processEmployeeLogin(logId: string): Promise<void> {
  try {
    const warningId = await evaluateEmployeeArrival(logId)
    if (warningId) await deliverEmployeeWarning(warningId)
  } catch (error) {
    console.error("[employee-warning] Login side effect failed:", error)
  }
}
