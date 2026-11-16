"use client"

import { Fragment, useMemo, useState } from "react"
import { ChevronLeftIcon, ChevronRightIcon, ClockIcon, UserRoundIcon } from "lucide-react"

import { cn } from "@/lib/utils"
import { todayISO } from "@/lib/domain/date"
import {
  DAYS_IN_VIEW,
  addDaysISO,
  clipEntryToWeek,
  dayIndexInWeek,
  entriesForDay,
  mondayOfWeekISO,
  packLanes,
  weekEndISO,
  weekRangeLabel,
} from "@/lib/domain/timeline"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import type { Member, TimeOffEntry, TimeOffType } from "@/lib/domain"
import type { Meeting } from "@/lib/db/repos/meetings-switch"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { PfLeaveDialog, type PfLeaveDialogData } from "@/components/feature/pf-leave-dialog"

const TYPE_META: Record<TimeOffType, { label: string; bar: string; dot: string }> = {
  vacation: {
    label: "Vacaciones",
    bar: "border-timeoff-vacation/40 bg-timeoff-vacation/15 text-timeoff-vacation",
    dot: "bg-timeoff-vacation",
  },
  license: {
    label: "Licencia",
    bar: "border-timeoff-license/50 bg-timeoff-license/15 text-timeoff-license",
    dot: "bg-timeoff-license",
  },
  sickness: {
    label: "Enfermedad",
    bar: "border-timeoff-sickness/50 bg-timeoff-sickness/15 text-timeoff-sickness",
    dot: "bg-timeoff-sickness",
  },
  holiday: {
    label: "Feriado",
    bar: "border-timeoff-holiday/50 bg-timeoff-holiday/15 text-timeoff-holiday",
    dot: "bg-timeoff-holiday",
  },
  sanction: {
    label: "Sanción",
    bar: "border-timeoff-sanction/50 bg-timeoff-sanction/15 text-timeoff-sanction",
    dot: "bg-timeoff-sanction",
  },
}

/**
 * Barras de PeopleForce (REQ-5): estilo distinto + etiqueta "PF · <leave_type>"
 * para distinguir el espejo externo de las ausencias manuales.
 */
const PF_META = {
  label: "Licencia PF",
  bar: "border-violet-500/60 bg-violet-500/15 text-violet-600 dark:text-violet-300",
  dot: "bg-violet-500",
}

const MEETING_BAR = "border-sky-400/50 bg-sky-500/15 text-sky-600 dark:text-sky-300"
const MEETING_DOT = "bg-sky-400"

/**
 * Barra PF con la validación desactivada (migration 107): queda visible pero
 * en gris y sin bloquear (el modal permite reactivarla).
 */
const PF_META_OFF = {
  bar: "border-foreground/20 bg-foreground/[0.04] text-muted-foreground",
  dot: "bg-muted-foreground",
}

/** `pf-4647836` o `pf-4647836:memberId` → `4647836` (id del espejo). */
function pfIdOf(entryId: string): string {
  const rest = entryId.startsWith("pf-") ? entryId.slice("pf-".length) : entryId
  const colon = rest.indexOf(":")
  return colon === -1 ? rest : rest.slice(0, colon)
}

const DAY_WIDTH_REM = 7
const MEMBER_COL_REM = 11
const BAR_HEIGHT_REM = 1.375
const BAR_GAP_REM = 0.25

type TimelineDay = {
  iso: string
  dayNumber: number
  weekday: string
  isWeekend: boolean
  isToday: boolean
}

type VisibleEntry = {
  entry: TimeOffEntry
  /** 1-based day of week where the visible segment starts. */
  startDay: number
  /** 1-based day of week where the visible segment ends. */
  endDay: number
  /** Packed lane index (overlapping bars get distinct lanes — v2). */
  lane: number
}

function pad2(value: number): string {
  return String(value).padStart(2, "0")
}

function formatRange(start: string, end: string): string {
  const fmt = new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "short" })
  return `${fmt.format(new Date(`${start}T00:00:00`))} – ${fmt.format(new Date(`${end}T00:00:00`))}`
}

/** ISO UTC → "HH:MM" en ART (UTC-3): se RESTA 3 a la hora UTC. */
function meetingHour(iso: string): string {
  const d = new Date(iso)
  const artHour = (d.getUTCHours() - 3 + 24) % 24
  return `${pad2(artHour)}:${pad2(d.getUTCMinutes())}`
}

/** Fecha legible + hora ART de un instante ISO (para el modal de reunión). */
function meetingDateTime(iso: string): string {
  const d = new Date(iso)
  const artHour = (d.getUTCHours() - 3 + 24) % 24
  const dateFmt = new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "short", year: "numeric" })
  return `${dateFmt.format(d)}, ${pad2(artHour)}:${pad2(d.getUTCMinutes())}`
}

/**
 * Resource-timeline leave calendar: members as rows, days of the CURRENT WEEK
 * as columns (lunes a domingo, 7 columnas anchas), and each absence as a
 * continuous bar across its date range. Las reuniones de Google Calendar se
 * muestran como lanes azules por día.
 *
 * `barMeta` (opcional) permite re-mapear el estilo/label de cada barra sin
 * tocar los call sites existentes (usado por vacation-cell-calendar para
 * pintar por estado de aprobación). `hideLegend` oculta la leyenda.
 * `initialDate` (opcional, default hoy) fija la semana visible inicial —
 * solo para testabilidad; los callers productivos no la pasan.
 * `memberGroup` (opcional) agrupa las filas: cuando se provee, se renderiza
 * una fila de encabezado con el label cada vez que cambia de grupo entre
 * miembros consecutivos (los members vienen pre-ordenados). Sin la prop:
 * cero cambios visuales.
 * `hideEmptyMembers` (opcional) muestra solo los miembros con ≥1 entry en el
 * array `entries` recibido (el array cubre el rango cargado). Solo el tab
 * unificado la usa; sin la prop: cero cambios visuales.
 * `hideLegendTypes` (opcional) oculta esos dots de la leyenda TYPE_META (el
 * dot violeta de PeopleForce siempre queda). Sin la prop: leyenda completa.
 */
export function LeaveTimeline<TMember extends Member = Member>({
  entries,
  members,
  unpublished,
  meetingsByMember,
  barMeta,
  hideLegend = false,
  hideEmptyMembers = false,
  hideLegendTypes,
  initialDate,
  memberGroup,
}: {
  entries: TimeOffEntry[]
  members: TMember[]
  /** Ids de ausencias que ya deberían estar publicadas y no lo están. */
  unpublished?: string[]
  meetingsByMember?: Map<string, Meeting[]>
  barMeta?: (entry: TimeOffEntry) => { label: string; bar: string; dot: string }
  hideLegend?: boolean
  hideEmptyMembers?: boolean
  hideLegendTypes?: TimeOffType[]
  initialDate?: string
  memberGroup?: (member: TMember) => string | null
}) {
  const [weekStart, setWeekStart] = useState(() => mondayOfWeekISO(initialDate ?? todayISO()))
  const [selectedMeeting, setSelectedMeeting] = useState<{ meeting: Meeting; member: TMember } | null>(null)
  /** Popover del día (v2): ISO + label del mes para "quién/por qué". */
  const [selectedDay, setSelectedDay] = useState<{ iso: string; dayNumber: number } | null>(null)
  /** Modal de detalle PF: entry clickeada + nombre resuelto por memberId. */
  const [selectedPfLeave, setSelectedPfLeave] = useState<PfLeaveDialogData | null>(null)

  const weekEnd = weekEndISO(weekStart)
  const today = todayISO()

  /** Ausencias que ya deberían estar en la tabla de la plataforma y no están. */
  const unpublishedSet = useMemo(() => new Set(unpublished ?? []), [unpublished])

  /** Miembros con datos (tab unificado): el resto ni siquiera renderiza fila. */
  const visibleMembers = useMemo(() => {
    if (!hideEmptyMembers) return members
    const withEntries = new Set(entries.map((entry) => entry.memberId))
    return members.filter((member) => withEntries.has(member.id))
  }, [members, entries, hideEmptyMembers])

  const days = useMemo<TimelineDay[]>(() => {
    const weekdayFmt = new Intl.DateTimeFormat("es-AR", { weekday: "narrow" })
    return Array.from({ length: DAYS_IN_VIEW }, (_, i) => {
      const iso = addDaysISO(weekStart, i)
      const [y, m, d] = iso.split("-").map(Number)
      const date = new Date(y, m - 1, d)
      const weekday = date.getDay()
      return {
        iso,
        dayNumber: d,
        weekday: weekdayFmt.format(date),
        isWeekend: weekday === 0 || weekday === 6,
        isToday: iso === today,
      }
    })
  }, [weekStart, today])

  const entriesByMember = useMemo(() => {
    const map = new Map<string, VisibleEntry[]>()
    for (const member of visibleMembers) {
      const visible: Array<{ entry: TimeOffEntry; startDay: number; endDay: number; lane: number }> = []
      for (const entry of entries) {
        if (entry.memberId !== member.id) continue
        const clip = clipEntryToWeek(entry, weekStart)
        if (!clip) continue
        visible.push({ entry, ...clip, lane: 0 })
      }
      visible.sort((a, b) => a.startDay - b.startDay)
      // Lane packing (v2): solo las barras que solapan consumen lane propia.
      const lanes = packLanes(visible.map(({ startDay, endDay }) => ({ startDay, endDay })))
      map.set(
        member.id,
        visible.map((item, index) => ({ ...item, lane: lanes[index] })),
      )
    }
    return map
  }, [entries, visibleMembers, weekStart])

  function shiftWeek(delta: number) {
    setWeekStart((current) => addDaysISO(current, delta * DAYS_IN_VIEW))
  }

  const trackMinWidth = `${DAYS_IN_VIEW * DAY_WIDTH_REM}rem`

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base font-semibold text-foreground capitalize tabular-nums">{weekRangeLabel(weekStart)}</p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => shiftWeek(-1)}
            aria-label="Semana anterior"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronLeftIcon className="size-4" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setWeekStart(mondayOfWeekISO(todayISO()))}
            className="rounded-lg px-2.5 py-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            Hoy
          </button>
          <button
            type="button"
            onClick={() => shiftWeek(1)}
            aria-label="Semana siguiente"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
          >
            <ChevronRightIcon className="size-4" aria-hidden />
          </button>
        </div>
      </div>

      <div className="overflow-x-auto rounded-xl ring-1 ring-foreground/5">
        <div style={{ minWidth: `calc(${MEMBER_COL_REM}rem + ${trackMinWidth})` }}>
          {/* Header: day numbers */}
          <div className="flex border-b border-foreground/5 bg-muted/30">
            <div
              className="sticky left-0 z-10 shrink-0 bg-muted/30 px-3 py-2 backdrop-blur-sm"
              style={{ width: `${MEMBER_COL_REM}rem` }}
            >
              <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                Miembro
              </span>
            </div>
            <div className="flex flex-1" style={{ minWidth: trackMinWidth }}>
              {days.map((day) => (
                <div
                  key={day.iso}
                  className={cn(
                    "flex flex-1 flex-col items-center py-1 text-[10px] leading-tight",
                    day.isWeekend && "bg-foreground/[0.03] text-muted-foreground/70",
                    day.isToday && "bg-blue-500/10",
                  )}
                >
                  <span className="font-medium text-muted-foreground">{day.weekday}</span>
                  <button
                    type="button"
                    onClick={() => setSelectedDay({ iso: day.iso, dayNumber: day.dayNumber })}
                    aria-label={`Ver ausencias del ${day.dayNumber}`}
                    title="Ver quién falta este día"
                    className={cn(
                      "tabular-nums transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none",
                      day.isToday
                        ? "flex size-5 items-center justify-center rounded-full bg-blue-500 font-semibold text-white"
                        : "rounded-full px-1 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
                    )}
                  >
                    {day.dayNumber}
                  </button>
                </div>
              ))}
            </div>
          </div>

          {/* Member rows (con encabezados de grupo opcionales por célula) */}
          {visibleMembers.map((member, index) => {
            const visible = entriesByMember.get(member.id) ?? []
            const memberMeetings = (meetingsByMember?.get(member.id) ?? []).filter(
              (meeting) => meeting.dateArt >= weekStart && meeting.dateArt <= weekEnd,
            )
            const laneHeight = BAR_HEIGHT_REM + BAR_GAP_REM
            const laneCount = visible.reduce((max, item) => Math.max(max, item.lane + 1), 0)
            const rowHeight = Math.max(3.25, (laneCount + memberMeetings.length) * laneHeight + 0.75)
            const group = memberGroup?.(member) ?? null
            const prevGroup = index > 0 ? (memberGroup?.(visibleMembers[index - 1]) ?? null) : undefined
            const showGroupHeader = memberGroup && group !== null && group !== prevGroup
            return (
              <Fragment key={member.id}>
              {showGroupHeader ? (
                <div className="flex border-b border-foreground/5 bg-muted/40">
                  <div
                    className="sticky left-0 z-10 shrink-0 bg-muted/40 px-3 py-1.5 backdrop-blur-sm"
                    style={{ width: `${MEMBER_COL_REM}rem` }}
                  >
                    <span className="text-xs font-semibold tracking-wide text-muted-foreground uppercase">
                      {group}
                    </span>
                  </div>
                  <div className="flex-1" style={{ minWidth: trackMinWidth }} aria-hidden />
                </div>
              ) : null}
              <div
                className="flex border-b border-foreground/5 last:border-b-0"
                style={{ minHeight: `${rowHeight}rem` }}
              >
                <div
                  className="sticky left-0 z-10 flex shrink-0 items-center gap-2.5 border-r border-foreground/5 bg-card px-3 py-2"
                  style={{ width: `${MEMBER_COL_REM}rem` }}
                >
                  <PersonAvatar
                    name={member.name}
                    picture={member.picture}
                    displayColor={member.displayColor}
                    className="size-7 text-[10px]"
                  />
                  <div className="min-w-0">
                    <p className="truncate text-sm font-medium text-foreground">{member.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{member.role}</p>
                  </div>
                </div>

                <div className="relative flex-1" style={{ minWidth: trackMinWidth }}>
                  {/* Day grid background */}
                  <div className="absolute inset-0 flex" aria-hidden>
                    {days.map((day) => (
                      <div
                        key={day.iso}
                        className={cn(
                          "flex-1 border-l border-foreground/5 first:border-l-0",
                          day.isWeekend && "bg-foreground/[0.03]",
                          day.isToday && "bg-blue-500/10",
                        )}
                      />
                    ))}
                  </div>

                  {/* Leave bars (las PF con pfDetail abren el modal de detalle) */}
                  {visible.map(({ entry, startDay, endDay, lane }) => {
                    const meta = barMeta ? barMeta(entry) : entry.source === "peopleforce" ? PF_META : TYPE_META[entry.type]
                    const pending = entry.status === "pending"
                    const pf = entry.source === "peopleforce"
                    const off = pf && entry.deactivated === true
                    const notPublished = unpublishedSet.has(entry.id)
                    const label = pf ? `PF · ${entry.note ?? "Licencia"}` : meta.label
                    const shownLabel = notPublished
                      ? "NO SE CARGÓ EN PLATAFORMA"
                      : off
                        ? `${label} (desactivada)`
                        : label
                    const title = `${member.name} — ${meta.label}${pending ? " (pendiente)" : ""}${off ? " (desactivada, no bloquea)" : ""}${notPublished ? " · NO SE CARGÓ EN PLATAFORMA" : ""}${entry.note ? ` · ${entry.note}` : ""} · ${formatRange(entry.startDate, entry.endDate)}`
                    const style = {
                      left: `${((startDay - 1) / DAYS_IN_VIEW) * 100}%`,
                      width: `${((endDay - startDay + 1) / DAYS_IN_VIEW) * 100}%`,
                      top: `${0.5 + lane * laneHeight}rem`,
                      height: `${BAR_HEIGHT_REM}rem`,
                    } as const
                    const pfDetail = pf ? entry.pfDetail : undefined
                    if (pfDetail) {
                      return (
                        <button
                          key={entry.id}
                          type="button"
                          onClick={() =>
                            setSelectedPfLeave({
                              memberName: member.name,
                              leaveType: entry.note ?? "Licencia",
                              startsOn: entry.startDate,
                              endsOn: entry.endDate,
                              detail: pfDetail,
                              pfId: pfIdOf(entry.id),
                              deactivated: off,
                            })
                          }
                          title={title}
                          aria-label={`Ver detalle de licencia de ${member.name}`}
                          className={cn(
                            "absolute flex cursor-pointer items-center overflow-hidden rounded-md border px-1.5 text-left text-[10px] font-medium whitespace-nowrap transition-colors hover:brightness-95",
                            off ? PF_META_OFF.bar : meta.bar,
                            pending && "border-dashed opacity-70",
                            notPublished && "ring-2 ring-amber-500",
                          )}
                          style={style}
                        >
                          <span className="truncate">{shownLabel}</span>
                        </button>
                      )
                    }
                    return (
                      <div
                        key={entry.id}
                        title={title}
                        className={cn(
                          "absolute flex items-center overflow-hidden rounded-md border px-1.5 text-[10px] font-medium whitespace-nowrap",
                          meta.bar,
                          pending && "border-dashed opacity-70",
                          notPublished && "ring-2 ring-amber-500",
                        )}
                        style={style}
                      >
                        <span className="truncate">{shownLabel}</span>
                      </div>
                    )
                  })}

                  {/* Meeting bars (lanes azules, después de las ausencias) */}
                  {memberMeetings.map((meeting, index) => {
                    const dayIndex = dayIndexInWeek(meeting.dateArt, weekStart)
                    const lane = laneCount + index
                    return (
                      <button
                        key={meeting.googleEventId}
                        type="button"
                        onClick={() => setSelectedMeeting({ meeting, member })}
                        title={`${member.name} — Reunión · ${meetingHour(meeting.start)} · ${meeting.title ?? "sin título"}`}
                        aria-label={`Ver reunión ${meeting.title ?? "sin título"} de ${member.name}`}
                        className={cn(
                          "absolute flex cursor-pointer items-center overflow-hidden rounded-md border px-1.5 text-[10px] font-medium whitespace-nowrap text-left transition-colors hover:brightness-95",
                          MEETING_BAR,
                        )}
                        style={{
                          left: `${(dayIndex / DAYS_IN_VIEW) * 100}%`,
                          width: `${(1 / DAYS_IN_VIEW) * 100}%`,
                          top: `${0.5 + lane * laneHeight}rem`,
                          height: `${BAR_HEIGHT_REM}rem`,
                        }}
                      >
                        <span className="truncate">{meeting.title ?? "Reunión"}</span>
                      </button>
                    )
                  })}
                </div>
              </div>
              </Fragment>
            )
          })}
        </div>
      </div>

      {/* Legend (hideLegendTypes oculta dots manuales; el violeta PF siempre queda) */}
      {hideLegend ? null : (
        <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
          {Object.entries(TYPE_META)
            .filter(([type]) => !hideLegendTypes?.includes(type as TimeOffType))
            .map(([type, meta]) => (
              <li key={type} className="flex items-center gap-1.5">
                <span className={cn("size-2 rounded-full", meta.dot)} aria-hidden />
                {meta.label}
              </li>
            ))}
          <li className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-full", PF_META.dot)} aria-hidden />
            PeopleForce (licencias externas)
          </li>
          <li className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-sm border border-foreground/20", PF_META_OFF.dot)} aria-hidden />
            Desactivada (no bloquea)
          </li>
          <li className="flex items-center gap-1.5">
            <span
              className="size-2 rounded-sm border border-dashed border-ok-amber bg-ok-amber/10"
              aria-hidden
            />
            Pendiente de aprobación
          </li>
          <li className="flex items-center gap-1.5">
            <span className={cn("size-2 rounded-full", MEETING_DOT)} aria-hidden />
            Reunión (Google Calendar)
          </li>
        </ul>
      )}

      {/* Modal: detalle de la reunión */}
      <Dialog open={selectedMeeting !== null} onOpenChange={(open) => !open && setSelectedMeeting(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>{selectedMeeting?.meeting.title ?? "Reunión"}</DialogTitle>
            <DialogDescription>Detalle de la reunión de Google Calendar.</DialogDescription>
          </DialogHeader>
          {selectedMeeting ? (
            <ul className="space-y-2.5">
              <li className="flex items-center gap-2.5 text-sm">
                <UserRoundIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                <span className="font-medium text-foreground">{selectedMeeting.member.name}</span>
              </li>
              <li className="flex items-center gap-2.5 text-sm text-muted-foreground">
                <ClockIcon className="size-4 shrink-0" aria-hidden />
                <span className="tabular-nums">
                  {meetingDateTime(selectedMeeting.meeting.start)} → {meetingHour(selectedMeeting.meeting.end)}
                </span>
              </li>
            </ul>
          ) : null}
        </DialogContent>
      </Dialog>

      {/* Modal: detalle de la licencia PeopleForce (barras violetas clickeables) */}
      <PfLeaveDialog
        data={selectedPfLeave}
        open={selectedPfLeave !== null}
        onOpenChange={(open) => !open && setSelectedPfLeave(null)}
      />

      {/* Popover del día (v2): quién falta y por qué (barra + note). */}
      <Dialog open={selectedDay !== null} onOpenChange={(open) => !open && setSelectedDay(null)}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>
              Ausencias del {selectedDay?.dayNumber} de{" "}
              {selectedDay
                ? new Intl.DateTimeFormat("es-AR", { month: "long" }).format(
                    new Date(
                      Number(selectedDay.iso.slice(0, 4)),
                      Number(selectedDay.iso.slice(5, 7)) - 1,
                      Number(selectedDay.iso.slice(8, 10)),
                    ),
                  )
                : ""}
            </DialogTitle>
            <DialogDescription>Quién falta este día y el motivo cargado.</DialogDescription>
          </DialogHeader>
          {selectedDay ? (
            (() => {
              const rows: Array<{ memberName: string; label: string; note: string | undefined; range: string }> = []
              for (const member of visibleMembers) {
                for (const entry of entriesForDay(entries, selectedDay.iso)) {
                  if (entry.memberId !== member.id) continue
                  const meta = barMeta ? barMeta(entry) : entry.source === "peopleforce" ? PF_META : TYPE_META[entry.type]
                  const off = entry.source === "peopleforce" && entry.deactivated === true
                  rows.push({
                    memberName: member.name,
                    label: off ? `${meta.label} (desactivada)` : meta.label,
                    note: entry.note,
                    range: formatRange(entry.startDate, entry.endDate),
                  })
                }
              }
              if (rows.length === 0) {
                return <p className="py-4 text-sm text-muted-foreground">Sin ausencias este día.</p>
              }
              return (
                <ul className="space-y-2.5">
                  {rows.map((row, index) => (
                    <li key={index} className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-sm">
                      <span className="font-medium text-foreground">{row.memberName}</span>
                      <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-xs text-muted-foreground">
                        {row.label}
                      </span>
                      {row.note ? <span className="text-xs text-muted-foreground">· {row.note}</span> : null}
                      <span className="ml-auto text-xs tabular-nums text-muted-foreground">{row.range}</span>
                    </li>
                  ))}
                </ul>
              )
            })()
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  )
}
