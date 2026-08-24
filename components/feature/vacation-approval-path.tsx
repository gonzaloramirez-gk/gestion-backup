"use client"

/**
 * Stepper visual de la doble aprobación (VR-7): "Supervisor → PM → Aprobado".
 * Muestra en qué va cada columna (approved / rejected / pending) y el estado
 * final derivado (D3). Se usa en la lista de pedidos de la persona y donde se
 * muestra el estado de UN pedido.
 */
import { CheckIcon, XIcon } from "lucide-react"

import type { VacationDerivedStatus } from "@/lib/domain/vacations"
import { cn } from "@/lib/utils"

type StageState = "approved" | "rejected" | "pending"

function stageClasses(state: StageState): { circle: string; label: string } {
  switch (state) {
    case "approved":
      return { circle: "bg-ok-green text-white", label: "text-foreground" }
    case "rejected":
      return { circle: "bg-ok-red text-white", label: "text-ok-red" }
    default:
      return { circle: "bg-foreground/15 text-muted-foreground", label: "text-muted-foreground" }
  }
}

function StageNode({ label, state }: { label: string; state: StageState }) {
  const classes = stageClasses(state)
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded-full",
          classes.circle,
        )}
        aria-hidden
      >
        {state === "approved" ? (
          <CheckIcon className="size-2.5" strokeWidth={3} />
        ) : state === "rejected" ? (
          <XIcon className="size-2.5" strokeWidth={3} />
        ) : null}
      </span>
      <span className={cn("truncate text-xs font-medium", classes.label)}>{label}</span>
    </span>
  )
}

export type VacationApprovalPathProps = {
  statusSupervisor: "pending" | "approved" | "rejected"
  statusPm: "pending" | "approved" | "rejected"
  /** Estado derivado del pedido (cancelled / rejected / approved / pending). */
  status: VacationDerivedStatus
}

export function VacationApprovalPath({ statusSupervisor, statusPm, status }: VacationApprovalPathProps) {
  const finalState: StageState = status === "approved" ? "approved" : status === "rejected" ? "rejected" : "pending"
  const finalLabel = status === "cancelled" ? "Cancelado" : status === "approved" ? "Aprobado" : status === "rejected" ? "Rechazado" : "En revisión"

  return (
    <div className="flex flex-wrap items-center gap-x-1 gap-y-1 text-xs text-muted-foreground">
      <StageNode label="Supervisor" state={statusSupervisor} />
      <span className="text-foreground/20" aria-hidden>
        →
      </span>
      <StageNode label="PM" state={statusPm} />
      <span className="text-foreground/20" aria-hidden>
        →
      </span>
      <StageNode label={finalLabel} state={finalState} />
    </div>
  )
}
