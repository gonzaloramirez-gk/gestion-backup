"use client"

/**
 * Picker standalone para el DIÁLOGO DE EDICIÓN de un pedido de vacaciones
 * (v3). NO es un formulario general: requiere `requestId` + `initialBlocks`
 * (los lunes ancla del pedido a editar) — solo existe en modo edición (se
 * eliminó el prop `mode`).
 *
 * Composición limpia (principio #3): un picker chico (chips de lunes +
 * calendario compacto de las semanas del propio pedido) SIN validación, y
 * debajo `vacation-plan-summary` en modo edición que SÍ valida y envía. El
 * resumen recibe `usedBlocks` ya descontado del pedido actual (lo computa la
 * lista: usedBlocks - request.blocks.length) para que una edición nunca se
 * auto-bloquee (límite acumulado).
 */
import { useMemo, useState } from "react"
import { ChevronLeftIcon, ChevronRightIcon, XIcon } from "lucide-react"

import { VacationPlanSummary } from "@/components/feature/vacation-plan-summary"
import {
  ENABLED_MONTHS,
  planVacationBlock,
  shortDate,
} from "@/lib/domain/vacations"
import { addDays, todayISO } from "@/lib/domain/date"
import { cn } from "@/lib/utils"

export type VacationRequestFormProps = {
  requestId: string
  /** Lunes ancla del pedido a editar (se restauran desde los starts corregidos). */
  initialBlocks: string[]
  memberId: string
  memberName: string
  config: { seniorityYears: number; maxBlocks: number }
  holidays: string[]
  cellRanges: Array<{ start: string; end: string }>
  /** Semanas ya pedidas MENOS este pedido (la edición no se auto-bloquea). */
  usedBlocks: number
  /** Fecha de hoy provista por el server. */
  today: string
}

const WEEKDAYS = ["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function monthLabel(ym: string): string {
  const [year, month] = ym.split("-").map(Number)
  return new Intl.DateTimeFormat("es-AR", { month: "long", year: "numeric" }).format(new Date(year, month - 1, 1))
}

type MiniDay = {
  iso: string
  day: number
  inMonth: boolean
  isMonday: boolean
}

/** Grilla lun→dom que cubre el mes (días de meses vecinos incluidos). */
function buildMiniDays(ym: string): MiniDay[] {
  const [year, month] = ym.split("-").map(Number)
  const firstIso = `${ym}-01`
  const lastIso = `${year}-${pad2(month)}-${pad2(new Date(year, month, 0).getDate())}`
  const days: MiniDay[] = []
  let cursor = firstIso
  while (new Date(Number(cursor.slice(0, 4)), Number(cursor.slice(5, 7)) - 1, Number(cursor.slice(8, 10))).getDay() !== 1) {
    cursor = addDays(cursor, -1)
  }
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

/**
 * Calendario compacto del propio pedido: marca las semanas elegidas (bloques
 * corregidos) y deja alternar cada lunes. Sin validación — eso vive en el
 * resumen.
 */
function MiniMonthCalendar({
  selected,
  onToggle,
  atMax,
  holidaysSet,
}: {
  selected: string[]
  onToggle: (monday: string) => void
  atMax: boolean
  holidaysSet: ReadonlySet<string>
}) {
  const [monthIndex, setMonthIndex] = useState(() => {
    const firstSelected = selected.length > 0 ? selected[0] : ""
    const selectedIndex = (ENABLED_MONTHS as readonly string[]).indexOf(firstSelected.slice(0, 7))
    if (selectedIndex !== -1) return selectedIndex
    const todayMonth = todayISO().slice(0, 7)
    const next = (ENABLED_MONTHS as readonly string[]).findIndex((month) => month >= todayMonth)
    return next === -1 ? ENABLED_MONTHS.length - 1 : next
  })

  const ym = ENABLED_MONTHS[monthIndex]
  const days = useMemo(() => buildMiniDays(ym), [ym])
  const selectedSet = useMemo(() => new Set(selected), [selected])

  // Días que caen dentro de una semana elegida (bloque real corregido).
  const highlighted = useMemo(() => {
    const set = new Set<string>()
    for (const monday of selected) {
      const plan = planVacationBlock(monday, holidaysSet)
      let cursor = plan.startDate
      while (cursor <= plan.endDate) {
        set.add(cursor)
        cursor = addDays(cursor, 1)
      }
    }
    return set
  }, [selected, holidaysSet])

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between">
        <p className="text-xs font-medium text-foreground capitalize">{monthLabel(ym)}</p>
        <div className="flex items-center gap-0.5">
          <button
            type="button"
            onClick={() => setMonthIndex((index) => Math.max(0, index - 1))}
            disabled={monthIndex === 0}
            aria-label="Mes anterior habilitado"
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronLeftIcon className="size-3.5" aria-hidden />
          </button>
          <button
            type="button"
            onClick={() => setMonthIndex((index) => Math.min(ENABLED_MONTHS.length - 1, index + 1))}
            disabled={monthIndex === ENABLED_MONTHS.length - 1}
            aria-label="Mes siguiente habilitado"
            className="rounded-md p-1 text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:pointer-events-none disabled:opacity-40"
          >
            <ChevronRightIcon className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-7">
        {WEEKDAYS.map((weekday) => (
          <div key={weekday} className="px-0.5 py-1 text-center text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
            {weekday}
          </div>
        ))}
        {days.map((day) => {
          const isSelected = selectedSet.has(day.iso)
          const isHighlighted = highlighted.has(day.iso)
          const clickable = day.isMonday && day.inMonth
          const disabledMonday = clickable && atMax && !isSelected
          return (
            <button
              key={day.iso}
              type="button"
              aria-disabled={!clickable || disabledMonday}
              disabled={!clickable || disabledMonday}
              onClick={() => clickable && onToggle(day.iso)}
              aria-label={day.isMonday ? `Semana del ${shortDate(day.iso)}` : shortDate(day.iso)}
              className={cn(
                "relative flex h-8 items-center justify-center rounded-lg text-xs tabular-nums transition-colors",
                !day.inMonth && "opacity-40",
                day.isMonday && "cursor-pointer",
                isHighlighted && !isSelected && "bg-ok-green/10",
                disabledMonday && "cursor-not-allowed opacity-40",
              )}
            >
              <span
                className={cn(
                  "flex size-6 items-center justify-center rounded-full",
                  isSelected ? "bg-ok-green font-semibold text-white" : day.isMonday ? "font-medium text-foreground" : "text-muted-foreground",
                )}
              >
                {day.day}
              </span>
            </button>
          )
        })}
      </div>
    </div>
  )
}

export function VacationRequestForm({
  requestId,
  initialBlocks,
  memberId,
  memberName,
  config,
  holidays,
  cellRanges,
  usedBlocks,
  today,
}: VacationRequestFormProps) {
  const [selected, setSelected] = useState<string[]>(() =>
    [...initialBlocks].sort(),
  )

  const holidaysSet = useMemo(() => new Set(holidays), [holidays])
  const atMax = selected.length + usedBlocks >= config.maxBlocks

  function toggle(monday: string) {
    setSelected((prev) =>
      prev.includes(monday)
        ? prev.filter((item) => item !== monday)
        : prev.length + usedBlocks >= config.maxBlocks
          ? prev
          : [...prev, monday].sort(),
    )
  }

  return (
    <div className="space-y-4">
      <div>
        <p className="mb-1.5 text-xs font-medium text-muted-foreground">
          Semanas elegidas ({selected.length}/{config.maxBlocks})
        </p>
        {selected.length === 0 ? (
          <p className="rounded-lg bg-muted/40 p-3 text-xs text-muted-foreground">
            Tocá un lunes en el calendario para volver a armar tu pedido.
          </p>
        ) : (
          <ul className="flex flex-wrap gap-1.5">
            {selected.map((monday, index) => (
              <li key={monday}>
                <button
                  type="button"
                  onClick={() => toggle(monday)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full bg-foreground/5 py-1 pr-2 pl-3 text-xs font-medium text-foreground transition-colors hover:bg-foreground/10"
                  aria-label={`Quitar semana ${index + 1} (${shortDate(monday)})`}
                >
                  Semana {index + 1}: {shortDate(monday)}
                  <XIcon className="size-3" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      <MiniMonthCalendar
        selected={selected}
        onToggle={toggle}
        atMax={atMax}
        holidaysSet={holidaysSet}
      />

      <VacationPlanSummary
        memberId={memberId}
        memberName={memberName}
        config={config}
        holidays={holidays}
        cellRanges={cellRanges}
        usedBlocks={usedBlocks}
        today={today}
        blocks={selected}
        onRemoveBlock={toggle}
        requestId={requestId}
      />
    </div>
  )
}
