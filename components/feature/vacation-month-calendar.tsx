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
 * Con `readOnly` (vista supervisor /vacations) es PURE DISPLAY: las celdas se
 * renderizan como divs sin clickeo ni focus (toggle no-op), el hint de
 * "semanas pedidas" se omite y los lunes se anuncian solo con su fecha; las
 * bandas por fila, feriados, leyenda y navegación de meses se mantienen.
 *
 * Con `compact` (dialog de edición del supervisor) las celdas son bajas y las
 * bandas compactas (mismo mes navegable, misma lógica de selección). Con
 * `initialMonth` (YYYY-MM) el calendario abre en ese mes si está en
 * navMonths — el mes del primer bloque — en vez del default "primer mes
 * navegable >= hoy".
 *
 * La planificación del preview es SECUENCIAL (planVacationBlocks): si un lunes
 * ancla cae dentro del rango REAL del bloque anterior (corrido por feriado),
 * el bloque continúa al día siguiente y se avisa con una nota amber.
 *
 * Cliente puro: SOLO recibe datos serializables. Los íconos viven acá dentro
 * (nunca se pasan componentes a través de la frontera Server→Client).
 */
import { useMemo, useState } from "react"
import { ChevronLeftIcon, ChevronRightIcon, InfoIcon } from "lucide-react"

import {
  blockConflictEnd,
  ENABLED_MONTHS,
  EXCLUDED_MONTHS,
  isWeekEnabled,
  mondayOf,
  noticeBlocked,
  planVacationBlock,
  planVacationBlocks,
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

/** Segmento de banda recortado a UNA fila del calendario (7 días). */
type RowSegment = {
  key: string
  startIso: string
  endIso: string
  /** Índices absolutos en la grilla completa del mes. */
  startIndex: number
  endIndex: number
  status: Exclude<VacationDerivedStatus, "cancelled">
  memberName: string
  lane: number
}

export type VacationMonthCalendarProps = {
  /**
   * Solicitudes de la célula (los bloques se pintan como bandas). Tipo
   * estructural MÍNIMO (id/status/blocks/memberName): el calendario acepta
   * tanto VacationRequest de miembros como vacaciones de supervisores
   * mapeadas a esta forma (vista Supers de la PM).
   */
  cellRequests: Array<
    Pick<VacationRequest, "id" | "status" | "blocks" | "memberName">
  >
  /** Fechas feriadas (YYYY-MM-DD) — se marcan con un punto. */
  holidays: string[]
  /** Lunes ancla seleccionados (controlado por el wrapper). */
  selectedMondays: string[]
  /**
   * Callback de toggle — OPCIONAL: en readOnly (vista supervisor) no se pasa
   * desde el server (los handlers no cruzan la frontera Server→Client).
   */
  onToggleMonday?: (monday: string) => void
  /** true cuando selectedMondays.length + usedBlocks >= maxBlocks. */
  atMax: boolean
  /** Semanas ya pedidas (para el hint "Ya tenés N semanas pedidas"). */
  usedBlocks: number
  maxBlocks: number
  /** Modo PURE DISPLAY (vista supervisor): sin selección ni affordances. */
  readOnly?: boolean
  /** Dialog de edición del supervisor: celdas bajas y bandas compactas. */
  compact?: boolean
  /** Mes de apertura (YYYY-MM) si está en navMonths — en vez del default. */
  initialMonth?: string
}

export function VacationMonthCalendar({
  cellRequests,
  holidays,
  selectedMondays,
  onToggleMonday,
  atMax,
  usedBlocks,
  maxBlocks,
  readOnly = false,
  compact = false,
  initialMonth,
}: VacationMonthCalendarProps) {
  /**
   * Alturas de la grilla — compactas (dialog de edición del supervisor) o
   * normales — posicionan las bandas dentro de cada fila.
   */
  const ROW_HEIGHT_REM = compact ? 4 : 6
  const BAND_TOP_REM = compact ? 2.2 : 3.05
  const BAND_LANE_GAP_REM = compact ? 0.6 : 1.35

  /**
   * Meses navegables: habilitados + excluidos (nov-2026 y may-2027 aparecen
   * porque sus últimos lunes 30/11 y 31/05 terminan en un mes habilitado).
   */
  const navMonths = useMemo(() => [...ENABLED_MONTHS, ...EXCLUDED_MONTHS].sort(), [])

  // Abre en `initialMonth` (mes del primer bloque) si está en navMonths; si
  // no, en el primer mes navegable >= hoy (si hoy cae en un mes excluido, el
  // siguiente).
  const [monthIndex, setMonthIndex] = useState(() => {
    if (initialMonth && navMonths.includes(initialMonth as (typeof navMonths)[number])) {
      return navMonths.indexOf(initialMonth as (typeof navMonths)[number])
    }
    const todayMonth = todayISO().slice(0, 7)
    const index = navMonths.findIndex((month) => month >= todayMonth)
    return index === -1 ? navMonths.length - 1 : index
  })

  const ym = navMonths[monthIndex]
  // Mes excluido: TODO el mes se ve gris (solo el lunes del borde queda vivo).
  const monthExcluded = (EXCLUDED_MONTHS as readonly string[]).includes(ym)
  const days = useMemo(() => buildDays(ym), [ym])
  const holidaysSet = useMemo(() => new Set(holidays), [holidays])
  const selectedSet = useMemo(() => new Set(selectedMondays), [selectedMondays])

  /**
   * Atajo "Ver próxima" (solo lectura — vistas supervisor/PM): el bloque no
   * cancelado con el día relevante más cercano a hoy (futuro, o en curso).
   * Navega directo al mes que importa sin recorrer meses uno por uno.
   */
  const nextVacationMonth = useMemo(() => {
    if (!readOnly) return undefined
    const today = todayISO()
    let bestDay: string | undefined
    for (const request of cellRequests) {
      if (request.status === "cancelled") continue
      for (const block of request.blocks) {
        if ((block.exclEnd ?? block.endDate) < today) continue
        // En curso → hoy; futura → su inicio.
        const relevant = block.startDate > today ? block.startDate : today
        if (!bestDay || relevant < bestDay) bestDay = relevant
      }
    }
    return bestDay?.slice(0, 7)
  }, [cellRequests, readOnly])
  const showNextShortcut = Boolean(
    nextVacationMonth && navMonths.includes(nextVacationMonth as (typeof navMonths)[number]) && ym !== nextVacationMonth,
  )

  /**
   * Plan final por ancla, SECUENCIAL (planVacationBlocks): el corrimiento por
   * feriado y la continuación consecutiva se resuelven en orden — si el plan
   * de un ancla cae dentro del rango REAL del bloque anterior, arranca el día
   * después de que termina el anterior.
   */
  const plans = useMemo(() => planVacationBlocks(selectedMondays, holidaysSet), [selectedMondays, holidaysSet])

  /** lunes ancla seleccionado → inicio corregido por feriado (si hubo). */
  const corrections = useMemo(() => {
    const map = new Map<string, string>()
    plans.forEach((plan, index) => {
      if (plan.correction) map.set(selectedMondays[index], plan.startDate)
    })
    return map
  }, [plans, selectedMondays])

  /** lunes ancla seleccionado → bloque continuado tras el anterior (rango real). */
  const continuations = useMemo(() => {
    const map = new Map<string, { startDate: string; endDate: string }>()
    plans.forEach((plan, index) => {
      if (plan.continuation) map.set(selectedMondays[index], { startDate: plan.startDate, endDate: plan.endDate })
    })
    return map
  }, [plans, selectedMondays])

  /** Días que caen dentro de una semana seleccionada (rango REAL del plan final). */
  const weekOfDay = useMemo(() => {
    const selectedRange = new Map<string, { monday: string; corrected: boolean; continued: boolean }>()
    plans.forEach((plan, index) => {
      let cursor = plan.startDate
      while (cursor <= plan.endDate) {
        selectedRange.set(cursor, {
          monday: selectedMondays[index],
          corrected: Boolean(plan.correction),
          continued: Boolean(plan.continuation),
        })
        cursor = addDays(cursor, 1)
      }
    })
    return selectedRange
  }, [plans, selectedMondays])

  /**
   * Días cubiertos por vacaciones ACTIVAS de la célula (todos los miembros,
   * incluido el propio) → dueño por día para deshabilitar y explicar. Cada
   * bloque bloquea hasta su exclEnd: el corrimiento por feriado NO deshabilita
   * el lunes siguiente (regla del usuario).
   */
  const occupiedOwners = useMemo(() => {
    const byDay = new Map<string, string>()
    for (const request of cellRequests) {
      if (request.status === "cancelled") continue
      const name = request.memberName ?? "Miembro"
      for (const block of request.blocks) {
        const end = block.exclEnd ?? block.endDate
        let cursor = block.startDate
        while (cursor <= end) {
          if (!byDay.has(cursor)) byDay.set(cursor, name)
          cursor = addDays(cursor, 1)
        }
      }
    }
    return byDay
  }, [cellRequests])

  /** Quiénes ocupan la semana de un lunes (plan corregido por feriado). La
   *  ocupación se mira hasta blockConflictEnd del plan: los días prestados por
   *  el corrimiento no bloquean (salvedad — un lunes feriado sigue siendo
   *  seleccionable aunque sus días prestados toquen la semana de otro). */
  function occupiedByWeek(monday: string): string[] {
    const plan = planVacationBlock(monday, holidaysSet)
    const names = new Set<string>()
    let cursor = plan.startDate
    while (cursor <= blockConflictEnd(plan)) {
      const owner = occupiedOwners.get(cursor)
      if (owner) names.add(owner)
      cursor = addDays(cursor, 1)
    }
    return [...names]
  }

  const monthStart = `${ym}-01`
  const monthEnd = days[days.length - 1].iso

  const dayIndexByIso = useMemo(() => {
    const map = new Map<string, number>()
    days.forEach((day, index) => map.set(day.iso, index))
    return map
  }, [days])

  /**
   * Segmentos de banda por FILA: cada bloque se recorta a las filas (semanas)
   * que ocupa y las lanes se apilan DENTRO de cada fila, debajo del número de
   * día. El posicionamiento global viejo dibujaba TODAS las bandas sobre las
   * filas de arriba (tapaban los lunes y rompía el clickeo).
   */
  const rowSegments = useMemo<RowSegment[][]>(() => {
    const rowCount = Math.ceil(days.length / 7)
    const rows: RowSegment[][] = Array.from({ length: rowCount }, () => [])
    for (const request of cellRequests) {
      if (request.status === "cancelled") continue
      for (const block of request.blocks) {
        const startIso = block.startDate < monthStart ? monthStart : block.startDate
        const endIso = block.endDate > monthEnd ? monthEnd : block.endDate
        if (startIso > endIso) continue
        const startIndex = dayIndexByIso.get(startIso)
        const endIndex = dayIndexByIso.get(endIso)
        if (startIndex === undefined || endIndex === undefined) continue
        const firstRow = Math.floor(startIndex / 7)
        const lastRow = Math.floor(endIndex / 7)
        for (let row = firstRow; row <= lastRow; row++) {
          const segStart = Math.max(startIndex, row * 7)
          const segEnd = Math.min(endIndex, row * 7 + 6)
          rows[row].push({
            key: `${request.id}:${block.startDate}:${row}`,
            startIso: days[segStart].iso,
            endIso: days[segEnd].iso,
            startIndex: segStart,
            endIndex: segEnd,
            status: request.status,
            memberName: request.memberName ?? "Miembro",
            lane: 0,
          })
        }
      }
    }
    // Apilar lanes dentro de cada fila (interval packing por fila).
    for (const row of rows) {
      row.sort((a, b) => a.startIndex - b.startIndex || a.endIndex - b.endIndex)
      const lanes: RowSegment[][] = []
      for (const segment of row) {
        const laneIndex = lanes.findIndex((lane) => lane[lane.length - 1].endIndex < segment.startIndex)
        if (laneIndex === -1) {
          segment.lane = lanes.length
          lanes.push([segment])
        } else {
          segment.lane = laneIndex
          lanes[laneIndex].push(segment)
        }
      }
    }
    return rows
  }, [cellRequests, monthStart, monthEnd, dayIndexByIso, days])

  const correctionNotes = [...corrections.entries()].map(([monday, start]) => ({ monday, start }))
  const continuationNotes = [...continuations.entries()].map(([monday, range]) => ({
    monday,
    startDate: range.startDate,
    endDate: range.endDate,
  }))

  /** ¿El mes visible tiene semanas ocupadas por la célula? (para el aviso). */
  const monthOccupied = useMemo(() => {
    for (const day of occupiedOwners.keys()) {
      if (day >= monthStart && day <= monthEnd) return true
    }
    return false
  }, [occupiedOwners, monthStart, monthEnd])

  function toggle(monday: string) {
    if (readOnly) return // display puro: nunca se selecciona
    if (atMax && !selectedSet.has(monday)) return
    if (occupiedByWeek(monday).length > 0 && !selectedSet.has(monday)) return
    if (!isWeekEnabled(monday, holidaysSet) && !selectedSet.has(monday)) return
    onToggleMonday?.(monday)
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-base font-semibold text-foreground capitalize">{monthLabel(ym)}</p>
        <div className="flex items-center gap-1.5">
          {showNextShortcut ? (
            <button
              type="button"
              onClick={() => setMonthIndex(navMonths.indexOf(nextVacationMonth! as (typeof navMonths)[number]))}
              className="cursor-pointer rounded-full bg-ok-green/10 px-2.5 py-1 text-xs font-medium text-ok-green transition-colors hover:bg-ok-green/20 focus-visible:ring-2 focus-visible:ring-ring/50"
              aria-label="Ir al mes de la próxima vacación de la célula"
            >
              Ver próxima
            </button>
          ) : null}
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
            onClick={() => setMonthIndex((index) => Math.min(navMonths.length - 1, index + 1))}
            disabled={monthIndex === navMonths.length - 1}
            aria-label="Mes siguiente habilitado"
            className="rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <ChevronRightIcon className="size-4" aria-hidden />
          </button>
        </div>
      </div>

      {(!readOnly && usedBlocks > 0) || monthOccupied ? (
        <p className="text-xs text-muted-foreground">
          {!readOnly && usedBlocks > 0
            ? `Ya tenés ${usedBlocks} ${usedBlocks === 1 ? "semana pedida" : "semanas pedidas"} (máximo ${maxBlocks} en total). `
            : null}
          {monthOccupied ? "Las semanas con vacaciones de tu célula están bloqueadas." : null}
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
              const weekOccupants = day.isMonday ? occupiedByWeek(day.iso) : []
              const weekOccupied = weekOccupants.length > 0
              // Semana en mes excluido que NO toca un mes habilitado (ej. 16/11).
              const weekExcluded = day.isMonday && !isWeekEnabled(day.iso, holidaysSet)
              // Semana a menos de 30 días de antelación (regla confirmada; salvo
              // excepción de octubre: noticeWaived). MISMA función que el engine.
              const tooSoon = day.isMonday && noticeBlocked(todayISO(), day.iso)
              const isDisabledMonday =
                day.isMonday &&
                day.inMonth &&
                !selectedSet.has(day.iso) &&
                (atMax || weekOccupied || weekExcluded || tooSoon)
              // readOnly: nada es clickeable (display puro).
              const clickable = !readOnly && day.isMonday && day.inMonth && !weekExcluded
              // readOnly: celdas como divs (sin clickeo ni focus); si no,
              // botones con las affordances de siempre.
              const CellTag = readOnly ? "div" : "button"

              return (
                <CellTag
                  key={day.iso}
                  role="gridcell"
                  title={
                    weekOccupied && day.isMonday
                      ? `Semana ocupada: ${weekOccupants.join(", ")}`
                      : weekExcluded
                        ? "Semana no disponible: no toca un mes habilitado"
                        : tooSoon
                          ? "Semana no disponible: se necesitan al menos 30 días de anticipación"
                          : undefined
                  }
                  aria-label={
                    day.isMonday
                      ? readOnly
                        ? shortDate(day.iso)
                        : selectedSet.has(day.iso)
                          ? `Quitar la semana del ${shortDate(day.iso)}`
                          : weekOccupied
                            ? `Semana del ${shortDate(day.iso)} no disponible (vacaciones de ${weekOccupants.join(", ")})`
                            : weekExcluded
                              ? `Semana del ${shortDate(day.iso)} no disponible (mes excluido)`
                              : tooSoon
                                ? `Semana del ${shortDate(day.iso)} no disponible (menos de 30 días de anticipación)`
                                : `Elegir la semana del ${shortDate(day.iso)}`
                      : shortDate(day.iso)
                  }
                  aria-disabled={readOnly ? undefined : !clickable || isDisabledMonday}
                  {...(!readOnly
                    ? {
                        type: "button" as const,
                        disabled: !clickable || isDisabledMonday,
                        onClick: () => clickable && toggle(day.iso),
                        tabIndex: 0,
                      }
                    : { tabIndex: -1 })}
                  className={cn(
                    "relative flex flex-col items-center ring-inset focus-visible:ring-2 focus-visible:ring-ring/50",
                    compact ? "min-h-16 pt-1.5 pb-1" : "min-h-24 pt-2 pb-1.5",
                    !readOnly && day.isMonday && (weekOccupied || weekExcluded || tooSoon) && "cursor-not-allowed",
                    !readOnly && day.isMonday && !weekOccupied && !weekExcluded && "cursor-pointer",
                    !readOnly && day.isMonday && day.inMonth && !isDisabledMonday && "hover:bg-foreground/5",
                    !day.inMonth && "opacity-40",
                    !readOnly && isDisabledMonday && "cursor-not-allowed",
                  )}
                >
                  <span
                    className={cn(
                      "relative z-10 flex size-7 items-center justify-center rounded-full text-sm tabular-nums transition-colors",
                      selectedWeek
                        ? selectedWeek.corrected
                          ? "bg-ok-amber font-semibold text-white"
                          : "bg-ok-green font-semibold text-white"
                        : day.isMonday
                          ? weekOccupied || weekExcluded
                            ? "font-medium text-muted-foreground/40"
                            : "bg-ok-green/10 font-semibold text-foreground"
                          : monthExcluded
                            ? "text-muted-foreground/40"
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
                      className={cn(
                        "relative z-10 mt-1 h-1 w-1 rounded-full",
                        corrections.has(day.iso) || continuations.has(day.iso) ? "bg-ok-amber" : "bg-ok-green",
                      )}
                      aria-hidden
                    />
                  ) : null}
                </CellTag>
              )
            })}
          </div>

          {/* Bandas por FILA (capa decorativa, nunca captura clicks). */}
          <div className="pointer-events-none absolute inset-0" aria-hidden>
            {rowSegments.map((row, rowIndex) =>
              row.map((segment) => {
                const meta = STATUS_BAND[segment.status]
                return (
                  <div
                    key={segment.key}
                    title={`${segment.memberName} — ${shortDate(segment.startIso)} → ${shortDate(segment.endIso)}`}
                    className={cn(
                      "absolute flex h-[18px] items-center overflow-hidden rounded-md border px-1 text-[10px] font-medium whitespace-nowrap",
                      meta.bar,
                    )}
                    style={{
                      left: `${((segment.startIndex % 7) / 7) * 100}%`,
                      width: `${((segment.endIndex - segment.startIndex + 1) / 7) * 100}%`,
                      top: `${rowIndex * ROW_HEIGHT_REM + BAND_TOP_REM + segment.lane * BAND_LANE_GAP_REM}rem`,
                    }}
                  >
                    <span className="mr-1 inline-block size-1.5 shrink-0 rounded-full bg-current" aria-hidden />
                    <span className="truncate">{segment.memberName}</span>
                  </div>
                )
              }),
            )}
          </div>
        </div>
      </div>

      {correctionNotes.length > 0 || continuationNotes.length > 0 ? (
        <ul className="space-y-1">
          {correctionNotes.map((note) => (
            <li key={note.monday} className="flex items-start gap-1.5 text-xs text-ok-amber">
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                El lunes {shortDate(note.monday)} es feriado: el bloque arranca el {shortDate(note.start)}.
              </span>
            </li>
          ))}
          {continuationNotes.map((note) => (
            <li key={note.monday} className="flex items-start gap-1.5 text-xs text-ok-amber">
              <InfoIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              <span>
                El lunes {shortDate(note.monday)} cae dentro de tu semana anterior: el bloque continúa desde{" "}
                {shortDate(note.startDate)} hasta {shortDate(note.endDate)}.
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
