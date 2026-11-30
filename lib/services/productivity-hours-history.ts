/**
 * Audit surface for "Horas de productividad" (S6/S7).
 *
 * Two read-only questions, one shared source of truth:
 * - S7: every activation, closure and allowlist change with person, actor,
 *   timestamps, duration and close reason — the evidence a supervisor uses to
 *   accept or reject the use of the mode.
 * - S6: per person/day declared minutes so the baches views can show the mode
 *   without opening the day dialog.
 *
 * Nothing is persisted here: intervals are a handful of rows per day, and the
 * same 17:35 ART clamp the engine uses is applied on read, so the
 * audit can never disagree with the numbers the engine reports.
 */
import { toArgDate, toArgTime } from "@/lib/domain/date"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import {
  intervalInProductivityCell,
  memberInProductivityCell,
  productivityCellScope,
} from "./productivity-hours-scope"
import {
  listProductivityIntervalsByDateRange,
  listProductivityMembers,
} from "@/lib/db/repos/productivity-hours-switch"
import {
  type ProductivityClosedReason,
  type ProductivityInterval,
  type ProductivitySource,
} from "@/lib/db/repos/productivity-hours-switch"
import { getUserById } from "@/lib/db/repos/users-switch"

export type ProductivityHistoryInterval = {
  id: string
  personId: string
  personName: string
  celula: string | null
  /** ART day the interval belongs to (never crosses midnight). */
  date: string
  startedAt: string
  endedAt: string | null
  /**
   * Fin visible para el tramo: el cierre clampeado a 17:35 ART, o el corte
   * cuando quedó abierto y ya venció. null = abierto y todavía en curso.
   */
  effectiveEndedAt: string | null
  seconds: number
  /** Row still open (no `ended_at`). */
  open: boolean
  /** Open but already past the cutoff: expired, just not swept yet. */
  expired: boolean
  closedReason: ProductivityClosedReason | null
  source: ProductivitySource
  /** Who declared the mode (the person themself per S10). */
  actorName: string
}

export type ProductivityHistoryMemberEvent = {
  id: string
  email: string
  personName: string | null
  action: "add" | "revoke"
  at: string
  actorName: string
}

export type PmProductivityHistory = {
  desde: string
  hasta: string
  intervals: ProductivityHistoryInterval[]
  members: ProductivityHistoryMemberEvent[]
  totals: {
    activations: number
    declaredSeconds: number
    autoClosed: number
    revokedClosures: number
  }
}

export type ProductivityDaySummary = {
  date: string
  seconds: number
  /** "18:05–18:42" per declared block, chronological. */
  ranges: string[]
}

export type ProductivityPersonSummary = {
  seconds: number
  activations: number
  days: ProductivityDaySummary[]
}

/** personId → declared time in the range, split by ART day. */
export type ProductivitySummaryByPerson = Record<string, ProductivityPersonSummary>

/** Seconds a row contributes, clamped exactly like the engine does. */
function intervalSeconds(interval: ProductivityInterval, nowMs: number): number {
  const from = Date.parse(interval.startedAt)
  if (!Number.isFinite(from)) return 0
  const cutoff = Date.parse(endOfProductivityDayIso(interval.startedDate))
  const limit = Number.isFinite(cutoff) ? cutoff : nowMs
  const to = interval.endedAt
    ? Math.min(Date.parse(interval.endedAt), limit)
    : Math.min(nowMs, limit)
  if (!Number.isFinite(to) || to <= from) return 0
  return Math.round((to - from) / 1000)
}

function rangeLabel(interval: ProductivityInterval, nowMs: number): string {
  const from = Date.parse(interval.startedAt)
  if (!Number.isFinite(from)) return ""
  const cutoff = Date.parse(endOfProductivityDayIso(interval.startedDate))
  const limit = Number.isFinite(cutoff) ? cutoff : nowMs
  const to = interval.endedAt
    ? Math.min(Date.parse(interval.endedAt), limit)
    : Math.min(nowMs, limit)
  if (!Number.isFinite(to) || to <= from) return ""
  return `${toArgTime(new Date(from))}–${toArgTime(new Date(to))}`
}

/**
 * Resolve actor user ids to usernames once per call. A missing/removed user
 * must never break the audit: it degrades to a stable label. Self-activations
 * are stored as `person:<id>` (no `users.id`), so those resolve to the person.
 */
async function resolveActorNames(
  userIds: readonly string[],
  personNames: ReadonlyMap<string, string>,
): Promise<Map<string, string>> {
  const unique = [...new Set(userIds.filter((id) => id && id.trim().length > 0))]
  const names = new Map<string, string>()
  await Promise.all(
    unique.map(async (id) => {
      if (id.startsWith("person:")) {
        const personId = id.slice("person:".length)
        names.set(id, personNames.get(personId) ?? id)
        return
      }
      try {
        const user = await getUserById(id)
        names.set(id, user?.username?.trim() || id)
      } catch {
        names.set(id, id)
      }
    }),
  )
  return names
}

/**
 * S7: auditable history of activations, closures and allowlist changes inside
 * the ART range, newest first.
 */
export async function getPmProductivityHistory(
  desde: string,
  hasta: string,
  now: Date = new Date(),
  celula?: string | null,
): Promise<PmProductivityHistory> {
  const nowMs = now.getTime()
  const [intervals, members, roster] = await Promise.all([
    listProductivityIntervalsByDateRange(desde, hasta),
    listProductivityMembers(true),
    listMembersGlobalWithPerson(),
  ])
  const scope = productivityCellScope(roster, celula)
  const scopedRoster = scope?.roster ?? roster
  const scopedMembers = members.filter((member) => memberInProductivityCell(member, scope))
  const scopedIntervals = intervals.filter((interval) => intervalInProductivityCell(interval, scope))
  const rosterByPerson = new Map(
    scopedRoster
      .filter((member) => member.personId)
      .map((member) => [member.personId as string, member]),
  )

  const actorIds = [
    ...scopedIntervals.map((interval) => interval.createdByUserId),
    ...scopedMembers.map((member) => member.addedByUserId),
    ...scopedMembers.map((member) => member.revokedByUserId).filter((id): id is string => Boolean(id)),
  ]
  const personNames = new Map(
    [...rosterByPerson.entries()].map(([personId, entry]) => [
      personId,
      entry.displayName ?? entry.name ?? personId,
    ]),
  )
  const actorNames = await resolveActorNames(actorIds, personNames)

  const historyIntervals: ProductivityHistoryInterval[] = scopedIntervals
    .map((interval) => {
      const entry = rosterByPerson.get(interval.personId)
      const cutoff = Date.parse(endOfProductivityDayIso(interval.startedDate))
      const open = interval.endedAt === null
      // El historial muestra el fin EFECTIVO (17:35 ART), no el timestamp del
      // barrido `auto_stale` (a la misma hora del día siguiente). Si no, la fila
      // contradice la duración.
      // que ya calcula `intervalSeconds` con el mismo clamp.
      const rawEnd = interval.endedAt ? Date.parse(interval.endedAt) : null
      const effectiveEnd =
        rawEnd !== null && Number.isFinite(rawEnd)
          ? Math.min(rawEnd, cutoff)
          : Number.isFinite(cutoff) && nowMs >= cutoff
            ? cutoff
            : null
      return {
        id: interval.id,
        personId: interval.personId,
        personName: entry?.displayName ?? entry?.name ?? interval.personId,
        celula: entry?.celula ?? null,
        date: interval.startedDate,
        startedAt: interval.startedAt,
        endedAt:
          rawEnd !== null && Number.isFinite(rawEnd)
            ? new Date(Math.min(rawEnd, cutoff)).toISOString()
            : null,
        effectiveEndedAt:
          effectiveEnd !== null && Number.isFinite(effectiveEnd)
            ? new Date(effectiveEnd).toISOString()
            : null,
        seconds: intervalSeconds(interval, nowMs),
        open,
        expired: open && Number.isFinite(cutoff) && nowMs >= cutoff,
        closedReason: interval.closedReason,
        source: interval.source,
        actorName: actorNames.get(interval.createdByUserId) ?? interval.createdByUserId,
      }
    })
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))

  const memberEvents: ProductivityHistoryMemberEvent[] = []
  for (const member of scopedMembers) {
    const entry = member.personId ? rosterByPerson.get(member.personId) : undefined
    const personName = entry?.displayName ?? entry?.name ?? null
    if (member.addedAt) {
      memberEvents.push({
        id: `${member.id}:add`,
        email: member.email,
        personName,
        action: "add",
        at: member.addedAt,
        actorName: actorNames.get(member.addedByUserId) ?? member.addedByUserId,
      })
    }
    if (member.revokedAt) {
      memberEvents.push({
        id: `${member.id}:revoke`,
        email: member.email,
        personName,
        action: "revoke",
        at: member.revokedAt,
        actorName:
          (member.revokedByUserId && actorNames.get(member.revokedByUserId)) ||
          member.revokedByUserId ||
          "—",
      })
    }
  }
  const inRange = (iso: string): boolean => {
    const date = toArgDate(iso)
    return date >= desde && date <= hasta
  }
  const visibleMembers = memberEvents
    .filter((event) => inRange(event.at))
    .sort((a, b) => b.at.localeCompare(a.at))

  const declaredSeconds = historyIntervals.reduce((sum, interval) => sum + interval.seconds, 0)
  return {
    desde,
    hasta,
    intervals: historyIntervals,
    members: visibleMembers,
    totals: {
      activations: historyIntervals.length,
      declaredSeconds,
      autoClosed: historyIntervals.filter(
        (interval) => interval.closedReason === "auto_day_end" || interval.closedReason === "auto_stale",
      ).length,
      revokedClosures: historyIntervals.filter((interval) => interval.closedReason === "revoked").length,
    },
  }
}

/**
 * S6: declared minutes per person and ART day for the baches views. Only people
 * that actually declared time appear (no empty keys, no invented rows).
 */
export async function getProductivitySummaryByPersonDay(
  personIds: readonly string[],
  desde: string,
  hasta: string,
  now: Date = new Date(),
): Promise<ProductivitySummaryByPerson> {
  const ids = [...new Set(personIds.filter((id) => id && !id.startsWith("member:")))]
  if (ids.length === 0) return {}
  const nowMs = now.getTime()
  const intervals = await listProductivityIntervalsByDateRange(desde, hasta, ids)
  const out: ProductivitySummaryByPerson = {}
  for (const interval of intervals) {
    const seconds = intervalSeconds(interval, nowMs)
    const summary = out[interval.personId] ?? { seconds: 0, activations: 0, days: [] }
    summary.seconds += seconds
    summary.activations += 1
    let day = summary.days.find((entry) => entry.date === interval.startedDate)
    if (!day) {
      day = { date: interval.startedDate, seconds: 0, ranges: [] }
      summary.days.push(day)
    }
    day.seconds += seconds
    const range = rangeLabel(interval, nowMs)
    if (range) day.ranges.push(range)
    out[interval.personId] = summary
  }
  for (const summary of Object.values(out)) {
    summary.days.sort((a, b) => a.date.localeCompare(b.date))
    for (const day of summary.days) day.ranges.sort()
  }
  return out
}
