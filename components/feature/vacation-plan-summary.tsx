"use client"

/**
 * Resumen + validación + submit del plan de vacaciones — la FUENTE ÚNICA del
 * bloque bajo el calendario, en modo CREAR y en modo EDICIÓN (cero duplicación).
 *
 * Recibe las semanas elegidas como props controladas (`blocks` = lunes ancla).
 * Corre el rules engine puro (`validateVacationRequest`) para el preview en
 * vivo con usedBlocks (límite acumulado) y muestra los mensajes en español por
 * bloque. El CTA usa la MISMA server action: `requestVacationAction` (crear) o
 * `editVacationAction` (edición, cuando hay `requestId`); el éxito llama
 * `onSubmitted()` para que el wrapper limpie la selección / salga de edición.
 *
 * El CTA está SIEMPRE visible (deshabilitado con el motivo): con 0 semanas se
 * ve "Falta al menos una semana", con issues "N ajustes pendientes", y
 * "Listo para enviar/guardar" cuando todo valida. El estado vacío explica el
 * modo: crear → tocá un lunes; editar → agregá al menos una semana.
 *
 * Cliente puro: SOLO datos serializables + íconos locales.
 */
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { Loader2Icon, Trash2Icon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { editVacationAction, requestVacationAction } from "@/lib/actions/vacations"
import {
  planVacationBlock,
  shortDate,
  validateVacationRequest,
  type VacationIssue,
} from "@/lib/domain/vacations"
import { cn } from "@/lib/utils"

export type VacationPlanSummaryProps = {
  memberId: string
  memberName: string
  config: { seniorityYears: number; maxBlocks: number }
  /** Fechas feriadas (YYYY-MM-DD) — del cache/override/fallback. */
  holidays: string[]
  /** Bloques activos de la célula EXCLUYENDO los propios del member. */
  cellRanges: Array<{ start: string; end: string }>
  /** Semanas ya pedidas (límite acumulado) — la edición resta su propio pedido. */
  usedBlocks: number
  /** Fecha de hoy provista por el server (determinista para el preview). */
  today: string
  /** Lunes ancla de las semanas elegidas (prop controlada del wrapper). */
  blocks: string[]
  /** Quitar una semana elegida (el wrapper toggla su estado). */
  onRemoveBlock: (monday: string) => void
  /** Presente → modo edición (usa editVacationAction y copy de edición). */
  requestId?: string
  /** Rango del pedido en edición ("5 oct → 11 oct") para el título. */
  editRange?: string
  /** Éxito (crear o editar): el wrapper limpia la selección / sale de edición. */
  onSubmitted?: () => void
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

export function VacationPlanSummary({
  memberId,
  memberName,
  config,
  holidays,
  cellRanges,
  usedBlocks,
  today,
  blocks,
  onRemoveBlock,
  requestId,
  editRange,
  onSubmitted,
}: VacationPlanSummaryProps) {
  const router = useRouter()
  const [isPending, startTransition] = useTransition()
  const [serverError, setServerError] = useState<string | null>(null)

  const holidaysSet = useMemo(() => new Set(holidays), [holidays])

  const plans = useMemo(
    () => blocks.map((monday) => planVacationBlock(monday, holidaysSet)),
    [blocks, holidaysSet],
  )

  const validation = useMemo(
    () =>
      validateVacationRequest({
        blocks: blocks.map((startDate) => ({ startDate })),
        config,
        cellRanges,
        holidays: holidaysSet,
        usedBlocks,
        today,
      }),
    [blocks, config, cellRanges, holidaysSet, usedBlocks, today],
  )

  const errorCount = validation.issues.filter((issue) => issue.severity === "error").length
  // Issues globales (sin bloque asignado, p.ej. too-many-blocks).
  const globalIssues = validation.issues.filter((issue) => issue.blockIndex === undefined)
  const canSubmit = blocks.length >= 1 && errorCount === 0 && !isPending

  function submit() {
    if (!canSubmit) return
    setServerError(null)
    startTransition(async () => {
      const input = { memberId, blocks: blocks.map((startDate) => ({ startDate })) }
      const result = requestId
        ? await editVacationAction(requestId, input)
        : await requestVacationAction(input)
      if (result.ok) {
        toast.success(requestId ? "Solicitud actualizada — vuelve a quedar en revisión." : "Solicitud enviada.")
        onSubmitted?.()
        router.refresh()
      } else {
        setServerError(result.error)
        toast.error(result.error)
      }
    })
  }

  const statusText =
    errorCount === 0
      ? requestId
        ? "Listo para guardar"
        : "Listo para enviar"
      : `${errorCount} ${errorCount === 1 ? "ajuste pendiente" : "ajustes pendientes"}`

  // La sección SOLO existe cuando hay semanas elegidas: aparece con una
  // entrada sutil al seleccionar un lunes (feedback de UX).
  if (blocks.length === 0) return null

  return (
    <div className="space-y-3 rounded-xl bg-muted/40 p-3 duration-200 animate-in fade-in-0 slide-in-from-top-1 sm:p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm font-medium text-foreground">
          {requestId ? `Editar pedido (${editRange ?? memberName})` : `Tu plan (${memberName})`}
        </p>
        {requestId ? (
          <span className="rounded-full bg-ok-amber/10 px-2 py-0.5 text-[11px] font-medium text-ok-amber">
            Vuelve a quedar en revisión
          </span>
        ) : null}
      </div>

      <div aria-live="polite" className="space-y-3">
        {/* Issues globales del plan (sin bloque asignado). */}
        {globalIssues.length > 0 ? <IssueList issues={globalIssues} /> : null}

            <ul className="space-y-2">
              {plans.map((plan, index) => {
                const monday = blocks[index]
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
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="cursor-pointer gap-1 text-muted-foreground hover:text-destructive"
                        onClick={() => onRemoveBlock(monday)}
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
          {requestId ? "Guardar cambios" : "Enviar solicitud"}
        </Button>
      </div>

      {serverError ? (
        <p className="rounded-lg bg-ok-red/10 px-2.5 py-1.5 text-xs text-ok-red" role="alert">
          {serverError}
        </p>
      ) : null}
    </div>
  )
}