/**
 * Stale wall-vs-net detection — pure predicate (spec baches-partial-justify
 * 2026-09-21).
 *
 * Before partial justification, any `minutes*60 != net` row was stale. Now a
 * stored partial (e.g. 20/50) is legitimate, so the script flags ONLY
 * over-net rows:
 * - `over-net`: this row stores MORE minutes than its window net
 *   (`stored > net`), or
 * - `stack-over-net`: this row is within net, but the per-key SUM of active
 *   rows on the same window exceeds net (stack-cap violation).
 *
 * Legitimate partials (`stored <= net` and key SUM `<= net`) NEVER flag.
 * Pure, no DB — the script feeds it rows, tests feed it fixtures.
 */

import { netMinutesOfWindowHM } from "@/lib/domain/baches"

export type StaleJustificationRow = {
  id: string
  task_id: string
  member_id: string
  person_id: string | null
  gap_date: string
  window_from: string
  window_to: string
  minutes: number
  status: string
}

export type StaleReason = "over-net" | "stack-over-net"

export type StaleFinding = {
  row: StaleJustificationRow
  /** Net minutes of THIS row's window (lunch-aware, no meetings). */
  netMinutes: number
  /** SUM of stored minutes across active rows on the same window key. */
  stackedMinutes: number
  reason: StaleReason
}

/**
 * Stack key: same owner window. Mirrors `gapJustificationKey` anchoring —
 * Supabase rows anchor by `person_id` (empty `member_id`), sheets by
 * `member_id`. Window bounds travel raw ("HH:MM", same as stored).
 */
export function staleStackKeyOf(
  row: Pick<
    StaleJustificationRow,
    "task_id" | "member_id" | "person_id" | "gap_date" | "window_from" | "window_to"
  >,
): string {
  const anchor = row.member_id || row.person_id || ""
  return `${row.task_id}|${anchor}|${row.gap_date}|${row.window_from}|${row.window_to}`
}

/**
 * Flag ONLY over-net rows. Every legitimate partial passes clean — including
 * stacked partials whose SUM stays within net.
 */
export function findStaleJustifications(rows: StaleJustificationRow[]): StaleFinding[] {
  const stacked = new Map<string, number>()
  for (const row of rows) {
    const key = staleStackKeyOf(row)
    stacked.set(key, (stacked.get(key) ?? 0) + Math.max(0, Math.round(Number(row.minutes) || 0)))
  }
  const findings: StaleFinding[] = []
  for (const row of rows) {
    const netMinutes = netMinutesOfWindowHM(row.window_from, row.window_to)
    const stored = Math.max(0, Math.round(Number(row.minutes) || 0))
    const stackedMinutes = stacked.get(staleStackKeyOf(row)) ?? stored
    if (stored > netMinutes) {
      findings.push({ row, netMinutes, stackedMinutes, reason: "over-net" })
    } else if (stackedMinutes > netMinutes) {
      findings.push({ row, netMinutes, stackedMinutes, reason: "stack-over-net" })
    }
  }
  return findings
}
