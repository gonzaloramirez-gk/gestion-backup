"use client"

/**
 * Calendario de vacaciones de la célula (VR-8): reutiliza LeaveTimeline
 * mapeando CADA BLOQUE de cada solicitud a una entrada tipo time-off (un
 * pedido multi-bloque pinta N barras) y coloreando por estado de aprobación
 * (barMeta). Solo ve SU célula (el server page ya filtra).
 */
import { useMemo } from "react"

import { LeaveTimeline } from "@/components/feature/leave-timeline"
import { VACATION_STATUS_META } from "@/components/feature/vacation-status"
import type { VacationRequest } from "@/lib/services/vacations"
import type { Member, TimeOffEntry } from "@/lib/domain"
import type { VacationDerivedStatus } from "@/lib/domain/vacations"

/** Id único por bloque dentro del pedido (para el barMeta). */
function entryId(requestId: string, blockStart: string): string {
  return `${requestId}:${blockStart}`
}

export type VacationCellCalendarProps = {
  /** Solicitudes de la célula (activas; las canceladas se ocultan). */
  requests: VacationRequest[]
  /** Miembros de la célula en forma Member (para las filas del timeline). */
  members: Member[]
}

export function VacationCellCalendar({ requests, members }: VacationCellCalendarProps) {
  const { entries, statusByEntryId } = useMemo(() => {
    const entries: TimeOffEntry[] = []
    const statusByEntryId = new Map<string, VacationDerivedStatus>()
    for (const request of requests) {
      if (request.status === "cancelled") continue
      for (const block of request.blocks) {
        const id = entryId(request.id, block.startDate)
        entries.push({
          id,
          memberId: request.memberId,
          startDate: block.startDate,
          endDate: block.endDate,
          type: "vacation",
          status: request.status === "pending" ? "pending" : "approved",
          createdAt: request.createdAt,
        })
        statusByEntryId.set(id, request.status)
      }
    }
    return { entries, statusByEntryId }
  }, [requests])

  return (
    <LeaveTimeline
      entries={entries}
      members={members}
      hideLegend
      barMeta={(entry) => {
        const status = statusByEntryId.get(entry.id) ?? "pending"
        const meta = VACATION_STATUS_META[status]
        return { label: "Vacaciones", bar: meta.bar, dot: meta.dot }
      }}
    />
  )
}