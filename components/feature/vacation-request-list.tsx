"use client"

/**
 * Mis solicitudes de vacaciones (VR-9, VR-10): estado derivado, motivo de
 * rechazo en pantalla, edición (D10 — re-aprobación) y cancelación con guard
 * de 30 días (todayISO/addDays ART, nunca new Date local).
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, PencilIcon, XCircleIcon } from "lucide-react"
import { toast } from "sonner"

import { VacationStatusBadge } from "@/components/feature/vacation-status"
import { VacationRequestForm } from "@/components/feature/vacation-request-form"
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { cancelVacationAction } from "@/lib/actions/vacations"
import type { VacationRequest } from "@/lib/services/vacations"
import { canEditOrCancel } from "@/lib/domain/vacations"
import { todayISO } from "@/lib/domain/date"

function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

function subStatusLabel(request: VacationRequest): string {
  if (request.status === "cancelled") return "Pedido cancelado"
  const sup = request.statusSupervisor === "approved" ? "supervisor aprobó" : request.statusSupervisor === "rejected" ? "rechazado por supervisor" : "supervisor pendiente"
  const pm = request.statusPm === "approved" ? "PM aprobó" : request.statusPm === "rejected" ? "rechazado por PM" : "PM pendiente"
  return `${sup} · ${pm}`
}

export type VacationRequestListProps = {
  requests: VacationRequest[]
  memberName: string
  config: { seniorityYears: number; maxBlocks: number }
  holidays: string[]
  cellRanges: Array<{ start: string; end: string }>
}

export function VacationRequestList({ requests, memberName, config, holidays, cellRanges }: VacationRequestListProps) {
  const router = useRouter()
  const [cancellingId, setCancellingId] = useState<string | null>(null)
  const [isPending, startTransition] = useTransition()
  const today = todayISO()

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
    return <p className="px-3 py-6 text-center text-sm text-muted-foreground">Todavía no pediste vacaciones.</p>
  }

  return (
    <ul className="divide-y divide-foreground/5">
      {requests.map((request) => {
        const editable = canEditOrCancel(today, request.startDate)
        const canMutate = editable && request.status !== "cancelled"
        return (
          <li key={request.id} className="px-2 py-3 sm:px-3">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-semibold text-foreground">
                {formatShort(request.startDate)} → {formatShort(request.endDate)}
              </p>
              <VacationStatusBadge status={request.status} />
              <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-[11px] text-muted-foreground">
                {request.blocks} {request.blocks === 1 ? "bloque" : "bloques"}
              </span>
            </div>
            <p className="mt-1 text-xs text-muted-foreground">{subStatusLabel(request)}</p>

            {request.status === "rejected" && request.rejectionReason ? (
              <p className="mt-1.5 rounded-lg bg-red-500/10 px-2.5 py-1.5 text-xs text-red-700 dark:text-red-300">
                Motivo del rechazo: {request.rejectionReason}
              </p>
            ) : null}

            {!editable ? (
              <p className="mt-1.5 text-xs text-amber-700 dark:text-amber-300">
                Solo podés editar o cancelar con al menos 30 días de anticipación.
              </p>
            ) : null}

            {canMutate ? (
              <div className="mt-2 flex flex-wrap gap-1.5">
                <Dialog>
                  <DialogTrigger
                    render={
                      <Button type="button" variant="outline" size="sm" className="cursor-pointer gap-1.5">
                        <PencilIcon className="size-3.5" aria-hidden />
                        Editar
                      </Button>
                    }
                  />
                  <DialogContent className="sm:max-w-2xl">
                    <DialogHeader>
                      <DialogTitle>Editar solicitud</DialogTitle>
                      <DialogDescription>
                        Al editar, el pedido vuelve a quedar en revisión (re-aprobación de supervisor y PM).
                      </DialogDescription>
                    </DialogHeader>
                    <VacationRequestForm
                      mode="edit"
                      requestId={request.id}
                      memberId={request.memberId}
                      memberName={memberName}
                      cellName={request.celula}
                      config={config}
                      holidays={holidays}
                      cellRanges={cellRanges}
                      initialStartDate={request.startDate}
                      initialBlocks={request.blocks}
                    />
                  </DialogContent>
                </Dialog>

                <AlertDialog>
                  <AlertDialogTrigger
                    render={
                      <Button type="button" variant="ghost" size="sm" className="cursor-pointer gap-1.5 text-destructive">
                        <XCircleIcon className="size-3.5" aria-hidden />
                        Cancelar
                      </Button>
                    }
                  />
                  <AlertDialogContent>
                    <AlertDialogHeader>
                      <AlertDialogTitle>¿Cancelar la solicitud?</AlertDialogTitle>
                      <AlertDialogDescription>
                        Se cancela el pedido del {formatShort(request.startDate)} al {formatShort(request.endDate)}. Esta
                        acción libera el bloque para el resto de la célula.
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