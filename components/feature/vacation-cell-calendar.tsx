"use client"

/**
 * Calendario de vacaciones de la célula (VR-8): reutiliza LeaveTimeline
 * mapeando las solicitudes a entradas tipo time-off y pintando cada barra
 * por estado de aprobación (barMeta). Solo ve SU célula (el server page ya
 * filtra); acá no hay datos de otras células.
 */
import { useMemo } from "react"

import { LeaveTimeline } from "@/components/feature/leave-timeline"
import { VACATION_STATUS_META } from "@/components/feature/vacation-status"
import type { VacationRequest } from "@/lib/services/vacations"
import type { Member, TimeOffEntry } from "@/lib/domain"
import type { VacationDerivedStatus } from "@/lib/domain/vacations"

function toEntry(request: VacationRequest): TimeOffEntry {
  return {
    id: request.id,
    memberId: request.memberId,
    startDate: request.startDate,
    endDate: request.endDate,
    type: "vacation",
    status: request.status === "pending" ? "pending" : "approved",
    createdAt: request.createdAt,
  }
}

export type VacationCellCalendarProps = {
  /** Solicitudes de la célula (activas; las canceladas se ocultan). */
  requests: VacationRequest[]
  /** Miembros de la célula en forma Member (para las filas del timeline). */
  members: Member[]
}

export function VacationCellCalendar({ requests, members }: VacationCellCalendarProps) {
  const entries = useMemo(
    () => requests.filter((request) => request.status !== "cancelled").map(toEntry),
    [requests],
  )

  return (
    <LeaveTimeline
      entries={entries}
      members={members}
      hideLegend
      barMeta={(entry) => {
        const source = requests.find((request) => request.id === entry.id)
        const status: VacationDerivedStatus = source?.status ?? "pending"
        const meta = VACATION_STATUS_META[status]
        return { label: "Vacaciones", bar: meta.bar, dot: meta.dot }
      }}
    />
  )
}