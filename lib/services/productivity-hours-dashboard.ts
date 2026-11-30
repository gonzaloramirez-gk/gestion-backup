/**
 * PM dashboard data for "Horas de productividad" (S12/S13).
 *
 * The point of this page is not "how many charts" but WHEN people declare the
 * mode: the grid needs real blocks (start/end inside the ART day), not just
 * totals. Everything is computed on read from the two tables plus the roster —
 * activations are a handful of rows per day, so there is no stale aggregate to
 * reconcile.
 */
import { eachDateInRange, toArgDate, toArgTime } from "@/lib/domain/date"
import { argWallClockToEpochMs } from "@/lib/domain/date"
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import {
  intervalInProductivityCell,
  memberInProductivityCell,
  productivityCellScope,
} from "./productivity-hours-scope"
import {
  listOpenProductivityIntervals,
  listProductivityIntervalsByDateRange,
  listProductivityMembers,
  type ProductivityInterval,
  type ProductivityMember,
} from "@/lib/db/repos/productivity-hours-switch"

/** One declared block inside a day, positioned on a 0–100 % track. */
export type PmProductivityBlock = {
  id: string
  startMs: number
  endMs: number
  seconds: number
  open: boolean
  /** Position on the 24 h ART track (0–100). */
  leftPct: number
  widthPct: number
  /** "18:05–18:42" for the tooltip. */
  label: string
}

export type PmProductivityDay = {
  date: string
  label: string
  weekday: string
  isToday: boolean
  isWeekend: boolean
  totalSeconds: number
  blocks: PmProductivityBlock[]
}

export type PmProductivityPerson = {
  id: string
  email: string
  personId: string | null
  name: string
  celula: string | null
  active: boolean
  activations: number
  declaredSeconds: number
  avgSeconds: number
  lastStartedAt: string | null
  days: PmProductivityDay[]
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
  days: Array<{ date: string; label: string; weekday: string; isToday: boolean; isWeekend: boolean }>
  totals: {
    enabled: number
    activeNow: number
    activations: number
    declaredSeconds: number
    todaySeconds: number
    avgSeconds: number
    /** Enabled people with at least one activation in the range. */
    adopters: number
    adoptionPct: number
  }
  perDay: Array<{ label: string; value: number }>
  startHours: Array<{ label: string; value: number }>
  perCelula: Array<{ label: string; value: number }>
  people: PmProductivityPerson[]
  recent: PmProductivityEvent[]
}

function secondsOf(interval: ProductivityInterval, nowMs: number): number {
  const from = Date.parse(interval.startedAt)
  if (!Number.isFinite(from)) return 0
  const cutoff = Date.parse(endOfProductivityDayIso(interval.startedDate))
  const endLimit = Number.isFinite(cutoff) ? cutoff : nowMs
  // Closed intervals are clamped to the 17:35 cutoff too (legacy rows).
  const to = interval.endedAt
    ? Math.min(Date.parse(interval.endedAt), endLimit)
    : Math.min(nowMs, endLimit)
  if (!Number.isFinite(to) || to <= from) return 0
  return Math.round((to - from) / 1000)
}

function startHourBucket(startedAt: string): string {
  const hour = Number(toArgTime(new Date(startedAt)).slice(0, 2))
  const start = Math.floor((Number.isFinite(hour) ? hour : 0) / 2) * 2
  const end = start + 2
  return `${String(start).padStart(2, "0")}–${String(end).padStart(2, "0")}`
}

function dayMeta(date: string, today: string): { label: string; weekday: string; isToday: boolean; isWeekend: boolean } {
  // Noon UTC keeps the calendar date stable regardless of the server zone.
  const probe = new Date(`${date}T12:00:00.000Z`)
  const weekday = probe.toLocaleDateString("es-AR", { weekday: "short", timeZone: "UTC" })
  const day = date.slice(8, 10)
  const dow = probe.getUTCDay()
  return {
    label: `${day}`,
    weekday: weekday.replace(".", ""),
    isToday: date === today,
    isWeekend: dow === 0 || dow === 6,
  }
}

function blockOf(interval: ProductivityInterval, nowMs: number): PmProductivityBlock | null {
  const from = Date.parse(interval.startedAt)
  const dayStartMs = argWallClockToEpochMs(`${interval.startedDate} 00:00:00`)
  if (!Number.isFinite(from) || dayStartMs === null) return null
  // 17:35 ART cutoff, applied to open AND closed intervals: a legacy row that
  // ended at 22:00 must not paint (or count) evening minutes.
  const cutoffMs = Date.parse(endOfProductivityDayIso(interval.startedDate))
  const endLimit = Number.isFinite(cutoffMs) ? cutoffMs : nowMs
  const to = interval.endedAt
    ? Math.min(Date.parse(interval.endedAt), endLimit)
    : Math.min(nowMs, endLimit)
  if (!Number.isFinite(to) || to <= from) return null
  const dayMs = 24 * 60 * 60 * 1000
  // Abierto Y todavía dentro de la ventana: "ahora". Abierto pero vencido:
  // el bloque termina en el corte de las 17:35, no en "ahora".
  const live = interval.endedAt === null && nowMs < endLimit
  return {
    id: interval.id,
    startMs: from,
    endMs: to,
    seconds: Math.round((to - from) / 1000),
    open: live,
    leftPct: Math.max(0, Math.min(100, ((from - dayStartMs) / dayMs) * 100)),
    widthPct: Math.max(0.6, Math.min(100, ((to - from) / dayMs) * 100)),
    label: `${toArgTime(new Date(from))}–${live ? "ahora" : toArgTime(new Date(to))}`,
  }
}

export async function getPmProductivityDashboard(
  desde: string,
  hasta: string,
  now: Date = new Date(),
  celula?: string | null,
): Promise<PmProductivityDashboard> {
  const nowMs = now.getTime()
  const today = toArgDate(now.toISOString())
  const [members, intervals, open] = await Promise.all([
    listProductivityMembers(true),
    listProductivityIntervalsByDateRange(desde, hasta),
    listOpenProductivityIntervals(),
  ])
  const roster = await listMembersGlobalWithPerson()
  const scope = productivityCellScope(roster, celula)
  const scopedRoster = scope?.roster ?? roster
  const rosterByPerson = new Map(
    scopedRoster.filter((m) => m.personId).map((m) => [m.personId as string, m]),
  )
  const scopedMembers = members.filter((member) => memberInProductivityCell(member, scope))
  const scopedIntervals = intervals.filter((interval) => intervalInProductivityCell(interval, scope))
  const scopedOpen = open.filter((interval) => intervalInProductivityCell(interval, scope))

  const activeMembers = scopedMembers.filter((member) => member.active)
  // An interval left open past the 17:35 ART cutoff is expired: it must not
  // count as "active now" even before the daily job closes the row.
  const liveOpen = scopedOpen.filter((interval) => nowMs < Date.parse(endOfProductivityDayIso(interval.startedDate)))
  const openPersonIds = new Set(liveOpen.map((interval) => interval.personId))
  const dates = eachDateInRange(desde, hasta)
  const days = dates.map((date) => ({ date, ...dayMeta(date, today) }))

  const intervalsByPerson = new Map<string, ProductivityInterval[]>()
  for (const interval of scopedIntervals) {
    const list = intervalsByPerson.get(interval.personId)
    if (list) list.push(interval)
    else intervalsByPerson.set(interval.personId, [interval])
  }

  const perDayMap = new Map<string, number>(dates.map((date) => [date, 0]))
  const startHourMap = new Map<string, number>()
  const perCelulaMap = new Map<string, number>()
  let declaredSeconds = 0
  let todaySeconds = 0

  for (const interval of scopedIntervals) {
    const seconds = secondsOf(interval, nowMs)
    if (perDayMap.has(interval.startedDate)) {
      perDayMap.set(interval.startedDate, (perDayMap.get(interval.startedDate) ?? 0) + seconds)
    }
    const bucket = startHourBucket(interval.startedAt)
    startHourMap.set(bucket, (startHourMap.get(bucket) ?? 0) + 1)
    const celula = rosterByPerson.get(interval.personId)?.celula ?? "Sin célula"
    declaredSeconds += seconds
    if (interval.startedDate === today) todaySeconds += seconds
    perCelulaMap.set(celula, (perCelulaMap.get(celula) ?? 0) + seconds)
  }

  const people: PmProductivityPerson[] = activeMembers
    .map((member: ProductivityMember) => {
      const personIntervals = member.personId ? intervalsByPerson.get(member.personId) ?? [] : []
      const rosterEntry = member.personId ? rosterByPerson.get(member.personId) : undefined
      const byDate = new Map<string, ProductivityInterval[]>()
      for (const interval of personIntervals) {
        const list = byDate.get(interval.startedDate)
        if (list) list.push(interval)
        else byDate.set(interval.startedDate, [interval])
      }
      const personDays: PmProductivityDay[] = days.map((day) => {
        const blocks = (byDate.get(day.date) ?? [])
          .map((interval) => blockOf(interval, nowMs))
          .filter((block): block is PmProductivityBlock => block !== null)
          .sort((a, b) => a.startMs - b.startMs)
        return {
          ...day,
          totalSeconds: blocks.reduce((sum, block) => sum + block.seconds, 0),
          blocks,
        }
      })
      const declared = personIntervals.reduce((sum, interval) => sum + secondsOf(interval, nowMs), 0)
      const lastStartedAt = personIntervals.map((interval) => interval.startedAt).sort().at(-1) ?? null
      return {
        id: member.id,
        email: member.email,
        personId: member.personId,
        name: rosterEntry?.displayName ?? rosterEntry?.name ?? member.email,
        celula: rosterEntry?.celula ?? null,
        active: member.personId ? openPersonIds.has(member.personId) : false,
        activations: personIntervals.length,
        declaredSeconds: declared,
        avgSeconds: personIntervals.length > 0 ? Math.round(declared / personIntervals.length) : 0,
        lastStartedAt,
        days: personDays,
      }
    })
    .sort((a, b) => b.declaredSeconds - a.declaredSeconds)

  const adopterIds = new Set(
    activeMembers
      .filter((member) => member.personId && (intervalsByPerson.get(member.personId)?.length ?? 0) > 0)
      .map((member) => member.personId as string),
  )

  const recent: PmProductivityEvent[] = [...scopedIntervals]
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
    days,
    totals: {
      enabled: activeMembers.length,
      activeNow: liveOpen.length,
      activations: scopedIntervals.length,
      declaredSeconds,
      todaySeconds,
      avgSeconds: scopedIntervals.length > 0 ? Math.round(declaredSeconds / scopedIntervals.length) : 0,
      adopters: adopterIds.size,
      adoptionPct: activeMembers.length > 0 ? Math.round((adopterIds.size / activeMembers.length) * 100) : 0,
    },
    perDay: dates.map((date) => ({
      label: dayMeta(date, today).label,
      value: Math.round((perDayMap.get(date) ?? 0) / 60),
    })),
    startHours: [...startHourMap.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([label, value]) => ({ label, value })),
    perCelula: [...perCelulaMap.entries()]
      .map(([celula, seconds]) => ({ celula, seconds }))
      .sort((a, b) => b.seconds - a.seconds)
      .map((entry) => ({
        label: entry.celula === "Sin célula" ? entry.celula : `Célula ${entry.celula}`,
        value: Math.round(entry.seconds / 60),
      })),
    people,
    recent,
  }
}

