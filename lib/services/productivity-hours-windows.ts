/**
 * Shared loader for declared productivity windows (S3/S5).
 *
 * ONE place converts the interval rows into the ms windows the gap engines
 * consume, keyed `personId|date`. Every surface that must behave "like a
 * Calendar meeting" (overview, daily report, PM dashboard, timeline) calls this
 * instead of re-deriving the rule: a second conversion is how two engines start
 * disagreeing.
 *
 * An open interval counts up to `now`, clamped to 23:59:59 ART of its own day:
 * the live views reflect the mode the moment it is switched on, and the day
 * boundary is never crossed.
 */
import type { MeetingWindowMs } from "@/lib/domain/baches"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import { listProductivityIntervalsByDateRange } from "@/lib/db/repos/productivity-hours-switch"

export type ProductivityWindowsByPersonDay = Map<string, MeetingWindowMs[]>

export function productivityDayKey(personId: string, date: string): string {
  return `${personId}|${date}`
}

export async function loadProductivityWindowsByPersonDay(
  personIds: readonly string[],
  desde: string,
  hasta: string,
  now: Date = new Date(),
): Promise<ProductivityWindowsByPersonDay> {
  const out: ProductivityWindowsByPersonDay = new Map()
  const ids = [...new Set(personIds.filter((id) => id.trim().length > 0))]
  if (ids.length === 0) return out
  const nowMs = now.getTime()
  const intervals = await listProductivityIntervalsByDateRange(desde, hasta, ids)
  for (const interval of intervals) {
    const fromMs = Date.parse(interval.startedAt)
    if (!Number.isFinite(fromMs)) continue
    const cutoffMs = Date.parse(endOfProductivityDayIso(interval.startedDate))
    const endMs = Number.isFinite(cutoffMs) ? cutoffMs : nowMs
    // A closed interval is ALSO clamped to the cutoff: legacy rows closed after
    // 18:00 must not count invented evening minutes.
    const toMs = interval.endedAt
      ? Math.min(Date.parse(interval.endedAt), endMs)
      : Math.min(nowMs, endMs)
    if (!Number.isFinite(toMs) || toMs <= fromMs) continue
    const key = productivityDayKey(interval.personId, interval.startedDate)
    const list = out.get(key)
    if (list) list.push({ fromMs, toMs })
    else out.set(key, [{ fromMs, toMs }])
  }
  return out
}

/** Merge meeting windows with declared productivity windows (same exclusion). */
export function mergeBusyWindows(
  busy: readonly MeetingWindowMs[] | undefined,
  productivity: readonly MeetingWindowMs[] | undefined,
): MeetingWindowMs[] {
  const merged = [...(busy ?? []), ...(productivity ?? [])]
  return merged
}

