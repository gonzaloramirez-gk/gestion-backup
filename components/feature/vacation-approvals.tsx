"use client"

/**
 * Aprobaciones de la célula (VR-7): el primer supervisor que aprueba cuenta —
 * los demás ven el estado ya decidido (no-op). Cada pedido muestra en qué van
 * las dos aprobaciones (supervisor + PM) para que el supervisor sepa si falta
 * la PM.
 *
 * EL RECHAZO FUE ELIMINADO como resultado (decisión con la PM): el único
 * resultado no aprobado es CANCELADO — libera las semanas de la célula y no
 * cuenta contra el máximo del usuario (la migración 045 convirtió los
 * rechazados existentes). Por eso los únicos controles son Aprobar (la
 * columna de cada rol) y Cancelar (ambos roles, sobre pedidos vivos).
 *
 * layout="pending" (default): SOLO los pendientes en lista vertical (el PM
 * drilldown usa variant="pm" + pending). layout="all" (supervisor /vacations
 * y PM /pm/vacations): TODAS las solicitudes agrupadas SIEMPRE por miembro —
 * grupos en orden alfabético (es); dentro de cada grupo pending → approved →
 * rejected (legacy) → cancelled, y por fecha de creación descendente — en
 * grilla de 2 columnas, con badge de estado y los controles de aprobación
 * SOLO para lo que sigue pendiente de la columna de cada rol. ADEMÁS, en
 * pending/approved, el SUPERVISOR puede EDITAR el pedido (resetea ambas
 * aprobaciones a pending — re-aprobación); cancelar libera las semanas. El
 * dialog de edición (layout="all") usa un calendario shadcn DESPLEGABLE por
 * semana (solo lunes, ventana oct-2026..ago-2027, ≥30 días) y valida EN VIVO
 * con el MISMO rules engine que el server (validateVacationRequest +
 * planVacationBlocks) más el guard de 30 días sobre las fechas nuevas — el
 * preview coincide con lo que acepta editVacationSupervisorAction.
 */
import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { CalendarDaysIcon, CheckIcon, ChevronDownIcon, Loader2Icon, PencilIcon, TriangleAlertIcon, XCircleIcon } from "lucide-react"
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
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { VacationApprovalPath } from "@/components/feature/vacation-approval-path"
import { VacationStatusBadge } from "@/components/feature/vacation-status"
import {
  approveVacationAction,
  approveVacationPmAction,
  cancelVacationPmAction,
  cancelVacationSupervisorAction,
  editVacationSupervisorAction,
} from "@/lib/actions/vacations"
import type { VacationRequest, VacationUserConfig } from "@/lib/services/vacations"
import { isoDate, todayISO } from "@/lib/domain/date"
import {
  blockConflictEnd,
  canEditOrCancel,
  isWeekEnabled,
  mondayOf,
  planVacationBlock,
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

/** Prioridad de orden en layout="all": pending → approved → rejected (legacy) → cancelled. */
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
   *  dentro de la ventana, en mes habilitado y ≥30 días de hoy. Además, un
   *  lunes YA ASIGNADO a un bloque del pedido no se puede volver a elegir —
   *  igual que el flujo del usuario no deja tocar una semana ya pedida — y
   *  una semana ocupada por OTRO miembro de la célula tampoco (mismo rango
   *  del engine: plan corregido por feriado vs exclEnd del otro pedido). La
   *  validación en vivo sigue como red de seguridad.
   */
  function isDayDisabled(date: Date): boolean {
    const iso = isoDate(date)
    if (anchors.includes(iso)) return true // ya asignado a otro bloque
    if (iso < "2026-10-01" || iso > "2027-08-31") return true
    // La semana vale si TOCA un mes habilitado por inicio O por fin: los
    // últimos lunes de meses excluidos (30/11/2026, 31/05/2027) y los bloques
    // que arrancan en habilitado y terminan en excluido (26/04 → 02/05) SÍ
    // son válidos (isWeekEnabled aplica la regla real del engine).
    if (!isWeekEnabled(iso, holidaysSet)) return true
    if (date.getDay() !== 1) return true // solo lunes ancla
    // Semana ocupada por la célula (otros miembros) → no seleccionable. Los
    // días prestados por el corrimiento de feriado no cuentan (salvedad:
    // blockConflictEnd, mismo criterio que el engine y la DB).
    const plan = planVacationBlock(iso, holidaysSet)
    const occupied = cellRanges.some(
      (range) => range.start <= blockConflictEnd(plan) && range.end >= plan.startDate,
    )
    if (occupied) return true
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
                    modifiers={{
                      holiday: holidayDates,
                      // Rango REAL del bloque (corrido por feriado/continuación):
                      // los días que ocupa la vacación se pintan de verde claro,
                      // como el calendario del usuario.
                      selectedWeek: (date) =>
                        Boolean(plan && isoDate(date) >= plan.startDate && isoDate(date) <= plan.endDate),
                      // Hover suave verde SOLO en días habilitados.
                      hoverable: (date) => !isDayDisabled(date),
                    }}
                    modifiersClassNames={{
                      holiday: "text-ok-red font-semibold",
                      // Día seleccionado: simple — borde verde + fondo claro +
                      // número verde (nada del primary oscuro del tema). El
                      // !important va como SUFIJO (sintaxis Tailwind v4).
                      selected: "border! border-ok-green! bg-ok-green/10! text-ok-green!",
                      selectedWeek: "bg-ok-green/10 text-ok-green",
                      hoverable: "hover:bg-ok-green/10! hover:text-ok-green!",
                    }}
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
        {/* Estado abajo a la IZQUIERDA (mr-auto): los botones quedan a la derecha. */}
        <span
          role="status"
          className={cn(
            "inline-flex items-center gap-1.5 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-muted-foreground sm:mr-auto",
            errorCount === 0 && "bg-ok-green/10 text-ok-green",
            errorCount > 0 && "bg-ok-red/10 text-ok-red",
          )}
        >
          <span className={cn("size-1.5 rounded-full bg-current", errorCount > 0 && "animate-pulse")} aria-hidden />
          {statusText}
        </span>
        <AlertDialogCancel>Volver</AlertDialogCancel>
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

  // La cancelación es de AMBOS roles: el supervisor usa su acción de célula y
  // la PM la suya (cross-tenant) — el resultado es el mismo: libera semanas.
  const cancel = isPm ? cancelVacationPmAction : cancelVacationSupervisorAction

  function cancelRequest(request: VacationRequest) {
    startTransition(async () => {
      const result = await cancel(request.id)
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

  // Grilla completa (layout="all"): TODAS las solicitudes, agrupadas SIEMPRE
  // por miembro. Dentro de cada grupo: orden por estado (pendientes primero)
  // y luego por fecha de creación descendente; los grupos en orden alfabético.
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

    // Agrupa por nombre de miembro (los miembros eliminados van a su propio
    // grupo "Miembro eliminado"); los grupos se ordenan alfabéticamente (es).
    const groups = new Map<string, VacationRequest[]>()
    for (const request of sorted) {
      const name = request.memberName ?? "Miembro eliminado"
      const list = groups.get(name)
      if (list) list.push(request)
      else groups.set(name, [request])
    }
    const groupNames = [...groups.keys()].sort((a, b) => a.localeCompare(b, "es"))

    return (
      <div className="grid items-start gap-3 sm:grid-cols-2">
        {groupNames.map((name) => {
          const group = groups.get(name)!
          return (
            <div key={name} className="rounded-xl p-3 ring-1 ring-foreground/5">
              {/* Header de la card = el MIEMBRO; sus pedidos viven adentro. */}
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm font-semibold text-foreground">{name}</p>
                <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {group.length} {group.length === 1 ? "pedido" : "pedidos"}
                </span>
              </div>
              <div className="mt-2 divide-y divide-foreground/5">
                {group.map((request) => {
                  // Cada rol decide SOLO lo que sigue pendiente de su columna:
                  // el supervisor la suya, la PM la suya (layout="all" es compartido).
                  const actionable =
                    request.status === "pending" &&
                    !request.cancelledAt &&
                    (isPm ? request.statusPm === "pending" : request.statusSupervisor === "pending")
                  // Solo el SUPERVISOR EDITA pedidos vivos (pending/approved);
                  // CANCELAR está disponible para AMBOS roles (la PM también
                  // cancela pedidos de cualquier célula; el rechazo se eliminó).
                  const editable =
                    variant === "supervisor" && (request.status === "pending" || request.status === "approved")
                  const cancellable = request.status === "pending" || request.status === "approved"
                  return (
                    <div key={request.id} className="py-2.5 first:pt-0.5 last:pb-0">
                      <div className="flex flex-wrap items-center gap-2">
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

                      {actionable ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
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
                        </div>
                      ) : null}

                      {editable || cancellable ? (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5">
                          {editable ? (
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
                          ) : null}

                          {cancellable ? (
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
                                    onClick={() => cancelRequest(request)}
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
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            </div>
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
                    onClick={() => cancelRequest(request)}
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
        </li>
      ))}
    </ul>
  )
}