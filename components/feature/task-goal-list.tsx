"use client"

import { useMemo, useState, useTransition } from "react"
import { ArchiveIcon, ChevronDownIcon, PencilIcon, Trash2Icon, UsersIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription } from "@/components/feature/card"
import { TaskGoalForm } from "@/components/feature/task-goal-form"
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
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Progress } from "@/components/ui/progress"
import { archiveTaskGoalAction, deleteTaskGoalAction } from "@/lib/actions/tasks"
import { SHEET_GOAL_TYPES_LABELS, type SheetGoalType } from "@/lib/domain/sheet"
import type { TaskGoalView } from "@/lib/services/task-sheets"
import { cn } from "@/lib/utils"

/** Fecha corta es-AR: "7 ago". */
function formatShortDate(dateISO: string): string {
  return new Intl.DateTimeFormat("es-AR", { day: "numeric", month: "short" }).format(
    new Date(`${dateISO}T00:00:00`),
  )
}

function formatPeriod(view: TaskGoalView): string {
  if (view.period.startDate === view.period.endDate) {
    return formatShortDate(view.period.startDate)
  }
  return `${formatShortDate(view.period.startDate)} → ${formatShortDate(view.period.endDate)}`
}

/** Color semántico por tipo de período (diario=amber, semanal=violet, mensual=sky). */
const SHEET_GOAL_TYPE_BADGE_CLASS: Record<SheetGoalType, string> = {
  daily: "border-amber-500/30 bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
  weekly: "border-violet-500/30 bg-violet-500/10 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300",
  monthly: "border-sky-500/30 bg-sky-500/10 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300",
}

type TaskGoalPeriod = {
  key: string
  type: TaskGoalView["goal"]["type"]
  startDate: string
  endDate: string
  views: TaskGoalView[]
}

type TaskGoalGroup = {
  taskId: string
  taskName: string
  periods: TaskGoalPeriod[]
}

type TaskGoalListProps = {
  views: TaskGoalView[]
  /** PM read-only: oculta las acciones de archivar/eliminar. */
  readOnly?: boolean
  /** Cuando es false, omite el encabezado de la tarea (contextos de una sola tarea). */
  showTaskHeader?: boolean
}

/**
 * Lista de objetivos de planilla agrupada por TAREA → PERÍODO → OBJETIVO
 * → MIEMBRO. Un período es el rango concreto que define el tipo
 * (diario/semanal/mensual) anclado a su fecha; los objetivos que comparten
 * rango se agrupan juntos. Cada objetivo es un acordeón: colapsado muestra
 * nombre, tipo y resumen ("N de M en meta"); expandido muestra los rows de
 * miembros con su progreso. Compartida entre /goals, el detalle de tarea y
 * la vista PM (readOnly).
 */
export function TaskGoalList({ views, readOnly = false, showTaskHeader = true }: TaskGoalListProps) {
  const [isPending, startTransition] = useTransition()
  const [expandedGoalId, setExpandedGoalId] = useState<string | null>(null)
  const [editingGoalId, setEditingGoalId] = useState<string | null>(null)

  function archive(goalId: string) {
    startTransition(async () => {
      const result = await archiveTaskGoalAction(goalId)
      if (result.ok) toast.success("Objetivo archivado")
      else toast.error(result.error)
    })
  }

  function remove(goalId: string) {
    startTransition(async () => {
      const result = await deleteTaskGoalAction(goalId)
      if (result.ok) toast.success("Objetivo eliminado")
      else toast.error(result.error)
    })
  }

  const groups = useMemo<TaskGoalGroup[]>(() => {
    const byTask = new Map<string, TaskGoalGroup>()
    for (const view of views) {
      let group = byTask.get(view.goal.taskId)
      if (!group) {
        group = { taskId: view.goal.taskId, taskName: view.taskName, periods: [] }
        byTask.set(view.goal.taskId, group)
      }
      const periodKey = `${view.goal.type}|${view.period.startDate}|${view.period.endDate}`
      let period = group.periods.find((p) => p.key === periodKey)
      if (!period) {
        period = {
          key: periodKey,
          type: view.goal.type,
          startDate: view.period.startDate,
          endDate: view.period.endDate,
          views: [],
        }
        group.periods.push(period)
      }
      period.views.push(view)
    }
    const sorted: TaskGoalGroup[] = [...byTask.values()].sort((a, b) =>
      a.taskName.localeCompare(b.taskName, "es"),
    )
    for (const group of sorted) {
      group.periods.sort(
        (a, b) =>
          b.endDate.localeCompare(a.endDate) ||
          b.startDate.localeCompare(a.startDate),
      )
    }
    return sorted
  }, [views])

  if (views.length === 0) {
    return (
      <AppleCard>
        <div className="flex flex-col items-center gap-2 py-6 text-center">
          <UsersIcon className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">
            Todavía no hay objetivos de planilla — se crean desde el detalle de una tarea con planilla.
          </p>
        </div>
      </AppleCard>
    )
  }

  return (
    <div className="space-y-6">
      {groups.map((group) => (
        <section key={group.taskId} className="space-y-3" aria-label={`Tarea ${group.taskName}`}>
          {showTaskHeader ? (
            <div className="flex flex-wrap items-baseline gap-2">
              <h3 className="text-sm font-semibold tracking-tight text-foreground">{group.taskName}</h3>
              <span className="text-xs tabular-nums text-muted-foreground">
                {group.periods.reduce((sum, p) => sum + p.views.length, 0)} objetivo(s)
              </span>
            </div>
          ) : null}

          {group.periods.map((period) => (
            <div key={period.key} className="space-y-3 border-l-2 border-foreground/10 pl-3 sm:pl-4">
              <div className="flex flex-wrap items-center gap-2">
                <Badge variant="outline" className={cn(SHEET_GOAL_TYPE_BADGE_CLASS[period.type])}>
                  {SHEET_GOAL_TYPES_LABELS[period.type]}
                </Badge>
                <span className="text-sm font-medium tabular-nums text-foreground">
                  período {formatPeriod(period.views[0])}
                </span>
              </div>

              {period.views.map((view) => {
                const expanded = expandedGoalId === view.goal.id
                const editing = editingGoalId === view.goal.id
                return editing && !readOnly ? (
                  <TaskGoalForm
                    key={view.goal.id}
                    goal={view.goal}
                    onDone={() => setEditingGoalId(null)}
                  />
                ) : (
                  <GoalAccordion
                    key={view.goal.id}
                    view={view}
                    expanded={expanded}
                    readOnly={readOnly}
                    isPending={isPending}
                    onToggle={() => setExpandedGoalId(expanded ? null : view.goal.id)}
                    onEdit={() => setEditingGoalId(view.goal.id)}
                    onArchive={() => archive(view.goal.id)}
                    onRemove={() => remove(view.goal.id)}
                  />
                )
              })}
            </div>
          ))}
        </section>
      ))}
    </div>
  )
}

type GoalAccordionProps = {
  view: TaskGoalView
  expanded: boolean
  readOnly: boolean
  isPending: boolean
  onToggle: () => void
  onEdit: () => void
  onArchive: () => void
  onRemove: () => void
}

/**
 * Un objetivo como acordeón: colapsado muestra nombre + resumen (N de M en
 * meta); expandido muestra los rows por miembro con barras de progreso.
 */
function GoalAccordion({ view, expanded, readOnly, isPending, onToggle, onEdit, onArchive, onRemove }: GoalAccordionProps) {
  const inMeta = view.rows.filter((row) => row.delta >= 0).length
  const avgPct =
    view.rows.length > 0
      ? Math.round(view.rows.reduce((sum, row) => sum + row.progressPct, 0) / view.rows.length)
      : 0

  return (
    <AppleCard>
      <div className="flex items-start gap-2">
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
        >
          <ChevronDownIcon
            className={cn("mt-1 size-4 shrink-0 text-muted-foreground transition-transform", expanded && "rotate-180")}
            aria-hidden
          />
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-sm font-semibold tracking-tight text-foreground">{view.goal.name}</p>
              <Badge
                variant="outline"
                className={view.goal.status === "active" ? "bg-foreground/5 text-foreground" : "bg-muted text-muted-foreground"}
              >
                {view.goal.status === "active" ? "Activo" : "Archivado"}
              </Badge>
            </div>

            {expanded ? (
              <AppleCardDescription className="mt-0.5">
                meta {view.goal.target} por usuario
                {view.goal.memberIds.length > 0
                  ? ` · ${view.goal.memberIds.length} miembro(s)`
                  : " · todos los miembros"}
              </AppleCardDescription>
            ) : (
              <p className="mt-0.5 text-sm text-muted-foreground">
                meta {view.goal.target} por usuario
                {view.rows.length > 0 ? (
                  <>
                    {" · "}
                    <span className={cn("font-medium tabular-nums", inMeta === view.rows.length ? "text-green-700 dark:text-green-400" : "text-amber-700 dark:text-amber-400")}>
                      {inMeta} de {view.rows.length} en meta
                    </span>
                  </>
                ) : (
                  " · sin miembros asignados"
                )}
              </p>
            )}

            {!expanded ? (
              <div className="mt-1.5 flex max-w-60 items-center gap-2">
                <Progress value={avgPct} className="flex-1" />
                <span className="text-xs font-medium tabular-nums text-muted-foreground">{avgPct}%</span>
              </div>
            ) : null}
          </div>
        </button>

        {!readOnly && view.goal.status === "active" ? (
          <div className="flex shrink-0 items-center gap-1.5">
            <Button type="button" variant="ghost" size="xs" onClick={onEdit} disabled={isPending}>
              <PencilIcon className="size-3.5" aria-hidden />
              Editar
            </Button>
            <Button type="button" variant="ghost" size="xs" onClick={onArchive} disabled={isPending}>
              <ArchiveIcon className="size-3.5" aria-hidden />
              Archivar
            </Button>
            <AlertDialog>
              <AlertDialogTrigger
                render={
                  <Button type="button" variant="ghost" size="xs" className="text-destructive hover:text-destructive" disabled={isPending} />
                }
              >
                <Trash2Icon className="size-3.5" aria-hidden />
                Eliminar
              </AlertDialogTrigger>
              <AlertDialogContent size="sm">
                <AlertDialogHeader>
                  <AlertDialogTitle>¿Eliminar este objetivo?</AlertDialogTitle>
                  <AlertDialogDescription>
                    Se quita del historial. No se puede deshacer.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancelar</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={onRemove}>
                    Eliminar
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        ) : null}
      </div>

      {expanded ? (
        <div className="mt-3 border-t border-foreground/5 pt-1">
          {view.rows.length === 0 ? (
            <p className="py-4 text-center text-sm text-muted-foreground">
              La tarea no tiene miembros mapeados a la planilla.
            </p>
          ) : (
            <ul className="divide-y divide-foreground/5">
              {view.rows.map((row) => {
                const done = row.done >= row.target
                return (
                  <li key={row.memberId} className="flex flex-wrap items-center gap-3 py-3">
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="truncate text-sm font-medium text-foreground">{row.memberName}</p>
                      <p className="text-xs tabular-nums text-muted-foreground">
                        {row.done} de {row.target}
                        {[
                          ["hard", row.hardMatch],
                          ["soft", row.softMatch],
                          ["no_match", row.noMatch],
                          ["not_found", row.notFound],
                        ]
                          .filter(([, n]) => (n as number) > 0)
                          .map(([label, n]) => ` · ${label} ${n}`)
                          .join("")}
                      </p>
                    </div>
                    <div className="flex min-w-32 flex-1 items-center gap-2">
                      <Progress value={row.progressPct} className="flex-1" />
                      <span className="w-10 text-right text-xs font-medium tabular-nums text-muted-foreground">
                        {row.progressPct}%
                      </span>
                    </div>
                    <span
                      className={cn(
                        "w-14 rounded-full px-2 py-0.5 text-center text-xs font-semibold tabular-nums",
                        done
                          ? "bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300"
                          : "bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-300",
                      )}
                    >
                      {row.delta >= 0 ? `+${row.delta}` : String(row.delta)}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </div>
      ) : null}
    </AppleCard>
  )
}
