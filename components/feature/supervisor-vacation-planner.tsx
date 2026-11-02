"use client"

/**
 * Planner de vacaciones del PROPIO supervisor (self-service, decisión con el
 * usuario) — espejo del planner de miembros pero para el supervisor mismo:
 * MISMO calendario interactivo + MISMO rules engine en vivo, con la
 * aprobación SOLO de la PM.
 *
 * Diferencias con el planner de miembros (decisiones confirmadas):
 *  - cellRanges del preview = SOLO los pedidos ACTIVOS de OTROS supervisores
 *    (de CUALQUIER célula — supercélula GLOBAL: los supervisores se ven y se
 *    bloquean entre ellos sin importar su célula). Las vacaciones de MIEMBROS
 *    no bloquean al supervisor ni son bloqueadas por él — por eso el
 *    calendario NO recibe bandas de miembros (cellRequests solo trae
 *    supervisores): el calendario interactivo deshabilita las semanas
 *    ocupadas por cellRequests y eso contradiría la decisión. Las bandas de
 *    miembros siguen visibles en la card readOnly "Calendario de la célula"
 *    de la misma página.
 *  - usedBlocks = bloques ACTIVOS propios (límite acumulado de max_blocks).
 *  - Los pedidos propios se listan abajo ("Mis pedidos") con su badge.
 *
 * Cliente puro: SOLO recibe datos serializables desde el server page.
 */
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, Trash2Icon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { VacationMonthCalendar } from "@/components/feature/vacation-month-calendar"
import { VacationStatusBadge } from "@/components/feature/vacation-status"
import { Button } from "@/components/ui/button"
import { requestSupervisorVacationAction, cancelSupervisorVacationAction } from "@/lib/actions/supervisor-vacations"
import {
  planVacationBlocks,
  shortDate,
  validateVacationRequest,
  type VacationIssue,
} from "@/lib/domain/vacations"
import type { VacationRequest } from "@/lib/services/vacations"
import type { SupervisorVacationRequest } from "@/lib/services/supervisor-vacations"
import { cn } from "@/lib/utils"

export type SupervisorVacationPlannerProps = {
  userId: string
  /**
   * Vacaciones de TODOS los supervisores (otras + propias, de cualquier
   * célula — supercélula global) en la forma mínima del calendario: bandas
   * por estado (aprobada verde / en revisión ámbar) y semanas ocupadas
   * DESHABILITADAS (los supervisores se bloquean entre ellos — regla
   * confirmada). Los MIEMBROS no entran: no bloquean al supervisor ni son
   * bloqueados por él.
   */
  cellRequests: Array<Pick<VacationRequest, "id" | "status" | "blocks" | "memberName">>
  /** Pedidos ACTIVOS de OTROS supervisores (ocupación global del preview). */
  supervisorRequests: SupervisorVacationRequest[]
  /** Pedidos propios del supervisor (lista "Mis pedidos"). */
  myRequests: SupervisorVacationRequest[]
  config: { maxBlocks: number }
  /** Fechas feriadas (YYYY-MM-DD). */
  holidays: string[]
  /** Semanas ya pedidas (límite acumulado). */
  usedBlocks: number
  /** Fecha de hoy provista por el server (determinista para el preview). */
  today: string
  /**
   * La PM carga sus propias vacaciones: se guardan YA aprobadas porque no hay
   * nadie que la valide, y ella puede cancelarlas desde acá (nadie más puede).
   */
  autoApproved?: boolean
}

function formatLong(dateISO: string): string {
  const [year, month, day] = dateISO.split("-").map(Number)
  return new Date(year, month - 1, day).toLocaleDateString("es-AR", {
    weekday: "long",
    day: "numeric",
    month: "long",
  })
}

function IssueList({ issues }: { issues: VacationIssue[] }) {
  if (issues.length === 0) return null
  return (
    <ul className="space-y-1.5">
      {issues.map((issue) => (
        <li
          key={issue.code + issue.message}
          className={cn(
            "flex items-start gap-2 rounded-lg px-2.5 py-1.5 text-xs",
            issue.severity === "error"
              ? "bg-ok-red/10 text-ok-red"
              : "bg-ok-amber/10 text-ok-amber",
          )}
        >
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" aria-hidden />
          <span>{issue.message}</span>
        </li>
      ))}
    </ul>
  )
}

/** Fecha corta "8 feb." (es-AR) — parseo por componentes, sin saltos de TZ. */
function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

export function SupervisorVacationPlanner({
  cellRequests,
  supervisorRequests,
  myRequests,
  config,
  holidays,
  usedBlocks,
  today,
  autoApproved = false,
}: SupervisorVacationPlannerProps) {
  const router = useRouter()
  const [selectedMondays, setSelectedMondays] = useState<string[]>([])
  const [isPending, startTransition] = useTransition()
  const [serverError, setServerError] = useState<string | null>(null)
  const [cancellingId, setCancellingId] = useState<string | null>(null)

  const atMax = selectedMondays.length + usedBlocks >= config.maxBlocks

  function toggleMonday(monday: string) {
    setSelectedMondays((prev) =>
      prev.includes(monday)
        ? prev.filter((item) => item !== monday)
        : prev.length + usedBlocks >= config.maxBlocks
          ? prev
          : [...prev, monday].sort(),
    )
  }

  const holidaysSet = useMemo(() => new Set(holidays), [holidays])

  const plans = useMemo(
    () => planVacationBlocks(selectedMondays, holidaysSet),
    [selectedMondays, holidaysSet],
  )

  // Ocupación de célula del preview: SOLO pedidos ACTIVOS de OTROS
  // supervisores (los pedidos propios y los de miembros no bloquean).
  const cellRanges = useMemo(
    () =>
      supervisorRequests
        .filter((request) => request.status !== "cancelled")
        .flatMap((request) =>
          request.blocks.map((block) => ({ start: block.startDate, end: block.exclEnd ?? block.endDate })),
        ),
    [supervisorRequests],
  )

  const validation = useMemo(
    () =>
      validateVacationRequest({
        blocks: selectedMondays.map((startDate) => ({ startDate })),
        config: { seniorityYears: 0, maxBlocks: config.maxBlocks },
        cellRanges,
        holidays: holidaysSet,
        usedBlocks,
        today,
      }),
    [selectedMondays, config, cellRanges, holidaysSet, usedBlocks, today],
  )

  const errorCount = validation.issues.filter((issue) => issue.severity === "error").length
  // Issues globales (sin bloque asignado, p.ej. too-many-blocks).
  const globalIssues = validation.issues.filter((issue) => issue.blockIndex === undefined)
  const canSubmit = selectedMondays.length >= 1 && errorCount === 0 && !isPending

  function submit() {
    if (!canSubmit) return
    setServerError(null)
    startTransition(async () => {
      const result = await requestSupervisorVacationAction(
        selectedMondays.map((startDate) => ({ startDate })),
      )
      if (result.ok) {
        toast.success(autoApproved ? "Vacaciones confirmadas." : "Solicitud enviada.")
        setSelectedMondays([])
        router.refresh()
      } else {
        setServerError(result.error)
        toast.error(result.error)
      }
    })
  }

  function cancelRequest(requestId: string) {
    setCancellingId(requestId)
    startTransition(async () => {
      const result = await cancelSupervisorVacationAction(requestId)
      setCancellingId(null)
      if (result.ok) {
        toast.success("Vacaciones canceladas — liberan las semanas.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  const statusText =
    errorCount === 0
      ? "Listo para enviar"
      : `${errorCount} ${errorCount === 1 ? "ajuste pendiente" : "ajustes pendientes"}`

  const myActiveBlocks = myRequests
    .filter((request) => request.status !== "cancelled")
    .reduce((total, request) => total + request.blocks.length, 0)

  return (
    <div className="space-y-4">
      {/* Sin encabezado a propósito (decisión con el usuario): solo calendario +
          preview + Mis pedidos. */}

      {/* Bandas de vacaciones de SUPERVISORES (otros + propias): muestran el
          estado (aprobada verde / en revisión ámbar) y las semanas ocupadas
          por supervisores quedan deshabilitadas (se bloquean entre ellos).
          Los miembros no entran (no bloquean al supervisor). */}
      <VacationMonthCalendar
        cellRequests={cellRequests}
        holidays={holidays}
        selectedMondays={selectedMondays}
        onToggleMonday={toggleMonday}
        atMax={atMax}
        usedBlocks={usedBlocks}
        maxBlocks={config.maxBlocks}
      />

      {/* Preview + validación en vivo (solo aparece con semanas elegidas). */}
      {selectedMondays.length > 0 ? (
        <div className="space-y-3 rounded-xl bg-muted/40 p-3 duration-200 animate-in fade-in-0 slide-in-from-top-1 sm:p-4">
          <p className="text-sm font-medium text-foreground">Tu plan</p>

          <div aria-live="polite" className="space-y-3">
            {globalIssues.length > 0 ? <IssueList issues={globalIssues} /> : null}

            <ul className="space-y-2">
              {plans.map((plan, index) => {
                const monday = selectedMondays[index]
                const blockIssues = validation.issues.filter((issue) => issue.blockIndex === index)
                return (
                  <li key={monday} className="space-y-1.5 rounded-lg bg-background/60 p-2.5 ring-1 ring-foreground/5">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div className="min-w-0 space-y-0.5">
                        <p className="text-sm font-medium text-foreground">
                          Semana {index + 1}: {shortDate(plan.startDate)} → {shortDate(plan.endDate)}
                        </p>
                        <p className="text-xs text-muted-foreground">
                          Reincorporación: {formatLong(plan.reintegrationDate)}
                        </p>
                        {plan.correction ? (
                          <p className="text-xs text-ok-amber">
                            {plan.correction.holidayDates.length > 1
                              ? "Lunes y martes feriados: el bloque arranca el miércoles."
                              : "Lunes feriado: el bloque arranca el martes."}{" "}
                            El feriado no consume días.
                          </p>
                        ) : null}
                        {plan.continuation ? (
                          <p className="text-xs text-ok-amber">
                            El lunes elegido cae dentro de tu semana anterior: el bloque arranca el{" "}
                            {shortDate(plan.startDate)}.
                          </p>
                        ) : null}
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="cursor-pointer gap-1 text-muted-foreground hover:text-destructive"
                        onClick={() => toggleMonday(monday)}
                        aria-label={`Quitar la semana del ${shortDate(monday)}`}
                      >
                        <Trash2Icon className="size-3.5" aria-hidden />
                        Quitar
                      </Button>
                    </div>
                    {blockIssues.length > 0 ? <IssueList issues={blockIssues} /> : null}
                  </li>
                )
              })}
            </ul>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <span
              role="status"
              className={cn(
                "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
                errorCount === 0
                  ? "bg-ok-green/10 text-ok-green"
                  : "bg-ok-red/10 text-ok-red",
              )}
            >
              <span className={cn("size-1.5 rounded-full bg-current", errorCount > 0 && "animate-pulse")} aria-hidden />
              {statusText}
            </span>

            <Button type="button" onClick={submit} disabled={!canSubmit} className="cursor-pointer gap-1.5">
              {isPending ? (
                <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
              ) : null}
              Enviar solicitud
            </Button>
          </div>

          {serverError ? (
            <p className="rounded-lg bg-ok-red/10 px-2.5 py-1.5 text-xs text-ok-red" role="alert">
              {serverError}
            </p>
          ) : null}
        </div>
      ) : null}

      {/* Mis pedidos (solo el propio supervisor ve los suyos acá; el PM los ve
          desde /pm/vacations y los miembros NUNCA — decisión con el usuario). */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="text-sm font-medium text-foreground">Mis pedidos</p>
          <p className="text-xs text-muted-foreground">
            {myActiveBlocks > 0
              ? `Ya tenés ${myActiveBlocks} ${myActiveBlocks === 1 ? "semana pedida" : "semanas pedidas"} (máximo ${config.maxBlocks} en total).`
              : "Todavía no pediste vacaciones."}
          </p>
        </div>
        {myRequests.length === 0 ? (
          <p className="rounded-xl bg-muted/40 px-3 py-4 text-center text-sm text-muted-foreground">
            No pediste vacaciones todavía.
          </p>
        ) : (
          <ul className="divide-y divide-foreground/5 rounded-xl ring-1 ring-foreground/5">
            {myRequests.map((request) => (
              <li key={request.id} className="px-3 py-2.5">
                <div className="flex flex-wrap items-center gap-2">
                  <p className="text-xs text-muted-foreground">
                    {request.blocks.length} {request.blocks.length === 1 ? "bloque" : "bloques"}
                  </p>
                  {autoApproved && request.status !== "cancelled" ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="ml-auto cursor-pointer gap-1 text-muted-foreground hover:text-destructive"
                      disabled={cancellingId === request.id}
                      onClick={() => cancelRequest(request.id)}
                    >
                      {cancellingId === request.id ? (
                        <Loader2Icon className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                      ) : (
                        <Trash2Icon className="size-3.5" aria-hidden />
                      )}
                      Cancelar
                    </Button>
                  ) : null}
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
                <p className="mt-1 text-xs text-muted-foreground">
                  {request.status === "pending"
                    ? "Esperando aprobación de la PM."
                    : request.status === "approved"
                      ? autoApproved
                        ? "Confirmadas — nadie te valida."
                        : "Aprobadas por la PM."
                      : "Canceladas — liberan las semanas."}
                </p>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}