"use client"

import { useState, useTransition } from "react"
import { CheckCircle2Icon, CircleIcon, ExternalLinkIcon, Loader2Icon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { getDaySummaryAction } from "@/lib/actions/daily-tasks"
import { toArgTime, toArgDate, todayISO } from "@/lib/domain/date"
import type { DaySummary } from "@/lib/services/daily-tasks"
import { cn } from "@/lib/utils"

/** "N sin abrir de M" con color semántico (verde = todo abierto). */
function UnopenedBadge({ summary }: { summary: DaySummary }) {
  const allOpened = summary.unopened === 0
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1 rounded-full px-2.5 py-0.5 text-xs font-semibold tabular-nums",
        allOpened
          ? "bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300"
          : "bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
      )}
    >
      {summary.unopened} sin abrir de {summary.total}
    </span>
  )
}

/**
 * Resumen en lenguaje simple del día (spec 4.2): por asignación
 * "Abrió a las HH:MM" / "No la abrió", conteo de aperturas, y ⚠ cuando el
 * link del banco cambió respecto del snapshot que la persona ve.
 */
export function DailyTaskSummary({ summary }: { summary: DaySummary }) {
  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Resumen del día · {toArgDate(`${summary.assignDate}T12:00:00`)}</AppleCardTitle>
          <AppleCardDescription>
            Tracking pasivo: cada clic en la tarjeta registra una apertura. No hay estados manuales.
          </AppleCardDescription>
        </div>
        <UnopenedBadge summary={summary} />
      </AppleCardHeader>

      {summary.assignments.length === 0 ? (
        <p className="py-6 text-center text-sm text-muted-foreground">
          Sin asignaciones para esta fecha.
        </p>
      ) : (
        <ul className="divide-y divide-foreground/5">
          {summary.assignments.map((row) => {
            const opened = row.firstOpenedAt !== null
            return (
              <li key={row.assignmentId} className="flex flex-wrap items-center gap-3 py-3">
                {opened ? (
                  <CheckCircle2Icon className="size-5 shrink-0 text-green-700 dark:text-green-400" aria-hidden />
                ) : (
                  <CircleIcon className="size-5 shrink-0 text-muted-foreground/40" aria-hidden />
                )}

                <div className="min-w-0 flex-1 basis-44">
                  <p className="truncate text-sm font-medium text-foreground">{row.personName}</p>
                  <p className="truncate text-xs text-muted-foreground">{row.taskTitle}</p>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  {opened ? (
                    <Badge variant="outline" className="bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300">
                      Abrió a las {toArgTime(new Date(row.firstOpenedAt!))}
                    </Badge>
                  ) : (
                    <Badge variant="outline" className="bg-muted text-muted-foreground">
                      No la abrió
                    </Badge>
                  )}
                  <span className="text-xs tabular-nums text-muted-foreground">
                    {row.opens} apertura{row.opens === 1 ? "" : "s"}
                  </span>
                </div>

                <div className="flex shrink-0 items-center gap-2">
                  {row.linkChanged ? (
                    <span
                      className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                      title="El link del banco cambió después de asignar: la persona sigue viendo el original."
                    >
                      <TriangleAlertIcon className="size-3" aria-hidden />
                      link cambiado
                    </span>
                  ) : null}
                  <a
                    href={row.linkSnapshot}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                  >
                    <ExternalLinkIcon className="size-3" aria-hidden />
                    Abrir
                  </a>
                </div>
              </li>
            )
          })}
        </ul>
      )}
    </AppleCard>
  )
}

/**
 * Sección de resumen con selector de fecha — recarga el resumen del día
 * vía getDaySummaryAction (supervisor y PM comparten esta sección; la PM la
 * filtra por célula en DailyTaskPmView).
 */
export function DailyTaskSummarySection({
  initialSummary,
  onSummaryChange,
}: {
  initialSummary: DaySummary
  onSummaryChange?: (summary: DaySummary) => void
}) {
  const [date, setDate] = useState(initialSummary.assignDate || todayISO())
  const [summary, setSummary] = useState(initialSummary)
  const [isPending, startTransition] = useTransition()

  function load(nextDate: string) {
    if (!nextDate) return
    setDate(nextDate)
    startTransition(async () => {
      const result = await getDaySummaryAction(nextDate)
      if (result.ok) {
        setSummary(result.data.summary)
        onSummaryChange?.(result.data.summary)
      } else {
        toast.error(result.error)
      }
    })
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-end gap-2">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="summary-date">Fecha del resumen</Label>
          <Input id="summary-date" type="date" value={date} onChange={(e) => load(e.target.value)} />
        </div>
        {isPending ? (
          <Loader2Icon className="mb-2 size-4 motion-safe:animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden />
        ) : null}
      </div>
      <DailyTaskSummary summary={summary} />
    </div>
  )
}
