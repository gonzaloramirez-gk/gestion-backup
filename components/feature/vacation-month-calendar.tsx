"use client"

/**
 * Calendario mensual interactivo — la SUPERFICIE de pedido de vacaciones (v3).
 *
 * Grilla lun→dom SIN columna de miembro, navegable SOLO por los meses
 * habilitados (ENABLED_MONTHS, salteando los excluidos por completo). Las
 * vacaciones existentes de la célula se pintan como bandas full-width (una
 * por bloque, apiladas por lane) con el color del estado derivado y el nombre
 * del miembro; los feriados llevan un punto. Cada lunes alterna su semana en
 * el set seleccionado (el wrapper dueño del estado pasa selectedMondays +
 * onToggleMonday como props controladas). Cuando atMax (semanas pedidas + ya
 * usadas >= max), los lunes no elegidos se deshabilitan.
 *
 * Cliente puro: SOLO recibe datos serializables. Los íconos viven acá dentro
 * (nunca se pasan componentes a través de la frontera Server→Client).
 */
import { useMemo, useState } from "react"
import { ChevronLeftIcon, ChevronRightIcon, InfoIcon } from "lucide-react"

import {
  ENABLED_MONTHS,
  mondayOf,
  planVacationBlock,
  shortDate,
  type VacationDerivedStatus,
} from "@/lib/domain/vacations"
import { addDays, todayISO } from "@/lib/domain/date"
import type { VacationRequest } from "@/lib/services/vacations"
import { cn } from "@/lib/utils"

const WEEKDAYS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]

/** Color de banda por estado derivado (paleta semántica ok-*). */
const STATUS_BAND: Record<Exclude<VacationDerivedStatus, "cancelled">, { bar: string; dot: string }> = {
  approved: { bar: "border-ok-green/40 bg-ok-green/15 text-ok-green", dot: "bg-ok-green" },
  pending: { bar: "border-dashed border-ok-amber/50 bg-ok-amber/15 text-ok-amber", dot: "bg-ok-amber" },
  rejected: { bar: "border-ok-red/40 bg-ok-red/15 text-ok-red", dot: "bg-ok-red" },
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function monthLabel(ym: string): string {
  const [year, month] = ym.split("-").map(Number)
  return new Intl.DateTimeFormat("es-AR", { month: "long", year: "numeric" }).format(new Date(year, month - 1, 1))
}

type CalDay = {
  iso: string
  day: number
  inMonth: boolean
  isMonday: boolean
}

/** Grilla lun→dom que cubre el mes completo (incluye días de meses vecinos). */
function buildDays(ym: string): CalDay[] {
  const [year, month] = ym.split("-").map(Number)
  const firstIso = `${ym}-01`
  const lastIso = `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`
  const days: CalDay[] = []
  let cursor = mondayOf(firstIso)
  for (;;) {
    for (let i = 0; i < 7; i++) {
      const iso = addDays(cursor, i)
      days.push({ iso, day: Number(iso.slice(8, 10)), inMonth: iso.slice(0, 7) === ym, isMonday: i === 0 })
    }
    if (addDays(cursor, 6) >= lastIso) break
    cursor = addDays(cursor, 7)
  }
  return days
}

/** Una banda = un bloque de una solicitud de la célula, recortado al mes. */
type Band = {
  start: string
  end: string
  status: Exclude<VacationDerivedStatus, "cancelled">
  memberName: string
  lane: number
}

export type VacationMonthCalendarProps = {
  /** Solicitudes de la célula (los bloques se pintan como bandas). */
  cellRequests: VacationRequest[]
  /** Fechas feriadas (YYYY-MM-DD) — se marcan con un punto. */
  holidays: string[]
  /** Lunes ancla seleccionados (controlado por el wrapper). */
  selectedMondays: string[]
  onToggleMonday: (monday: string) => void
  /** true cuando selectedMondays.length + usedBlocks >= maxBlocks. */
  atMax: boolean
  /** Semanas ya pedidas (para el hint "Ya tenés N semanas pedidas"). */
  usedBlocks: number
  maxBlocks: number
}

export function VacationMonthCalendar({
  cellRequests,
  holidays,
  selectedMondays,
  onToggleMonday,
  atMax,
  usedBlocks,
  maxBlocks,
}: VacationMonthCalendarProps) {
  // Primer mes habilitado >= hoy (si hoy cae en un mes excluido, el siguiente).
  const [monthIndex, setMonthIndex] = useState(() => {
    const todayMonth = todayISO().slice(0, 7)
    const index = ENABLED_MONTHS.findIndex((month) => month >= todayMonth)
    return index === -1 ? ENABLED_MONTHS.length - 1 : index
  })

  const ym = ENABLED_MONTHS[monthIndex]
  const days = useMemo(() => buildDays(ym), [ym])
  const holidaysSet = useMemo(() => new Set(holidays), [holidays])
  const selectedSet = useMemo(() => new Set(selectedMondays), [selectedMondays])

  /** lunes ancla seleccionado → inicio corregido por feriado (si hubo). */
  const corrections = useMemo(() => {
    const map = new Map<string, string>()
    for (const monday of selectedMondays) {
      const plan = planVacationBlock(monday, holidaysSet)
      if (plan.correction) map.set(monday, plan.startDate)
    }
    return map
  }, [selectedMondays, holidaysSet])

  /** Días que caen dentro de una semana seleccionada (bloque real corregido). */
  const weekOfDay = useMemo(() => {
    const selectedRange = new Map<string, { monday: string; corrected: boolean }>()
    for (const monday of selectedMondays) {
      const plan = planVacationBlock(monday, holidaysSet)
      let cursor = plan.startDate
      while (cursor <= plan.endDate) {
        selectedRange.set(cursor, { monday, corrected: Boolean(plan.correction) })
        cursor = addDays(cursor, 1)
      }
    }
    return selectedRange
  }, [selectedMondays, holidaysSet])

  const monthStart = `${ym}-01`
  const monthEnd = days[days.length - 1].iso
  const bands = useMemo<Band[]>(() => {
    const visible: Band[] = []
    for (const request of cellRequests) {
      if (request.status === "cancelled") continue
      for (const block of request.blocks) {
        const start = block.startDate < monthStart ? monthStart : block.startDate
        const end = block.endDate > monthEnd ? monthEnd : block.endDate
        if (start > end) continue
        visible.push({ start, end, status: request.status, memberName: request.memberName ?? "Miembro", lane: 0 })
      }
    }
    visible.sort((a, b) => a.start.localeCompare(b.start) || a.end.localeCompare(b.end))
    const lanes: Band[][] = []
    for (const band of visible) {
      const laneIndex = lanes.findIndex((lane) => lane[lane.length - 1].end < band.start)
      if (laneIndex === -1) {
        band.lane = lanes.length
        lanes.push([band])
      } else {
        band.lane = laneIndex
        lanes[laneIndex].push(band)
      }
    }
    return visible
  }, [cellRequests, monthStart, monthEnd])

  const dayIndexByIso = useMemo(() => {
    const map = new Map<string, number>()
    days.forEach((day, index) => map.set(day.iso, index))
    return map
  }, [days])

  const totalDays = days.length
  const correctionNotes = [...corrections.entries()].map(([monday, start]) => ({ monday, start }))

  function toggle(monday: string) {
    if (atMax && !selectedSet.has(monday)) return
    onToggleMonday(monday)
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base font-semibold text-foreground capitalize">{monthLabel(ym)}</p>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setMonthIndex((index) => Math.max(0, index - 1))}
            disabled={monthIndex === 0}
            aria-label="Mes anterior habilitado"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronLeftIcon className="size-4" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setMonthIndex((index) => Math.min(ENABLED_MONTHS.length - 1, index + 1))}
            disabled={monthIndex === ENABLED_MONTHS.length - 1}
            aria-label="Mes siguiente habilitado"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRightIcon className="size-4" aria-hidden />
          </button>
        </div>
      </div>

      {usedBlocks > 0 ? (
        <p className="text-xs text-muted-foreground">
          Ya tenés {usedBlocks} {usedBlocks === 1 ? "semana pedida" : "semanas pedidas"} (máximo {maxBlocks} en total).
        </p>
      ) : null}

      <div className="overflow-hidden rounded-xl ring-1 ring-foreground/5">
        <div className="grid grid-cols-7 border-b border-foreground/5 bg-muted/30">
          {WEEKDAYS.map((weekday) => (
            <div key={weekday} className="px-1 py-1.5 text-center text-[11px] font-semibold tracking-wide text-muted-foreground uppercase">
              {weekday}
            </div>
          ))}
        </div>

        <div className="relative">
          <div role="grid" aria-label="Calendario de semanas de vacaciones" className="grid grid-cols-7">
            {days.map((day) => {
              const selectedWeek = weekOfDay.get(day.iso)
              const isSelectedMonday = day.isMonday && selectedSet.has(day.iso)
              const isHoliday = holidaysSet.has(day.iso)
              const isDisabledMonday = day.isMonday && day.inMonth && atMax && !selectedSet.has(day.iso)
              const clickable = day.isMonday && day.inMonth

              return (
                <button
                  key={day.iso}
                  type="button"
                  role="gridcell"
                  aria-label={
                    day.isMonday
                      ? selectedSet.has(day.iso)
                        ? `Quitar la semana del ${shortDate(day.iso)}`
                        : `Elegir la semana del ${shortDate(day.iso)}`
                      : shortDate(day.iso)
                  }
                  aria-disabled={!clickable || isDisabledMonday}
                  disabled={!clickable || isDisabledMonday}
                  onClick={() => clickable && toggle(day.iso)}
                  className={cn(
                    "relative flex min-h-24 flex-col items-center pt-2 pb-1.5 ring-inset focus-visible:ring-2 focus-visible:ring-ring/50",
                    day.isMonday && "cursor-pointer",
                    !day.inMonth && "opacity-40",
                    isDisabledMonday && "cursor-not-allowed",
                  )}
                >
                  <span
                    className={cn(
                      "flex size-7 items-center justify-center rounded-full text-sm tabular-nums transition-colors",
                      selectedWeek
                        ? selectedWeek.corrected
                          ? "bg-ok-amber font-semibold text-white"
                          : "bg-ok-green font-semibold text-white"
                        : day.isMonday
                          ? "font-medium text-foreground"
                          : "text-muted-foreground",
                    )}
                  >
                    {day.day}
                  </span>
                  {isHoliday ? (
                    <span className="absolute top-0.5 right-1 size-1.5 rounded-full bg-ok-red/80" aria-hidden />
                  ) : null}
                  {isSelectedMonday ? (
                    <span
                      className={cn("mt-1 h-1 w-1 rounded-full", corrections.has(day.iso) ? "bg-ok-amber" : "bg-ok-green")}
                      aria-hidden
                    />
                  ) : null}
                </button>
              )
            })}
          </div>

          {/* Bandas de las vacaciones de la célula (capa decorativa, no captura clicks). */}
          <div className="pointer-events-none absolute inset-0" aria-hidden>
            {bands.map((band, index) => {
              const startIndex = dayIndexByIso.get(band.start)
              const endIndex = dayIndexByIso.get(band.end)
              if (startIndex === undefined || endIndex === undefined) return null
              const meta = STATUS_BAND[band.status]
              return (
                <div
                  key={`${band.start}-${band.end}-${band.memberName}-${index}`}
                  title={`${band.memberName} — ${shortDate(band.start)} → ${shortDate(band.end)}`}
                  className={cn(
                    "absolute flex h-[18px] items-center overflow-hidden rounded-md border px-1 text-[10px] font-medium whitespace-nowrap",
                    meta.bar,
                  )}
                  style={{
                    left: `${(startIndex / totalDays) * 100}%`,
                    width: `${((endIndex - startIndex + 1) / totalDays) * 100}%`,
                    top: `${2.25 + band.lane * 1.4}rem`,
                  }}
                >
                  <span className="mr-1 inline-block size-1.5 shrink-0 rounded-full bg-current" aria-hidden />
                  <span className="truncate">{band.memberName}</span>
                </div>
              )
            })}
          </div>
        </div>
      </div>

      {correctionNotes.length > 0 ? (
        <ul className="space-y-1">
          {correctionNotes.map((note) => (
            <li key={note.monday} className="flex items-start gap-1.5 text-xs text-ok-amber">
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                El lunes {shortDate(note.monday)} es feriado: el bloque arranca el {shortDate(note.start)}.
              </span>
            </li>
          ))}
        </ul>
      ) : null}

      <ul className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-muted-foreground">
        <li className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-ok-green" aria-hidden />
          Aprobada
        </li>
        <li className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-ok-amber" aria-hidden />
          En revisión
        </li>
        <li className="flex items-center gap-1.5">
          <span className="size-2 rounded-full bg-ok-red" aria-hidden />
          Rechazada
        </li>
        <li className="flex items-center gap-1.5">
          <span className="size-1.5 rounded-full bg-ok-red/80" aria-hidden />
          Feriado
        </li>
      </ul>
    </div>
  )
}
