/**
 * PM dashboard data for "Horas de productividad" (S12/S13).
 *
 * Read-only aggregation over the two tables plus the roster: the PM needs the
 * allowlist, who is using it right now, and comparable numbers per person and
 * per cell. Nothing is materialized: activations are a handful of rows per day,
 * so computing on read keeps one truth and no stale aggregates.
 */
import { eachDateInRange, toArgDate, toArgTime } from "@/lib/domain/date"
import { endOfArtDayIso } from "@/lib/domain/productivity-hours"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import {
  listOpenProductivityIntervals,
  listProductivityIntervalsByDateRange,
  listProductivityMembers,
  type ProductivityInterval,
  type ProductivityMember,
} from "@/lib/db/repos/productivity-hours-switch"

export type PmProductivityRow = {
  id: string
  email: string
  personId: string | null
  name: string
  celula: string | null
  active: boolean
  activations: number
  declaredSeconds: number
  lastStartedAt: string | null
}

export type PmProductivityEvent = {
  id: string
  name: string
  startedAt: string
  endedAt: string | null
  seconds: number
  celula: string | null
}

export type PmProductivityDashboard = {
  desde: string
  hasta: string
  totals: {
    enabled: number
    activeNow: number
    activations: number
    declaredSeconds: number
    avgSeconds: number
    /** Enabled people with at least one activation in the range. */
    adopters: number
  }
  /** Activations per ART day, for the bar chart. */
  perDay: Array<{ label: string; value: number }>
  /** Start-hour histogram (2-hour buckets), for the bar chart. */
  startHours: Array<{ label: string; value: number }>
  /** Declared MINUTES per cell, for the bar chart. */
  perCelula: Array<{ label: string; value: number }>
  members: PmProductivityRow[]
  recent: PmProductivityEvent[]
}

function secondsOf(interval: ProductivityInterval, nowMs: number): number {
  const from = Date.parse(interval.startedAt)
  if (!Number.isFinite(from)) return 0
  const endOfDay = Date.parse(endOfArtDayIso(interval.startedDate))
  const to = interval.endedAt
    ? Date.parse(interval.endedAt)
    : Math.min(nowMs, Number.isFinite(endOfDay) ? endOfDay : nowMs)
  if (!Number.isFinite(to) || to <= from) return 0
  return Math.round((to - from) / 1000)
}

function startHourBucket(startedAt: string): string {
  const hour = Number(toArgTime(new Date(startedAt)).slice(0, 2))
  const start = Math.floor((Number.isFinite(hour) ? hour : 0) / 2) * 2
  const end = start + 2
  return `${String(start).padStart(2, "0")}–${String(end).padStart(2, "0")}`
}

export async function getPmProductivityDashboard(
  desde: string,
  hasta: string,
  now: Date = new Date(),
): Promise<PmProductivityDashboard> {
  const nowMs = now.getTime()
  const [members, intervals, open] = await Promise.all([
    listProductivityMembers(true),
    listProductivityIntervalsByDateRange(desde, hasta),
    listOpenProductivityIntervals(),
  ])
  const roster = await listMembersGlobalWithPerson()
  const rosterByPerson = new Map(roster.filter((m) => m.personId).map((m) => [m.personId as string, m]))

  const activeMembers = members.filter((member) => member.active)
  const openPersonIds = new Set(open.map((interval) => interval.personId))

  const intervalsByPerson = new Map<string, ProductivityInterval[]>()
  for (const interval of intervals) {
    const list = intervalsByPerson.get(interval.personId)
    if (list) list.push(interval)
    else intervalsByPerson.set(interval.personId, [interval])
  }

  const rows: PmProductivityRow[] = activeMembers
    .map((member: ProductivityMember) => {
      const personIntervals = member.personId ? intervalsByPerson.get(member.personId) ?? [] : []
      const declaredSeconds = personIntervals.reduce((sum, interval) => sum + secondsOf(interval, nowMs), 0)
      const lastStartedAt = personIntervals
        .map((interval) => interval.startedAt)
        .sort()
        .at(-1) ?? null
      const rosterEntry = member.personId ? rosterByPerson.get(member.personId) : undefined
      return {
        id: member.id,
        email: member.email,
        personId: member.personId,
        name: rosterEntry?.displayName ?? rosterEntry?.name ?? member.email,
        celula: rosterEntry?.celula ?? null,
        active: member.personId ? openPersonIds.has(member.personId) : false,
        activations: personIntervals.length,
        declaredSeconds,
        lastStartedAt,
      }
    })
    .sort((a, b) => b.declaredSeconds - a.declaredSeconds)

  const perDayMap = new Map<string, number>(eachDateInRange(desde, hasta).map((date) => [date, 0]))
  const startHourMap = new Map<string, number>()
  const perCelulaMap = new Map<string, number>()
  let declaredSeconds = 0

  for (const interval of intervals) {
    const date = interval.startedDate
    if (perDayMap.has(date)) perDayMap.set(date, (perDayMap.get(date) ?? 0) + 1)
    const bucket = startHourBucket(interval.startedAt)
    startHourMap.set(bucket, (startHourMap.get(bucket) ?? 0) + 1)
    const celula = rosterByPerson.get(interval.personId)?.celula ?? "Sin célula"
    const seconds = secondsOf(interval, nowMs)
    declaredSeconds += seconds
    perCelulaMap.set(celula, (perCelulaMap.get(celula) ?? 0) + seconds)
  }

  const adopterIds = new Set(
    activeMembers
      .filter((member) => member.personId && (intervalsByPerson.get(member.personId)?.length ?? 0) > 0)
      .map((member) => member.personId as string),
  )

  const recent: PmProductivityEvent[] = [...intervals]
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
    .slice(0, 8)
    .map((interval) => {
      const rosterEntry = rosterByPerson.get(interval.personId)
      return {
        id: interval.id,
        name: rosterEntry?.displayName ?? rosterEntry?.name ?? interval.personId,
        startedAt: interval.startedAt,
        endedAt: interval.endedAt,
        seconds: secondsOf(interval, nowMs),
        celula: rosterEntry?.celula ?? null,
      }
    })

  return {
    desde,
    hasta,
    totals: {
      enabled: activeMembers.length,
      activeNow: open.length,
      activations: intervals.length,
      declaredSeconds,
      avgSeconds: intervals.length > 0 ? Math.round(declaredSeconds / intervals.length) : 0,
      adopters: adopterIds.size,
    },
    perDay: [...perDayMap.entries()].map(([date, value]) => ({
      label: toArgDate(`${date}T12:00:00.000Z`).slice(5),
      value,
    })),
    startHours: [...startHourMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([label, value]) => ({ label, value })),
    perCelula: [...perCelulaMap.entries()]
      .map(([celula, seconds]) => ({ celula, seconds }))
      .sort((a, b) => b.seconds - a.seconds)
      .map((entry) => ({ label: entry.celula === "Sin célula" ? entry.celula : `Célula ${entry.celula}`, value: Math.round(entry.seconds / 60) })),
    members: rows,
    recent,
  }
}
