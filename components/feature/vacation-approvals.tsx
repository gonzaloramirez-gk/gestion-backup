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
 * aprobaciones a pending (re-aprobación); cancelar libera las semanas. El
 * dialog de edición (layout="all") usa un calendario shadcn DESPLEGABLE por
 * semana (solo lunes, ventana oct-2026..ago-2027, ≥30 días) y valida EN VIVO
 * con el MISMO rules engine que el server (validateVacationRequest +
 * planVacationBlocks) más el guard de 30 días sobre las fechas nuevas — el
 * preview coincide con lo que acepta editVacationSupervisorAction.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { CalendarDaysIcon, CheckIcon, ChevronDownIcon, Loader2Icon, PencilIcon, TriangleAlertIcon, XCircleIcon, XIcon } from "lucide-react"
import { es } from "date-fns/locale"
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
import { Calendar } from "@/components/ui/calendar"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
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
import type { VacationRequest, VacationUserConfig } from "@/lib/services/vacations"
import { isoDate, todayISO } from "@/lib/domain/date"
import {
  canEditOrCancel,
  EXCLUDED_MONTHS,
  mondayOf,
  planVacationBlocks,
  shortDate,
  validateVacationRequest,
  type VacationConfig,
  type VacationIssue,
} from "@/lib/domain/vacations"
import { cn } from "@/lib/utils"

function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

/**
 * Anclas lunes de un pedido para el dialog de edición: los bloques guardan el
 * inicio REAL (corrido por feriado o continuado tras el bloque anterior), pero
 * el rules engine trabaja con ANCLAS LUNES como el flujo del usuario — mondayOf
 * recupera la ancla original en todos los casos (corrección: mondayOf(mié 10)
 * = lun 8; continuación: mondayOf(mié 17) = lun 15; normal: el propio lunes).
 */
function anchorDatesOf(request: VacationRequest): string[] {
  return request.blocks.map((block) => mondayOf(block.startDate))
}

/** Prioridad de orden en layout="all": pending → approved → rejected → cancelled. */
const STATUS_PRIORITY: Record<VacationRequest["status"], number> = {
  pending: 0,
  approved: 1,
  rejected: 2,
  cancelled: 3,
}

/**
 * Contexto de validación del dialog de edición (supervisor): espejo exacto de
 * activeCellRanges/activeBlockCount del service, pero sobre los datos en
 * memoria de la grilla — el preview coincide con lo que valida la action.
 */
function contextForRequest(requests: VacationRequest[], request: VacationRequest) {
  const cellRanges = requests
    .filter((r) => !r.cancelledAt && r.memberId !== request.memberId)
    .flatMap((r) => r.blocks.map((b) => ({ start: b.startDate, end: b.exclEnd ?? b.endDate })))
  const usedBlocks = requests
    .filter((r) => !r.cancelledAt && r.memberId === request.memberId && r.id !== request.id)
    .reduce((total, r) => total + r.blocks.length, 0)
  return { cellRanges, usedBlocks }
}

/** Issues del rules engine en el estilo pill del plan-summary (preview en vivo). */
function IssueList({ issues }: { issues: VacationIssue[] }) {
  if (issues.length === 0) return null
  return (
    <ul className="space-y-1.5">
      {issues.map((issue) => (
        <li
          key={issue.code + issue.message}
          className={cn(
            "flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-xs",
            issue.severity === "error" ? "bg-ok-red/10 text-ok-red" : "bg-ok-amber/10 text-ok-amber",
          )}
        >
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{issue.message}</span>
        </li>
      ))}
    </ul>
  )
}

/**
 * Contenido del dialog de edición del supervisor (layout="all") — SIMPLE y
 * desplegable: una fila por semana con su propio calendario shadcn en un
 * popover (solo lunes habilitados, ventana oct-2026..ago-2027, feriados
 * marcados y fechas a menos de 30 días deshabilitadas). Cada semana se puede
 * borrar (cambia la cantidad) o reasignar desde su calendario; "+ Agregar
 * semana" suma una libre hasta maxBlocks. Valida EN VIVO con el MISMO rules
 * engine que el server (validateVacationRequest + planVacationBlocks) + guard
 * de 30 días (canEditOrCancel) sobre los inicios reales planeados. Un bloque
 * sin ancla ("") queda "sin asignar" y no entra a la validación.
 */
function EditVacationDialogContent({
  request,
  requests,
  dates,
  isPending,
  editError,
  holidays,
  today,
  configsByMemberId,
  maxBlocks,
  onChangeDate,
  onRemoveBlock,
  onAddBlock,
  onSave,
}: {
  request: VacationRequest
  requests: VacationRequest[]
  dates: string[]
  isPending: boolean
  editError: string
  holidays?: string[]
  today?: string
  configsByMemberId?: Record<string, VacationUserConfig>
  maxBlocks: number
  onChangeDate: (index: number, value: string) => void
  onRemoveBlock: (index: number) => void
  onAddBlock: () => void
  onSave: () => void
}) {
  const entries = dates ?? anchorDatesOf(request)
  // Anclas asignadas (las "" quedan fuera): el engine valida SOLO estas.
  const anchors = entries.filter((entry) => entry !== "")
  const config: VacationConfig = configsByMemberId?.[request.memberId] ?? { seniorityYears: 0, maxBlocks: 2 }
  const holidaysSet = new Set(holidays ?? [])
  const { cellRanges, usedBlocks } = contextForRequest(requests, request)
  const validation = validateVacationRequest({
    blocks: anchors.map((startDate) => ({ startDate })),
    config,
    cellRanges,
    holidays: holidaysSet,
    today: today ?? todayISO(),
    usedBlocks,
  })
  const plans = planVacationBlocks(anchors, holidaysSet)
  const todayValue = today ?? todayISO()
  // Guard de 30 días por semana asignada (inicio REAL planeado) — issues
  // planos, con el mismo estilo que el resto (red de seguridad: el picker ya
  // deshabilita esas fechas).
  const noticeIssues = plans
    .map((plan, index) => ({ plan, index }))
    .filter(({ plan }) => !canEditOrCancel(todayValue, plan.startDate))
    .map(
      ({ plan, index }): VacationIssue => ({
        code: "notice-too-short",
        severity: "error",
        message: `Semana ${index + 1} (${shortDate(plan.startDate)}): debe empezar con al menos 30 días de anticipación.`,
      }),
    )
  const displayIssues = [...validation.issues, ...noticeIssues]
  const errorCount = displayIssues.filter((issue) => issue.severity === "error").length
  const canSave = errorCount === 0 && anchors.length >= 1 && !isPending
  const statusText =
    errorCount === 0 ? "Listo para guardar" : `${errorCount} ${errorCount === 1 ? "ajuste pendiente" : "ajustes pendientes"}`

  // Ventana habilitada del calendario desplegable (bordes del rules engine).
  const minDate = new Date(2026, 9, 1) // 01/10/2026
  const maxDate = new Date(2027, 7, 31) // 31/08/2027
  // Feriados como Date local (sin sesgo de TZ: se construyen por partes).
  const holidayDates = (holidays ?? []).map((iso) => {
    const [y, m, d] = iso.split("-").map(Number)
    return new Date(y, m - 1, d)
  })
  /** Día deshabilitado (true = no seleccionable): TODO excepto lunes ancla,
   *  dentro de la ventana, en mes habilitado y ≥30 días de hoy. */
  function isDayDisabled(date: Date): boolean {
    const iso = isoDate(date)
    if (iso < "2026-10-01" || iso > "2027-08-31") return true
    const month = iso.slice(0, 7)
    if ((EXCLUDED_MONTHS as readonly string[]).includes(month)) return true
    if (date.getDay() !== 1) return true // solo lunes ancla
    return !canEditOrCancel(todayValue, iso) // ≥ 30 días de anticipación
  }

  return (
    <>
      <AlertDialogHeader>
        <AlertDialogTitle>Editar vacaciones</AlertDialogTitle>
        <AlertDialogDescription>
          Elegí el lunes de cada semana con su calendario. Las fechas nuevas necesitan al menos
          30 días de anticipación.
        </AlertDialogDescription>
      </AlertDialogHeader>

      <div aria-live="polite" className="space-y-2">
        {entries.map((entry, index) => {
          const plan = entry ? plans[anchors.indexOf(entry)] : undefined
          const selected = entry
            ? (() => {
                const [y, m, d] = entry.split("-").map(Number)
                return new Date(y, m - 1, d)
              })()
            : undefined
          return (
            <div
              key={index}
              className="flex items-center gap-2 rounded-xl p-2 ring-1 ring-foreground/5"
            >
              <span className="w-16 shrink-0 text-xs font-semibold text-muted-foreground">
                Semana {index + 1}
              </span>
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      className="w-36 cursor-pointer justify-start gap-1.5"
                    >
                      <CalendarDaysIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                      <span className="truncate">{entry ? shortDate(entry) : "Elegir lunes"}</span>
                      <ChevronDownIcon className="ml-auto size-3.5 shrink-0 text-muted-foreground" aria-hidden />
                    </Button>
                  }
                />
                <PopoverContent align="start" sideOffset={6} className="w-auto p-1.5">
                  <Calendar
                    mode="single"
                    ISOWeek
                    locale={es}
                    selected={selected}
                    defaultMonth={selected ?? new Date(2026, 9, 1)}
                    onSelect={(date) => {
                      if (date) onChangeDate(index, isoDate(date))
                    }}
                    disabled={isDayDisabled}
                    startMonth={minDate}
                    endMonth={maxDate}
                    modifiers={{ holiday: holidayDates }}
                    modifiersClassNames={{ holiday: "text-ok-red font-semibold" }}
                  />
                </PopoverContent>
              </Popover>
              <div className="min-w-0 flex-1">
                {plan ? (
                  <p className="text-xs text-foreground">
                    {shortDate(plan.startDate)} → {shortDate(plan.endDate)}
                  </p>
                ) : (
                  <p className="text-xs text-ok-amber">Sin asignar</p>
                )}
                {plan?.correction ? (
                  <p className="text-xs text-ok-amber">Corre por feriado</p>
                ) : plan?.continuation ? (
                  <p className="text-xs text-ok-amber">Continúa la semana anterior</p>
                ) : null}
              </div>
              <button
                type="button"
                onClick={() => onRemoveBlock(index)}
                aria-label={`Eliminar semana ${index + 1}`}
                className="cursor-pointer rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-ok-red/10 hover:text-ok-red"
              >
                <XCircleIcon className="size-4" aria-hidden />
              </button>
            </div>
          )
        })}
        {entries.length < maxBlocks ? (
          <button
            type="button"
            onClick={onAddBlock}
            className="w-full cursor-pointer rounded-xl border border-dashed border-foreground/15 px-3 py-2 text-xs font-medium text-muted-foreground transition-colors hover:border-foreground/30 hover:text-foreground"
          >
            + Agregar semana
          </button>
        ) : null}

        {displayIssues.length > 0 ? <IssueList issues={displayIssues} /> : null}
        {editError ? (
          <p className="rounded-lg bg-ok-red/10 px-2.5 py-1.5 text-xs text-ok-red" role="alert">
            {editError}
          </p>
        ) : null}
      </div>

      <AlertDialogFooter className="items-center">
        <AlertDialogCancel>Volver</AlertDialogCancel>
        <span
          role="status"
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
            errorCount === 0 ? "bg-ok-green/10 text-ok-green" : "bg-ok-red/10 text-ok-red",
          )}
        >
          <span className={cn("size-1.5 rounded-full bg-current", errorCount > 0 && "animate-pulse")} aria-hidden />
          {statusText}
        </span>
        <AlertDialogAction onClick={onSave} disabled={!canSave} className="cursor-pointer gap-1.5">
          {isPending ? (
            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
          ) : null}
          Guardar
        </AlertDialogAction>
      </AlertDialogFooter>
    </>
  )
}

export type VacationApprovalsProps = {
  /** Solicitudes de la célula (se muestran pending + decididas para contexto). */
  requests: VacationRequest[]
  /** 'supervisor' aprueba la columna del supervisor; 'pm' la del PM. */
  variant?: "supervisor" | "pm"
  /** 'pending': solo pendientes (lista vertical); 'all': grilla completa. */
  layout?: "pending" | "all"
  /** Fechas feriadas (YYYY-MM-DD) — validación en vivo del dialog de edición. */
  holidays?: string[]
  /** Fecha de hoy provista por el server (determinista). */
  today?: string
  /** Config (maxBlocks) por memberId — validación en vivo del dialog. */
  configsByMemberId?: Record<string, VacationUserConfig>
}

export function VacationApprovals({
  requests,
  variant = "supervisor",
  layout = "pending",
  holidays,
  today,
  configsByMemberId,
}: VacationApprovalsProps) {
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
      return { ...prev, [request.id]: anchorDatesOf(request) }
    })
    setEditErrorByRequest((prev) => ({ ...prev, [request.id]: "" }))
    setEditOpenByRequest((prev) => ({ ...prev, [request.id]: true }))
  }

  function closeEdit(requestId: string) {
    setEditOpenByRequest((prev) => ({ ...prev, [requestId]: false }))
  }

  /** Cambia el lunes ancla de un bloque dentro del dialog de edición. */
  function changeDate(request: VacationRequest, index: number, value: string) {
    setDatesByRequest((prev) => {
      const current = prev[request.id] ?? anchorDatesOf(request)
      const next = [...current]
      next[index] = value
      return { ...prev, [request.id]: next }
    })
  }

  /** Borra una semana del pedido (la cantidad puede cambiar). */
  function removeBlock(request: VacationRequest, index: number) {
    const current = datesByRequest[request.id] ?? anchorDatesOf(request)
    const next = current.filter((_, i) => i !== index)
    setDatesByRequest((prev) => ({ ...prev, [request.id]: next }))
  }

  /** Agrega una semana sin asignar (tope: maxBlocks de la config del member). */
  function addBlock(request: VacationRequest) {
    const current = datesByRequest[request.id] ?? anchorDatesOf(request)
    setDatesByRequest((prev) => ({ ...prev, [request.id]: [...current, ""] }))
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
    const dates = datesByRequest[request.id] ?? anchorDatesOf(request)
    // Las semanas sin asignar ("") no se envían: la cantidad puede cambiar.
    const blocks = dates.filter((date) => date !== "").map((startDate) => ({ startDate }))
    startTransition(async () => {
      const result = await editVacationSupervisorAction(request.id, blocks)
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
          // Cada rol decide SOLO lo que sigue pendiente de su columna:
          // el supervisor la suya, la PM la suya (layout="all" es compartido).
          const actionable =
            request.status === "pending" &&
            !request.cancelledAt &&
            (isPm ? request.statusPm === "pending" : request.statusSupervisor === "pending")
          // Solo el SUPERVISOR edita/cancela pedidos vivos (no rechazados ni
          // cancelados); la PM en layout="all" solo aprueba/rechaza su columna.
          const manageable = variant === "supervisor" && (request.status === "pending" || request.status === "approved")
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
                      <EditVacationDialogContent
                        request={request}
                        requests={requests}
                        dates={datesByRequest[request.id] ?? anchorDatesOf(request)}
                        isPending={isPending}
                        editError={editErrorByRequest[request.id] ?? ""}
                        holidays={holidays}
                        today={today}
                        configsByMemberId={configsByMemberId}
                        maxBlocks={configsByMemberId?.[request.memberId]?.maxBlocks ?? 2}
                        onChangeDate={(index, value) => changeDate(request, index, value)}
                        onRemoveBlock={(index) => removeBlock(request, index)}
                        onAddBlock={() => addBlock(request)}
                        onSave={() => saveEdit(request)}
                      />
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