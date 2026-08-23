"use client"

/**
 * Aprobaciones pendientes de la célula (VR-7): el primer supervisor que
 * aprueba cuenta — los demás ven el estado ya decidido (no-op). Cada pedido
 * muestra en qué van las dos aprobaciones (supervisor + PM) para que el
 * supervisor sepa si falta la PM.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { CheckIcon, Loader2Icon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { approveVacationAction, approveVacationPmAction, rejectVacationAction, rejectVacationPmAction } from "@/lib/actions/vacations"
import type { VacationRequest } from "@/lib/services/vacations"

function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

function stageLabel(request: VacationRequest): string {
  const sup =
    request.statusSupervisor === "approved" ? "Supervisor: aprobado" : request.statusSupervisor === "rejected" ? "Supervisor: rechazado" : "Supervisor: pendiente"
  const pm = request.statusPm === "approved" ? "PM: aprobado" : request.statusPm === "rejected" ? "PM: rechazado" : "PM: pendiente"
  return `${sup} · ${pm}`
}

export type VacationApprovalsProps = {
  /** Solicitudes de la célula (se muestran pending + decididas para contexto). */
  requests: VacationRequest[]
  /** 'supervisor' aprueba la columna del supervisor; 'pm' la del PM. */
  variant?: "supervisor" | "pm"
}

export function VacationApprovals({ requests, variant = "supervisor" }: VacationApprovalsProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [reasonByRequest, setReasonByRequest] = useState<Record<string, string>>({})

  const isPm = variant === "pm"
  const pending = requests.filter(
    (request) => request.status === "pending" && !request.cancelledAt && (isPm ? request.statusPm === "pending" : request.statusSupervisor === "pending"),
  )

  function approve(requestId: string) {
    startTransition(async () => {
      const result = isPm ? await approveVacationPmAction(requestId) : await approveVacationAction(requestId)
      if (result.ok) {
        toast.success(
          isPm
            ? "Aprobación de PM registrada."
            : "Solicitud aprobada (si la PM ya aprobó, queda aprobada del todo).",
        )
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  function reject(requestId: string) {
    const reason = reasonByRequest[requestId]?.trim() || undefined
    startTransition(async () => {
      const result = isPm ? await rejectVacationPmAction(requestId, reason) : await rejectVacationAction(requestId, reason)
      if (result.ok) {
        toast.success("Solicitud rechazada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  if (pending.length === 0) {
    return (
      <p className="px-3 py-6 text-center text-sm text-muted-foreground">
        No hay solicitudes pendientes de tu célula.
      </p>
    )
  }

  return (
    <ul className="divide-y divide-foreground/5">
      {pending.map((request) => (
        <li key={request.id} className="px-2 py-3 sm:px-3">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-semibold text-foreground">{request.memberName ?? "Miembro eliminado"}</p>
            <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-[11px] text-muted-foreground">
              {request.blocks.length} {request.blocks.length === 1 ? "bloque" : "bloques"}
            </span>
          </div>
          <ul className="mt-1 space-y-1">
            {request.blocks.map((block, index) => (
              <li key={block.startDate} className="text-sm text-muted-foreground">
                {request.blocks.length > 1 ? `Bloque ${index + 1}: ` : ""}
                <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-xs text-foreground">
                  {formatShort(block.startDate)} → {formatShort(block.endDate)}
                </span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted-foreground">{stageLabel(request)}</p>

          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <Input
              type="text"
              placeholder="Motivo del rechazo (opcional)"
              value={reasonByRequest[request.id] ?? ""}
              onChange={(event) => setReasonByRequest((prev) => ({ ...prev, [request.id]: event.target.value }))}
              className="h-8 w-full max-w-64 text-xs"
              aria-label={`Motivo de rechazo para ${request.memberName ?? "el miembro"}`}
            />
            <Button
              type="button"
              size="sm"
              className="cursor-pointer gap-1.5"
              disabled={isPending}
              onClick={() => approve(request.id)}
            >
              {isPending ? <Loader2Icon className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden /> : <CheckIcon className="size-3.5" aria-hidden />}
              Aprobar
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              className="cursor-pointer gap-1.5 text-destructive"
              disabled={isPending}
              onClick={() => reject(request.id)}
            >
              <XIcon className="size-3.5" aria-hidden />
              Rechazar
            </Button>
          </div>
        </li>
      ))}
    </ul>
  )
}