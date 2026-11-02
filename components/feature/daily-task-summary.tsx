"use client"

import { useEffect, useMemo, useState, useTransition } from "react"
import { ArrowDownIcon, ArrowUpIcon, CheckCircle2Icon, CircleIcon, ExternalLinkIcon, Loader2Icon, TriangleAlertIcon, UserRoundIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { getDaySummaryAction, reorderPersonAssignmentAction, unassignTaskAction } from "@/lib/actions/daily-tasks"
import { toArgTime, toArgDate, todayISO } from "@/lib/domain/date"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups-switch"
import type { DaySummary } from "@/lib/services/daily-tasks"

/**
 * Resumen en lenguaje simple del día: por asignación "Abrió a las HH:MM" /
 * "No la abrió", conteo de aperturas, y ⚠ cuando el link del banco cambió
 * respecto del snapshot que la persona ve. Filtro por persona + dos
 * columnas (una persona por lado). El supervisor puede DESASIGNAR una
 * tarea con la X (solo las suyas — el servicio valida assigned_by).
 *
 * Filtro por célula: default = la del supervisor (defaultCelula); puede
 * ver otras células con el selector. El mismo desplegable incluye los
 * GRUPOS creados (sección "Grupos"): elegir uno filtra el resumen a las
 * asignaciones de todos sus miembros (los grupos son cross-célula, por lo
 * que reemplazan el filtro de célula). El PM pasa su propia vista (sin
 * controles) con filtro por célula.
 */
export function DailyTaskSummary({
  summary,
  celulas = [],
  celulaByPerson = {},
  defaultCelula = null,
  groups = [],
  currentUsername = null,
  onChanged,
}: {
  summary: DaySummary
  celulas?: string[]
  celulaByPerson?: Record<string, string[]>
  defaultCelula?: string | null
  groups?: GroupWithMembers[]
  /** Viewer's username — hides the "asignado por X" badge on the viewer's own rows. */
  currentUsername?: string | null
  onChanged?: () => void
}) {
  const [personFilter, setPersonFilter] = useState<string>("all")
  const [removingId, setRemovingId] = useState<string | null>(null)
  const [movingId, setMovingId] = useState<string | null>(null)

  // Unified scope filter: "all" | "celula:<name>" | "group:<id>".
  const [scope, setScope] = useState<string>(defaultCelula ? `celula:${defaultCelula}` : "all")

  const groupMemberIds = useMemo(() => {
    const map = new Map<string, string[]>()
    for (const group of groups) {
      map.set(group.id, group.members.map((m) => m.personId))
    }
    return map
  }, [groups])

  const visibleSummary = useMemo(() => {
    if (scope === "all") return summary
    if (scope.startsWith("celula:")) {
      const celula = scope.slice("celula:".length)
      return {
        ...summary,
        assignments: summary.assignments.filter((row) => (celulaByPerson[row.personId] ?? []).includes(celula)),
      }
    }
    if (scope.startsWith("group:")) {
      const memberIds = groupMemberIds.get(scope.slice("group:".length)) ?? []
      return {
        ...summary,
        assignments: summary.assignments.filter((row) => memberIds.includes(row.personId)),
      }
    }
    return summary
  }, [summary, scope, celulaByPerson, groupMemberIds])

  /** Human label of the active scope for the empty-state message. */
  const scopeName = useMemo(() => {
    if (scope === "all") return null
    if (scope.startsWith("celula:")) return scope.slice("celula:".length)
    if (scope.startsWith("group:")) {
      const group = groups.find((g) => g.id === scope.slice("group:".length))
      return group ? `el grupo ${group.name}` : null
    }
    return null
  }, [scope, groups])

  /**
   * Items for the scope Select: base-ui resolves the trigger label from the
   * `items` prop (the children only render the popup), so values like
   * `celula:X` / `group:<id>` need their human labels here.
   */
  const scopeItems = useMemo(
    () => [
      { value: "all", label: "Todas" },
      ...celulas.map((c) => ({ value: `celula:${c}`, label: c })),
      ...groups.map((g) => ({ value: `group:${g.id}`, label: g.name })),
    ],
    [celulas, groups],
  )

  async function unassign(assignmentId: string) {
    setRemovingId(assignmentId)
    const result = await unassignTaskAction(assignmentId)
    setRemovingId(null)
    if (result.ok) {
      toast.success("Tarea desasignada")
      onChanged?.()
    } else {
      toast.error(result.error)
    }
  }

  async function move(assignmentId: string, direction: "up" | "down") {
    setMovingId(assignmentId)
    const result = await reorderPersonAssignmentAction(assignmentId, direction)
    setMovingId(null)
    if (result.ok) {
      onChanged?.()
    } else {
      toast.error(result.error)
    }
  }

  const people = useMemo(() => {
    const seen = new Map<string, string>()
    for (const row of visibleSummary.assignments) {
      if (!seen.has(row.personId)) seen.set(row.personId, row.personName)
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [visibleSummary.assignments])

  const visible = personFilter === "all" ? visibleSummary.assignments : visibleSummary.assignments.filter((r) => r.personId === personFilter)

  // Split into two columns by person: left column gets the first half of
  // the people, right column the second half. Each column lists that
  // person's assignments as a small card.
  const leftPeople = personFilter === "all" ? people.slice(0, Math.ceil(people.length / 2)) : people
  const rightPeople = personFilter === "all" ? people.slice(Math.ceil(people.length / 2)) : []

  function PersonColumn({ entries }: { entries: Array<[string, string]> }) {
    if (entries.length === 0) return null
    return (
      <div className="space-y-4">
        {entries.map(([personId, personName]) => {
          const rows = visible.filter((r) => r.personId === personId)
          return (
            <div key={personId} className="rounded-2xl border border-foreground/10 bg-card p-4">
              <p className="mb-2 flex flex-wrap items-center gap-2 text-sm font-semibold text-foreground">
                {personName}
                {summary.leaveByPerson[personId] ? (
                  <Badge
                    variant="outline"
                    className="border-transparent bg-timeoff-license/10 text-timeoff-license"
                    title={`Licencia oficial: ${summary.leaveByPerson[personId]}`}
                  >
                    Licencia
                  </Badge>
                ) : null}
                {summary.sanctionedByPerson[personId] ? (
                  <Badge
                    variant="outline"
                    className="shrink-0 border-transparent bg-timeoff-sanction/10 text-timeoff-sanction"
                    title="Sanción vigente en la fecha"
                  >
                    Sanción
                  </Badge>
                ) : null}
              </p>
              <ul className="space-y-2">
                {rows.map((row) => {
                  const opened = row.firstOpenedAt !== null
                  return (
                    <li key={row.assignmentId} className="flex flex-wrap items-center gap-2">
                      {opened ? (
                        <CheckCircle2Icon className="size-4 shrink-0 text-green-700 dark:text-green-400" aria-hidden />
                      ) : (
                        <CircleIcon className="size-4 shrink-0 text-muted-foreground/40" aria-hidden />
                      )}
                      <span className="min-w-0 flex-1 truncate text-sm text-foreground">{row.taskTitle}</span>
                      {rows.length > 1 ? (
                        <span className="inline-flex items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => move(row.assignmentId, "up")}
                            disabled={movingId === row.assignmentId}
                            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                            aria-label="Mover arriba"
                            title="Mover arriba"
                          >
                            {movingId === row.assignmentId ? (
                              <Loader2Icon className="size-3 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                            ) : (
                              <ArrowUpIcon className="size-3" aria-hidden />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => move(row.assignmentId, "down")}
                            disabled={movingId === row.assignmentId}
                            className="inline-flex size-6 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
                            aria-label="Mover abajo"
                            title="Mover abajo"
                          >
                            {movingId === row.assignmentId ? (
                              <Loader2Icon className="size-3 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                            ) : (
                              <ArrowDownIcon className="size-3" aria-hidden />
                            )}
                          </button>
                        </span>
                      ) : null}
                      {opened ? (
                        <Badge variant="outline" className="bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300">
                          Abrió a las {toArgTime(new Date(row.firstOpenedAt!))}
                        </Badge>
                      ) : (
                        <Badge variant="outline" className="bg-muted text-muted-foreground">
                          No la abrió
                        </Badge>
                      )}
                      {row.linkChanged ? (
                        <span
                          className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                          title="El link del banco cambió después de asignar: la persona sigue viendo el original."
                        >
                          <TriangleAlertIcon className="size-3" aria-hidden />
                          link cambiado
                        </span>
                      ) : null}
                      {row.assignedByName && row.assignedBy !== currentUsername ? (
                        <Tooltip>
                          <TooltipTrigger
                            render={
                              <span
                                className="inline-flex items-center text-muted-foreground/60 transition-colors hover:text-muted-foreground"
                                aria-label={`Asignado por ${row.assignedByName}`}
                              />
                            }
                          >
                            <UserRoundIcon className="size-3.5" aria-hidden />
                          </TooltipTrigger>
                          <TooltipContent>Asignado por {row.assignedByName}</TooltipContent>
                        </Tooltip>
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
                      <button
                        type="button"
                        onClick={() => unassign(row.assignmentId)}
                        disabled={removingId === row.assignmentId}
                        className="inline-flex items-center gap-1 rounded-full px-1.5 py-0.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-destructive/10 hover:text-destructive disabled:opacity-50"
                        title="Desasignar esta tarea"
                        aria-label={`Desasignar ${row.taskTitle}`}
                      >
                        {removingId === row.assignmentId ? (
                          <Loader2Icon className="size-3 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                        ) : (
                          <XIcon className="size-3" aria-hidden />
                        )}
                        Quitar
                      </button>
                    </li>
                  )
                })}
              </ul>
            </div>
          )
        })}
      </div>
    )
  }

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Resumen del día · {toArgDate(`${summary.assignDate}T12:00:00`)}</AppleCardTitle>
        </div>
      </AppleCardHeader>

      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          {celulas.length > 1 || groups.length > 0 ? (
            <>
              <Label htmlFor="summary-scope" className="text-xs text-muted-foreground">
                Célula / Grupo
              </Label>
              <Select value={scope} onValueChange={(value) => setScope(value ?? "all")} items={scopeItems}>
                <SelectTrigger id="summary-scope" aria-label="Filtrar por célula o grupo" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todas</SelectItem>
                  {celulas.map((c) => (
                    <SelectItem key={`celula:${c}`} value={`celula:${c}`}>
                      {c}
                    </SelectItem>
                  ))}
                  {groups.length > 0 ? (
                    <SelectGroup>
                      <SelectLabel>Grupos</SelectLabel>
                      {groups.map((g) => (
                        <SelectItem key={`group:${g.id}`} value={`group:${g.id}`}>
                          {g.name}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                  ) : null}
                </SelectContent>
              </Select>
            </>
          ) : null}
          {visibleSummary.assignments.length > 0 ? (
            <>
              <Label htmlFor="summary-person" className="text-xs text-muted-foreground">
                Usuario
              </Label>
              <Select value={personFilter} onValueChange={(value) => setPersonFilter(value ?? "all")} items={[{ value: "all", label: "Todos" }, ...people.map(([id, name]) => ({ value: id, label: name }))]}>
                <SelectTrigger id="summary-person" aria-label="Filtrar por usuario" className="w-56">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">Todos</SelectItem>
                  {people.map(([id, name]) => (
                    <SelectItem key={id} value={id}>
                      {name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </>
          ) : null}
        </div>

        {visibleSummary.assignments.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {scopeName ? `Sin asignaciones para esta fecha en ${scopeName}.` : "Sin asignaciones para esta fecha."}
          </p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            <PersonColumn entries={leftPeople} />
            <PersonColumn entries={rightPeople} />
          </div>
        )}
      </div>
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
  celulas = [],
  defaultCelula = null,
  initialCelulaByPerson = {},
  groups = [],
  currentUsername = null,
  onSummaryChange,
  refreshKey = 0,
}: {
  initialSummary: DaySummary
  celulas?: string[]
  defaultCelula?: string | null
  initialCelulaByPerson?: Record<string, string[]>
  groups?: GroupWithMembers[]
  currentUsername?: string | null
  onSummaryChange?: (summary: DaySummary) => void
  refreshKey?: number
}) {
  const [date, setDate] = useState(initialSummary.assignDate || todayISO())
  const [summary, setSummary] = useState(initialSummary)
  const [celulaByPerson, setCelulaByPerson] = useState<Record<string, string[]>>(initialCelulaByPerson)
  const [isPending, startTransition] = useTransition()

  function load(nextDate: string) {
    if (!nextDate) return
    setDate(nextDate)
    startTransition(async () => {
      const result = await getDaySummaryAction(nextDate)
      if (result.ok) {
        setSummary(result.data.summary)
        setCelulaByPerson(result.data.celulaByPerson)
        onSummaryChange?.(result.data.summary)
      } else {
        toast.error(result.error)
      }
    })
  }

  // External refresh trigger (e.g. after assigning a task).
  useEffect(() => {
    if (refreshKey > 0) load(date)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])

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
      <DailyTaskSummary
        summary={summary}
        celulas={celulas}
        celulaByPerson={celulaByPerson}
        defaultCelula={defaultCelula}
        groups={groups}
        currentUsername={currentUsername}
        onChanged={() => load(date)}
      />
    </div>
  )
}
