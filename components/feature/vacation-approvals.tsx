"use client"

/**
 * Aprobaciones de la célula (VR-7): el primer supervisor que aprueba cuenta —
 * los demás ven el estado ya decidido (no-op). Cada pedido muestra en qué van
 * las dos aprobaciones (supervisor + PM) para que el supervisor sepa si falta
 * la PM.
 *
 * layout="pending" (default): SOLO los pendientes en lista vertical (el PM
 * drilldown usa variant="pm" + pending). layout="all" (supervisor, /vacations):
 * TODAS las solicitudes (pendientes + decididas) en grilla de 2 columnas, con
 * badge de estado, motivo de rechazo y los controles de aprobación SOLO para
 * lo que sigue pendiente del supervisor. ADEMÁS, en pending/approved, el
 * supervisor puede EDITAR o CANCELAR el pedido (la persona ya no — los cambios
 * los hace el supervisor, decisión con la PM): editar resetea ambas
 * aprobaciones a pending (re-aprobación); cancelar libera las semanas.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { CheckIcon, Loader2Icon, PencilIcon, XCircleIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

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
import { Input } from "@/components/ui/input"
import { VacationApprovalPath } from "@/components/feature/vacation-approval-path"
import { VacationStatusBadge } from "@/components/feature/vacation-status"
import {
  approveVacationAction,
  approveVacationPmAction,
  cancelVacationSupervisorAction,
  editVacationSupervisorAction,
  rejectVacationAction,
  rejectVacationPmAction,
} from "@/lib/actions/vacations"
import type { VacationRequest } from "@/lib/services/vacations"

function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

/** Prioridad de orden en layout="all": pending → approved → rejected → cancelled. */
const STATUS_PRIORITY: Record<VacationRequest["status"], number> = {
  pending: 0,
  approved: 1,
  rejected: 2,
  cancelled: 3,
}

export type VacationApprovalsProps = {
  /** Solicitudes de la célula (se muestran pending + decididas para contexto). */
  requests: VacationRequest[]
  /** 'supervisor' aprueba la columna del supervisor; 'pm' la del PM. */
  variant?: "supervisor" | "pm"
  /** 'pending': solo pendientes (lista vertical); 'all': grilla completa. */
  layout?: "pending" | "all"
}

export function VacationApprovals({ requests, variant = "supervisor", layout = "pending" }: VacationApprovalsProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [reasonByRequest, setReasonByRequest] = useState<Record<string, string>>({})
  const [editOpenByRequest, setEditOpenByRequest] = useState<Record<string, boolean>>({})
  const [datesByRequest, setDatesByRequest] = useState<Record<string, string[]>>({})
  const [editErrorByRequest, setEditErrorByRequest] = useState<Record<string, string>>({})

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

  /** Abre el diálogo de edición e inicializa las fechas del pedido (lazy). */
  function openEdit(request: VacationRequest) {
    setDatesByRequest((prev) => {
      if (prev[request.id]) return prev
      return { ...prev, [request.id]: request.blocks.map((block) => block.startDate) }
    })
    setEditErrorByRequest((prev) => ({ ...prev, [request.id]: "" }))
    setEditOpenByRequest((prev) => ({ ...prev, [request.id]: true }))
  }

  function closeEdit(requestId: string) {
    setEditOpenByRequest((prev) => ({ ...prev, [requestId]: false }))
  }

  function cancelSupervisor(request: VacationRequest) {
    startTransition(async () => {
      const result = await cancelVacationSupervisorAction(request.id)
      if (result.ok) {
        toast.success("Solicitud cancelada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  function saveEdit(request: VacationRequest) {
    const dates = datesByRequest[request.id] ?? request.blocks.map((block) => block.startDate)
    startTransition(async () => {
      const result = await editVacationSupervisorAction(request.id, dates.map((startDate) => ({ startDate })))
      if (result.ok) {
        toast.success("Solicitud actualizada — vuelve a quedar en revisión.")
        closeEdit(request.id)
        // Limpia el cache local: la próxima apertura muestra los bloques nuevos.
        setDatesByRequest((prev) => {
          const next = { ...prev }
          delete next[request.id]
          return next
        })
        router.refresh()
      } else {
        setEditErrorByRequest((prev) => ({ ...prev, [request.id]: result.error }))
        toast.error(result.error)
      }
    })
  }

  // Grilla completa (solo vista supervisor): TODAS las solicitudes, ordenadas
  // por estado (pendientes primero) y luego por fecha de creación descendente.
  if (layout === "all") {
    const sorted = [...requests].sort((a, b) => {
      const byPriority = STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status]
      if (byPriority !== 0) return byPriority
      return b.createdAt.localeCompare(a.createdAt)
    })

    if (sorted.length === 0) {
      return (
        <p className="px-3 py-6 text-center text-sm text-muted-foreground">
          No hay solicitudes en tu célula.
        </p>
      )
    }

    return (
      <div className="grid gap-3 sm:grid-cols-2">
        {sorted.map((request) => {
          // El supervisor decide SOLO lo que sigue pendiente de su columna.
          const actionable =
            request.status === "pending" && !request.cancelledAt && request.statusSupervisor === "pending"
          // El supervisor edita/cancela pedidos vivos (no rechazados ni cancelados).
          const manageable = request.status === "pending" || request.status === "approved"
          return (
            <article key={request.id} className="rounded-xl ring-1 ring-foreground/5 p-3">
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-semibold text-foreground">{request.memberName ?? "Miembro eliminado"}</p>
                <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {request.blocks.length} {request.blocks.length === 1 ? "bloque" : "bloques"}
                </span>
                <VacationStatusBadge status={request.status} className="ml-auto shrink-0" />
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
              <div className="mt-1 text-xs text-muted-foreground">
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

              {actionable ? (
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
              ) : null}

              {manageable ? (
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <AlertDialog
                    open={!!editOpenByRequest[request.id]}
                    onOpenChange={(open) => (open ? openEdit(request) : closeEdit(request.id))}
                  >
                    <AlertDialogTrigger
                      render={
                        <Button type="button" variant="outline" size="sm" className="cursor-pointer gap-1.5">
                          <PencilIcon className="size-3.5" aria-hidden />
                          Editar
                        </Button>
                      }
                    />
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>Editar fechas</AlertDialogTitle>
                        <AlertDialogDescription>
                          Cambiá el lunes de cada semana. La solicitud vuelve a quedar en revisión (la PM debe
                          re-aprobar). El pedido conserva la misma cantidad de semanas; para cambiar la cantidad,
                          cancelá y pedí que se cree una nueva.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <div className="space-y-2.5">
                        {(datesByRequest[request.id] ?? request.blocks.map((block) => block.startDate)).map(
                          (date, index) => (
                            <label
                              key={index}
                              className="flex items-center justify-between gap-3 text-xs font-medium text-foreground"
                            >
                              Semana {index + 1}
                              <Input
                                type="date"
                                value={date}
                                onChange={(event) =>
                                  setDatesByRequest((prev) => {
                                    const current = prev[request.id] ?? request.blocks.map((block) => block.startDate)
                                    const next = [...current]
                                    next[index] = event.target.value
                                    return { ...prev, [request.id]: next }
                                  })
                                }
                                className="h-8 w-44 text-xs"
                                aria-label={`Lunes de la semana ${index + 1}`}
                              />
                            </label>
                          ),
                        )}
                        <p className="text-xs text-muted-foreground">
                          Elegí el lunes de cada semana: el bloque son 7 días (lun→dom). Si el lunes es feriado, se
                          corre solo. Si un lunes cae dentro de la semana anterior, el bloque continúa automáticamente
                          al día siguiente.
                        </p>
                        {editErrorByRequest[request.id] ? (
                          <p className="rounded-lg bg-ok-red/10 px-2.5 py-1.5 text-xs text-ok-red" role="alert">
                            {editErrorByRequest[request.id]}
                          </p>
                        ) : null}
                      </div>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Volver</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => saveEdit(request)}
                          disabled={isPending}
                          className="cursor-pointer gap-1.5"
                        >
                          {isPending ? (
                            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                          ) : null}
                          Guardar
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>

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
                          Se cancelan las semanas{" "}
                          {request.blocks.map((block, index) => (
                            <span key={block.startDate}>
                              {index > 0 ? " y " : ""}
                              del {formatShort(block.startDate)} al {formatShort(block.endDate)}
                            </span>
                          ))}
                          . Libera las semanas para el resto de la célula.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Volver</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => cancelSupervisor(request)}
                          disabled={isPending}
                          className="cursor-pointer gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                          {isPending ? (
                            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                          ) : null}
                          Cancelar solicitud
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                </div>
              ) : null}
            </article>
          )
        })}
      </div>
    )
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
          <div className="mt-1 text-xs text-muted-foreground">
            <VacationApprovalPath
              statusSupervisor={request.statusSupervisor}
              statusPm={request.statusPm}
              status={request.status}
            />
          </div>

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