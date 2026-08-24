"use client"

/**
 * Mis solicitudes de vacaciones — vista de CONSULTA (estado derivado, motivo
 * de rechazo, camino de aprobación) + CANCELAR con confirmación. La EDICIÓN
 * se hace sobre el calendario (planner): acá no hay editor aparte (feedback
 * de UX). Guard de 30 días PER-BLOQUE: cancelar exige TODOS los bloques ≥ 30
 * días out (todayISO/addDays ART) — el botón queda deshabilitado si no.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, LuggageIcon, XCircleIcon } from "lucide-react"
import { toast } from "sonner"

import { VacationApprovalPath } from "@/components/feature/vacation-approval-path"
import { VacationStatusBadge } from "@/components/feature/vacation-status"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { cancelVacationAction } from "@/lib/actions/vacations"
import type { VacationRequest } from "@/lib/services/vacations"
import { canEditOrCancel } from "@/lib/domain/vacations"

function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

export type VacationRequestListProps = {
  requests: VacationRequest[]
  /** Fecha de hoy provista por el server (guard de 30 días). */
  today: string
}

export function VacationRequestList({ requests, today }: VacationRequestListProps) {
  const router = useRouter()
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()

  function cancel(requestId: string) {
    setCancellingId(requestId)
    startTransition(async () => {
      const result = await cancelVacationAction(requestId)
      setCancellingId(null)
      if (result.ok) {
        toast.success("Solicitud cancelada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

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
      {requests.map((request) => {
        // Guard de 30 días per-bloque: todos los bloques deben estar ≥ 30 días out.
        const editable = request.blocks.every((block) => canEditOrCancel(today, block.startDate))
        const notCancelled = request.status !== "cancelled"
        return (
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

                {!editable && notCancelled ? (
                  <p className="mt-2 text-xs text-ok-amber">
                    Solo podés cancelar con al menos 30 días de anticipación a CADA bloque.
                  </p>
                ) : null}
              </div>

              <VacationStatusBadge status={request.status} className="shrink-0" />
            </div>

            {notCancelled ? (
              <div className="mt-2.5 flex flex-wrap justify-end gap-1.5">
                <AlertDialog>
                  <AlertDialogTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" disabled={!editable} className="cursor-pointer gap-1.5 text-destructive disabled:cursor-not-allowed">
                        <XCircleIcon className="size-3.5" aria-hidden />
                        Cancelar
                      </Button>
                    }
                  />
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>¿Cancelar la solicitud?</AlertDialogTitle>
                      <AlertDialogDescription>
                        Se cancelan las semanas{" "}
                        {request.blocks.map((block, index) => (
                          <span key={block.startDate}>
                            {index > 0 ? " y " : ""}
                            del {formatShort(block.startDate)} al {formatShort(block.endDate)}
                          </span>
                        ))}
                        . Esta acción libera las semanas para el resto de la célula.
                      </AlertDialogDescription>
                    </AlertDialogHeader>
                    <AlertDialogFooter>
                      <AlertDialogCancel>Volver</AlertDialogCancel>
                      <AlertDialogAction
                        onClick={() => cancel(request.id)}
                        className="cursor-pointer bg-destructive text-destructive-foreground hover:bg-destructive/90"
                      >
                        {isPending && cancellingId === request.id ? (
                          <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                        ) : (
                          "Cancelar solicitud"
                        )}
                      </AlertDialogAction>
                    </AlertDialogFooter>
                  </AlertDialogContent>
                </AlertDialog>
              </div>
            ) : null}
          </li>
        )
      })}
    </ul>
  )
}