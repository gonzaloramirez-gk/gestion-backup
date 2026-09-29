"use client"

import { useEffect, useMemo, useRef, useState, useTransition } from "react"
import { CheckIcon, ChevronsUpDownIcon, Loader2Icon, PencilIcon, PlusIcon, TriangleAlertIcon, UsersIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
} from "@/components/ui/select"
import { assignTasksAction, getLeaveByPersonForDateAction, getSanctionByPersonForDateAction } from "@/lib/actions/daily-tasks"
import type { BankTask } from "@/lib/db/repos/task-bank-switch"
import type { CelulaPerson } from "@/lib/db/repos/people-switch"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups-switch"
import { isISODate, todayISO } from "@/lib/domain/date"
import { cn } from "@/lib/utils"
import { TaskGroupDialog } from "@/components/feature/task-group-dialog"

type Source = { kind: "celula" | "group"; value: string }

/**
 * Asignación por día — switcher de célula/grupo (spec 3.x / design D7): el
 * selector ofrece optgroups "Células | Grupos"; al elegir un grupo se expande
 * su snapshot de miembros activos y se asigna por el flujo existente vía
 * `groupId` (idempotente, ON CONFLICT DO NOTHING). El service resuelve el
 * grupo server-side y lo INTERSECA con la selección explícita (`personIds`
 * vacío = grupo entero); desmarcar personas asigna solo a las tildadas.
 * El dialog de grupo permite crear/editar sin salir de la vista de asignación;
 * en modo edición además copia el armado de guardias del finde efectivo
 * (Sábado/Domingo) sobre el grupo abierto, en modo REEMPLAZO.
 */
export function DailyTaskAssign({
  tasks,
  celulas,
  peopleByCelula,
  defaultCelula,
  groups,
  globalPeople,
  canEdit = true,
  weekend,
  onAssigned,
}: {
  tasks: BankTask[]
  celulas: string[]
  peopleByCelula: Record<string, CelulaPerson[]>
  defaultCelula: string | null
  groups: GroupWithMembers[]
  globalPeople: CelulaPerson[]
  canEdit?: boolean
  /** Effective guardias weekend the in-modal group sync copies from (ISO dates). */
  weekend: { saturday: string; sunday: string }
  /** Fired after a successful assignment so the summary can refresh. */
  onAssigned?: () => void
}) {
  const [source, setSource] = useState<Source>({ kind: "celula", value: defaultCelula ?? celulas[0] ?? "" })
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>([])
  const [taskQuery, setTaskQuery] = useState("")
  const [selected, setSelected] = useState<string[]>([])
  const [assignDate, setAssignDate] = useState(todayISO())
  const [isPending, startTransition] = useTransition()
  // PersonId -> PF leave_type of the official leave covering a date (same
  // rule the server guard uses). Tagged with the fetched date so a stale map
  // never applies to another date; an invalid assignDate derives to {} with
  // no setState-in-effect. Drives the disabled + badge state below.
  const [leaveState, setLeaveState] = useState<{ date: string; map: Record<string, string> }>({
    date: "",
    map: {},
  })
  const [sanctionState, setSanctionState] = useState<{ date: string; map: Record<string, true> }>({
    date: "",
    map: {},
  })
  const leaveByPerson = leaveState.date === assignDate ? leaveState.map : {}
  const sanctionByPerson = sanctionState.date === assignDate ? sanctionState.map : {}
  const leaveRequestId = useRef(0)
  const [groupDialog, setGroupDialog] = useState<{ open: boolean; mode: "create" | "edit"; group?: GroupWithMembers }>({
    open: false,
    mode: "create",
  })

  // If the selected group was deleted (e.g. from the edit dialog), fall back to
  // the default celula instead of pointing at a missing id. Derived during
  // render (no effect — React "you might not need an effect"): the raw `source`
  // state stays untouched until the user picks again, and every read below
  // uses `effectiveSource`.
  const effectiveSource: Source =
    source.kind === "group" && !groups.some((g) => g.id === source.value)
      ? { kind: "celula", value: defaultCelula ?? celulas[0] ?? "" }
      : source

  const people = effectiveSource.kind === "group"
    ? groups.find((g) => g.id === effectiveSource.value)?.members ?? []
    : peopleByCelula[effectiveSource.value] ?? []
  const selectedGroup = effectiveSource.kind === "group" ? groups.find((g) => g.id === effectiveSource.value) : undefined
  const sourceLabel = effectiveSource.kind === "group" ? selectedGroup?.name ?? "" : effectiveSource.value

  // Every person the picker could show (all celulas + all group members),
  // fetched ONCE per date — never per-person (perf: this view is already
  // query-heavy). Fail-open: a lookup failure leaves everyone selectable and
  // the server throw in assignTasks still guards the write.
  const allPersonIds = useMemo(() => {
    const ids = new Set<string>()
    for (const person of globalPeople) ids.add(person.personId)
    for (const group of groups) for (const member of group.members) ids.add(member.personId)
    return [...ids]
  }, [globalPeople, groups])

  useEffect(() => {
    if (!isISODate(assignDate)) return
    leaveRequestId.current += 1
    const requestId = leaveRequestId.current
    Promise.all([
      getLeaveByPersonForDateAction(assignDate, allPersonIds),
      getSanctionByPersonForDateAction(assignDate, allPersonIds),
    ])
      .then(([leaveResult, sanctionResult]) => {
        if (leaveRequestId.current !== requestId) return
        const leaveMap = leaveResult.ok ? leaveResult.data : {}
        const sanctionMap = sanctionResult.ok ? sanctionResult.data : {}
        setLeaveState({ date: assignDate, map: leaveMap })
        setSanctionState({ date: assignDate, map: sanctionMap })
        // Drop people who just became unselectable so a stale selection can
        // never reach the assign call (defense-in-depth; server still throws).
        setSelected((prev) => prev.filter((id) => !leaveMap[id] && !sanctionMap[id]))
      })
      .catch(() => {
        if (leaveRequestId.current !== requestId) return
        setLeaveState({ date: assignDate, map: {} })
        setSanctionState({ date: assignDate, map: {} })
      })
  }, [assignDate, allPersonIds])

  const isOnLeave = (personId: string): boolean => Boolean(leaveByPerson[personId])
  const isSanctioned = (personId: string): boolean => Boolean(sanctionByPerson[personId])
  const selectablePeople = people.filter((person) => !isOnLeave(person.personId) && !isSanctioned(person.personId))
  const allSelected = selectablePeople.length > 0 && selectablePeople.every((person) => selected.includes(person.personId))

  function togglePerson(personId: string, checked: boolean) {
    if (isOnLeave(personId) || isSanctioned(personId)) return
    setSelected(checked ? [...selected, personId] : selected.filter((id) => id !== personId))
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? selectablePeople.map((p) => p.personId) : [])
  }

  function toggleTask(taskId: string) {
    setSelectedTaskIds((ids) => (ids.includes(taskId) ? ids.filter((id) => id !== taskId) : [...ids, taskId]))
  }

  const selectedTasks = tasks.filter((t) => selectedTaskIds.includes(t.id))
  const filteredTasks = tasks.filter((t) => t.title.toLowerCase().includes(taskQuery.trim().toLowerCase()))

  function run(label: string, overridePersonIds?: string[]) {
    startTransition(async () => {
      // Group mode: the service resolves the group's active members at assign
      // time (design D10) and INTERSECTS them with the explicit selection
      // (empty selection = whole group, same as "Asignar a todos").
      const personIds = (overridePersonIds ?? selected).filter((id) => !isOnLeave(id) && !isSanctioned(id))
      if (personIds.length === 0) {
        toast.error(`Everyone selected is unavailable on ${assignDate} (leave or sanction) — nothing to assign`)
        return
      }
      const result = await assignTasksAction({
        taskIds: selectedTaskIds,
        personIds,
        assignDate,
        ...(effectiveSource.kind === "group" ? { groupId: effectiveSource.value } : {}),
      })
      if (result.ok) {
        if (result.data.assigned === 0) {
          toast.info("Todas ya estaban asignadas para esa fecha")
        } else {
          toast.success(`${label}: ${result.data.assigned} asignada(s)`, {
            description:
              result.data.skipped > 0 ? `${result.data.skipped} ya estaban asignadas y se omitieron` : undefined,
          })
          onAssigned?.()
        }
        // Limpiar la selección tras asignar para no deseleccionar a mano.
        setSelectedTaskIds([])
        setSelected([])
      } else {
        toast.error(result.error)
      }
    })
  }

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Asignar tareas</AppleCardTitle>
          <AppleCardDescription>
            Una persona puede tener varias tareas por día; la misma tarea a la misma persona el mismo día no se duplica.
          </AppleCardDescription>
        </div>
      </AppleCardHeader>

      {!canEdit ? (
        <p className="text-sm text-muted-foreground">La PM solo observa: la asignación la hace cada supervisor.</p>
      ) : (
        <div className="space-y-4">
          <div className="grid gap-4 sm:grid-cols-2">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="assign-task">Tarea del banco</Label>
              <Popover>
                <PopoverTrigger
                  render={
                    <Button type="button" variant="outline" role="combobox" aria-label="Seleccionar tareas del banco" className="justify-start font-normal" disabled={isPending}>
                      <span className="min-w-0 flex-1 truncate text-left">
                        {selectedTasks.length === 0
                          ? "Seleccionar tareas del banco..."
                          : `${selectedTasks.length} tarea(s) seleccionada(s)`}
                      </span>
                      <ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" aria-hidden />
                    </Button>
                  }
                />
                <PopoverContent align="start" side="bottom" sideOffset={6} className="w-80 p-0">
                  <div className="border-b border-foreground/10 p-2">
                    <Input
                      autoFocus
                      placeholder="Buscar tarea..."
                      value={taskQuery}
                      onChange={(e) => setTaskQuery(e.target.value)}
                      className="h-8"
                    />
                  </div>
                  <ScrollArea className="max-h-60">
                    <ul className="p-1">
                      {filteredTasks.length === 0 ? (
                        <li className="px-2 py-2 text-sm text-muted-foreground">Sin resultados</li>
                      ) : (
                        filteredTasks.map((t) => {
                          const isSelected = selectedTaskIds.includes(t.id)
                          return (
                            <li key={t.id}>
                              <button
                                type="button"
                                onClick={() => toggleTask(t.id)}
                                aria-pressed={isSelected}
                                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-left transition-colors hover:bg-accent hover:text-accent-foreground"
                              >
                                <span className="min-w-0 flex-1 truncate">{t.title}</span>
                                {isSelected ? <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden /> : null}
                              </button>
                            </li>
                          )
                        })
                      )}
                    </ul>
                  </ScrollArea>
                </PopoverContent>
              </Popover>
              {selectedTasks.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 pt-1" aria-label="Tareas seleccionadas">
                  {selectedTasks.map((t) => (
                    <span
                      key={t.id}
                      className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2.5 py-1 text-xs font-medium text-primary"
                    >
                      {t.title}
                      <button
                        type="button"
                        onClick={() => toggleTask(t.id)}
                        aria-label={`Quitar ${t.title}`}
                        className="text-primary/70 transition-colors hover:text-primary"
                      >
                        <XIcon className="size-3" aria-hidden />
                      </button>
                    </span>
                  ))}
                </div>
              ) : null}
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="assign-date">Fecha</Label>
              <Input
                id="assign-date"
                type="date"
                value={assignDate}
                onChange={(e) => setAssignDate(e.target.value)}
              />
            </div>

            <div className="flex flex-col gap-1.5">
              <Label htmlFor="assign-source">Célula o grupo</Label>
              <div className="flex items-center gap-2">
                <Select
                  value={effectiveSource.value}
                  onValueChange={(value) => {
                    const group = groups.find((g) => g.id === value)
                    if (group) {
                      setSource({ kind: "group", value: group.id })
                      setSelected(group.members.map((m) => m.personId).filter((id) => !isOnLeave(id) && !isSanctioned(id)))
                    } else {
                      setSource({ kind: "celula", value: value ?? "" })
                      setSelected([])
                    }
                  }}
                >
                  <SelectTrigger id="assign-source" aria-label="Célula o grupo" className="w-full">
                    {effectiveSource.kind === "group" ? `Grupo: ${sourceLabel}` : effectiveSource.value}
                  </SelectTrigger>
                  <SelectContent className="max-h-60">
                    <SelectGroup>
                      <SelectLabel>Células</SelectLabel>
                      {celulas.map((c) => (
                        <SelectItem key={c} value={c}>
                          {c}
                        </SelectItem>
                      ))}
                    </SelectGroup>
                    {groups.length > 0 ? (
                      <SelectGroup>
                        <SelectLabel>Grupos</SelectLabel>
                        {groups.map((g) => (
                          <SelectItem key={g.id} value={g.id} label={`Grupo: ${g.name}`}>
                            Grupo: {g.name}
                          </SelectItem>
                        ))}
                      </SelectGroup>
                    ) : null}
                  </SelectContent>
                </Select>
                {selectedGroup ? (
                  <div className="flex items-center gap-2">
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label="Editar grupo"
                      onClick={() => setGroupDialog({ open: true, mode: "edit", group: selectedGroup })}
                    >
                      <PencilIcon className="size-4" aria-hidden />
                    </Button>
                    <Button
                      type="button"
                      variant="outline"
                      size="icon-sm"
                      aria-label="Nuevo grupo"
                      onClick={() => setGroupDialog({ open: true, mode: "create" })}
                    >
                      <PlusIcon className="size-4" aria-hidden />
                    </Button>
                  </div>
                ) : (
                  <Button
                    type="button"
                    variant="outline"
                    size="icon-sm"
                    aria-label="Nuevo grupo"
                    onClick={() => setGroupDialog({ open: true, mode: "create" })}
                  >
                    <PlusIcon className="size-4" aria-hidden />
                  </Button>
                )}
              </div>
            </div>

            <div className="flex items-end gap-2">
              <Button
                type="button"
                onClick={() => run("Asignadas")}
                disabled={isPending || selectedTaskIds.length === 0 || (effectiveSource.kind === "celula" && selected.length === 0) || (effectiveSource.kind === "group" && selected.length === 0)}
                className="flex-1"
              >
                {isPending ? (
                  <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <PlusIcon className="size-4" aria-hidden />
                )}
                {effectiveSource.kind === "group" && selected.length === people.length
                  ? `Asignar ${selectedTaskIds.length} tarea(s) al grupo`
                  : `Asignar ${selectedTaskIds.length} tarea(s) a ${selected.length} persona(s)`}
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-foreground/5 pt-3">
            <p className="text-sm font-medium text-foreground">
              Personas de <span className="font-semibold">{sourceLabel || "—"}</span>
            </p>
            {people.length > 0 ? (
              <label className="flex items-center gap-1.5 text-sm">
                <Checkbox checked={allSelected} onCheckedChange={(checked) => toggleAll(checked === true)} />
                Seleccionar todas
              </label>
            ) : null}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => run("Asignación a todos", selectablePeople.map((p) => p.personId))}
              disabled={isPending || selectedTaskIds.length === 0 || selectablePeople.length === 0}
              title={selectablePeople.length < people.length ? "People on leave or sanction are excluded" : undefined}
            >
              <UsersIcon className="size-3.5" aria-hidden />
              Asignar a todos ({selectablePeople.length})
            </Button>
          </div>

          {people.length === 0 ? (
            <p className="rounded-lg bg-foreground/5 px-3 py-2 text-xs text-muted-foreground">
              {effectiveSource.kind === "group"
                ? "Este grupo no tiene miembros activos vinculados."
                : "Esta célula no tiene personas activas vinculadas (members.person_id)."}
            </p>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {people.map((person) => {
                const leaveType = leaveByPerson[person.personId]
                const onLeave = Boolean(leaveType)
                const sanctioned = isSanctioned(person.personId)
                const unavailable = onLeave || sanctioned
                const unavailableHint = onLeave
                  ? `On official leave on ${assignDate}: ${leaveType} — cannot be assigned`
                  : sanctioned
                    ? `Sanctioned on ${assignDate} — cannot be assigned`
                    : undefined
                return (
                <li key={person.personId}>
                  <label
                    aria-disabled={unavailable}
                    title={unavailableHint}
                    className={cn(
                      "flex cursor-pointer items-center gap-2 rounded-lg border border-foreground/10 px-3 py-2 text-sm transition-colors hover:bg-foreground/5",
                      selected.includes(person.personId) && "border-primary/40 bg-primary/5",
                      unavailable && "cursor-not-allowed opacity-60 hover:bg-transparent",
                    )}
                  >
                    <Checkbox
                      checked={selected.includes(person.personId)}
                      onCheckedChange={(checked) => togglePerson(person.personId, checked === true)}
                      disabled={unavailable}
                      aria-label={unavailable ? `${person.displayName} (unavailable, cannot be assigned)` : person.displayName}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="flex items-center gap-1.5">
                        <span className="block truncate font-medium text-foreground">{person.displayName}</span>
                        {onLeave ? (
                          <Badge
                            variant="outline"
                            className="shrink-0 border-transparent bg-timeoff-license/10 text-timeoff-license"
                            title={`Licencia oficial: ${leaveType}`}
                          >
                            Licencia
                          </Badge>
                        ) : null}
                        {sanctioned ? (
                          <Badge
                            variant="outline"
                            className="shrink-0 border-transparent bg-timeoff-sanction/10 text-timeoff-sanction"
                            title="Sanción vigente en la fecha"
                          >
                            Sanción
                          </Badge>
                        ) : null}
                      </span>
                      {person.email ? (
                        <span className="block truncate text-xs text-muted-foreground">{person.email}</span>
                      ) : (
                        <span className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400">
                          <TriangleAlertIcon className="size-3" aria-hidden />
                          sin email — emparejá por nombre
                        </span>
                      )}
                    </span>
                    {selected.includes(person.personId) ? (
                      <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden />
                    ) : null}
                  </label>
                </li>
                )
              })}
            </ul>
          )}
        </div>
      )}

      <TaskGroupDialog
        open={groupDialog.open}
        onOpenChange={(open) => setGroupDialog((d) => ({ ...d, open }))}
        mode={groupDialog.mode}
        initialGroup={groupDialog.group}
        globalPeople={globalPeople}
        weekend={weekend}
        onSaved={() => setGroupDialog((d) => ({ ...d, open: false }))}
      />
    </AppleCard>
  )
}
