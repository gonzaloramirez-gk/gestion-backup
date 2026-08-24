"use client"

/**
 * Planner de vacaciones — wrapper cliente dueño del estado compartido.
 *
 * UN card: `vacation-month-calendar` arriba + `vacation-plan-summary` abajo,
 * y la ÚNICA fuente de verdad de la selección vive ACÁ (`selectedMondays` via
 * useState). Ambos hijos reciben props controladas.
 *
 * SOLO CREACIÓN (feedback de UX: "la edición lo más simple posible — que
 * eliminen la que tengan y pidan de nuevo"). Editar/cancelar se hace desde el
 * HISTORIAL (vacation-request-list, botón Cancelar con guard de 30 días); acá
 * no hay modo edición ni selector de pedidos.
 *
 * Cliente puro: SOLO recibe datos serializables desde el server page.
 */
import { useState } from "react"

import { VacationMonthCalendar } from "@/components/feature/vacation-month-calendar"
import { VacationPlanSummary } from "@/components/feature/vacation-plan-summary"
import type { VacationRequest } from "@/lib/services/vacations"

export type VacationPlannerProps = {
  memberId: string
  memberName: string
  cellName: string
  /** Solicitudes de la célula (bandas del calendario). */
  cellRequests: VacationRequest[]
  config: { seniorityYears: number; maxBlocks: number }
  /** Fechas feriadas (YYYY-MM-DD). */
  holidays: string[]
  /** Bloques de la célula EXCLUYENDO los propios del member (preview). */
  cellRanges: Array<{ start: string; end: string }>
  /** Semanas ya pedidas (límite acumulado). */
  usedBlocks: number
  /** Fecha de hoy provista por el server. */
  today: string
}

export function VacationPlanner({
  memberId,
  memberName,
  cellName,
  cellRequests,
  config,
  holidays,
  cellRanges,
  usedBlocks,
  today,
}: VacationPlannerProps) {
  const [selectedMondays, setSelectedMondays] = useState<string[]>([])

  const atMax = selectedMondays.length + usedBlocks >= config.maxBlocks

  function toggleMonday(monday: string) {
    setSelectedMondays((prev) =>
      prev.includes(monday)
        ? prev.filter((item) => item !== monday)
        : prev.length + usedBlocks >= config.maxBlocks
          ? prev
          : [...prev, monday].sort(),
    )
  }

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">Elegí tus semanas</p>
        <p className="text-xs text-muted-foreground">
          Cada semana son 7 días (lun→dom), empezando un lunes. Célula: {cellName}.
        </p>
      </div>

      <VacationMonthCalendar
        cellRequests={cellRequests}
        holidays={holidays}
        selectedMondays={selectedMondays}
        onToggleMonday={toggleMonday}
        atMax={atMax}
        usedBlocks={usedBlocks}
        maxBlocks={config.maxBlocks}
      />

      <VacationPlanSummary
        memberId={memberId}
        memberName={memberName}
        config={config}
        holidays={holidays}
        cellRanges={cellRanges}
        usedBlocks={usedBlocks}
        today={today}
        blocks={selectedMondays}
        onRemoveBlock={toggleMonday}
        onSubmitted={() => setSelectedMondays([])}
      />
    </div>
  )
}