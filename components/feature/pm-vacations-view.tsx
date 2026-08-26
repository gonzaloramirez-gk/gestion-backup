"use client"

/**
 * Vista de vacaciones del PM (espejo de /vacations, por célula) — lee TODAS
 * las células y muestra, para la célula activa:
 *
 * 1. "Calendario de la célula": el MISMO calendario mensual que usan personas
 *    y supervisores en readOnly (bandas + feriados, sin selección), con un
 *    selector de células por píldoras arriba (default: la primera).
 * 2. "Solicitudes de la célula": TODAS las solicitudes en grilla de 2
 *    columnas con variant="pm" — el PM aprueba/rechaza SOLO su columna
 *    (statusPm); los botones Edit/Cancelar quedan en manos del supervisor.
 *
 * Cliente puro: recibe los datos ya cacheados del server (requestsByCell por
 * cellKey). Al cambiar de célula se re-renderiza con los requests de esa
 * célula; la grilla vacía ya la maneja VacationApprovals con su empty state.
 */
import { useState } from "react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { VacationApprovals } from "@/components/feature/vacation-approvals"
import { VacationMonthCalendar } from "@/components/feature/vacation-month-calendar"
import type { VacationRequest } from "@/lib/services/vacations"
import { cn } from "@/lib/utils"

export type PmVacationsViewProps = {
  /** Células del PM (agrupadas por cellKey, etiquetadas con su nombre). */
  cells: Array<{ cellKey: string; label: string }>
  /** Solicitudes por cellKey (todas las células, cacheadas en el server). */
  requestsByCell: Record<string, VacationRequest[]>
  /** Fechas feriadas (YYYY-MM-DD) para el calendario. */
  holidays: string[]
}

export function PmVacationsView({ cells, requestsByCell, holidays }: PmVacationsViewProps) {
  // Célula activa — default: la primera (el server garantiza cells no vacío).
  const [cellKey, setCellKey] = useState(cells[0]?.cellKey ?? "")
  const selectedCell = cells.find((cell) => cell.cellKey === cellKey) ?? cells[0]

  return (
    <div className="space-y-6">
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="pm-vacations-cell-calendar-heading">Calendario de la célula</AppleCardTitle>
            <AppleCardDescription>{selectedCell.label}</AppleCardDescription>
          </div>
        </AppleCardHeader>

        {/* Selector de células por píldoras (patrón Apple, como las tabs de raíl). */}
        <div role="tablist" aria-label="Células" className="flex flex-wrap gap-1.5">
          {cells.map((cell) => {
            const active = cell.cellKey === cellKey
            return (
              <button
                key={cell.cellKey}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setCellKey(cell.cellKey)}
                className={cn(
                  "cursor-pointer rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
                  active
                    ? "bg-foreground text-background"
                    : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
                )}
              >
                {cell.label}
              </button>
            )
          })}
        </div>

        <VacationMonthCalendar
          key={cellKey}
          readOnly
          cellRequests={requestsByCell[cellKey] ?? []}
          holidays={holidays}
          selectedMondays={[]}
          atMax={false}
          usedBlocks={0}
          maxBlocks={0}
        />
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="pm-vacations-approvals-heading">Solicitudes de la célula</AppleCardTitle>
            <AppleCardDescription>
              Todas las solicitudes de la célula: aprobá o cancelá las pendientes de tu columna.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        <VacationApprovals requests={requestsByCell[cellKey] ?? []} variant="pm" layout="all" />
      </AppleCard>
    </div>
  )
}
