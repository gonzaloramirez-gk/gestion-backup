"use client"

/**
 * Mis solicitudes de vacaciones — vista de CONSULTA (estado derivado, motivo
 * de rechazo, camino de aprobación). Puro HISTORIAL: la persona ya no edita
 * ni cancela (decisión con la PM) — los cambios los hace el supervisor desde
 * /vacations (vacation-approvals).
 */
import { LuggageIcon } from "lucide-react"

import { VacationApprovalPath } from "@/components/feature/vacation-approval-path"
import { VacationStatusBadge } from "@/components/feature/vacation-status"
import type { VacationRequest } from "@/lib/services/vacations"

function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

export type VacationRequestListProps = {
  requests: VacationRequest[]
}

export function VacationRequestList({ requests }: VacationRequestListProps) {
  if (requests.length === 0) {
    return (
      <div className="flex flex-col items-center gap-2 rounded-xl bg-muted/40 px-4 py-8 text-center">
        <span className="flex size-10 items-center justify-center rounded-full bg-foreground/5 text-muted-foreground/60">
          <LuggageIcon className="size-5" aria-hidden />
        </span>
        <p className="text-sm font-medium text-foreground">Todavía no pediste vacaciones.</p>
        <p className="text-xs text-muted-foreground">Elegí tus semanas arriba y enviá tu primer pedido.</p>
      </div>
    )
  }

  return (
    <ul className="divide-y divide-foreground/5">
      {requests.map((request) => (
        <li key={request.id} className="px-1 py-3.5 first:pt-0 last:pb-0">
          <div className="flex items-start justify-between gap-3">
            <div className="min-w-0">
              <ul className="space-y-1">
                {request.blocks.map((block, index) => (
                  <li key={block.startDate} className="text-sm font-semibold text-foreground">
                    {request.blocks.length > 1 ? `Semana ${index + 1}: ` : ""}
                    <span className="font-normal text-muted-foreground">
                      {formatShort(block.startDate)} → {formatShort(block.endDate)}
                    </span>
                  </li>
                ))}
              </ul>
              <div className="mt-2">
                <VacationApprovalPath
                  statusSupervisor={request.statusSupervisor}
                  statusPm={request.statusPm}
                  status={request.status}
                />
              </div>

              {request.status === "rejected" && request.rejectionReason ? (
                <p className="mt-2 rounded-lg bg-ok-red/10 px-2.5 py-1.5 text-xs text-ok-red">
                  Motivo del rechazo: {request.rejectionReason}
                </p>
              ) : null}
            </div>

            <VacationStatusBadge status={request.status} className="shrink-0" />
          </div>
        </li>
      ))}
    </ul>
  )
}