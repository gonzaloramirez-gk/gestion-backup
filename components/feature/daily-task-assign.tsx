"use client"

import { useState, useTransition } from "react"
import { CheckIcon, ChevronsUpDownIcon, Loader2Icon, PlusIcon, TriangleAlertIcon, UsersIcon, XIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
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
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { assignTasksAction } from "@/lib/actions/daily-tasks"
import type { BankTask } from "@/lib/db/repos/task-bank"
import type { CelulaPerson } from "@/lib/db/repos/people"
import { todayISO } from "@/lib/domain/date"
import { cn } from "@/lib/utils"

/**
 * Asignación por día — switcher de célula (se puede asignar a personas de
 * OTRA célula, spec 3.2), selector de tarea del banco, personas (una, varias
 * o TODAS) y fecha. El snapshot del link se congela al asignar (spec 3.x).
 */
export function DailyTaskAssign({
  tasks,
  celulas,
  peopleByCelula,
  defaultCelula,
  canEdit = true,
  onAssigned,
}: {
  tasks: BankTask[]
  celulas: string[]
  peopleByCelula: Record<string, CelulaPerson[]>
  defaultCelula: string | null
  canEdit?: boolean
  /** Fired after a successful assignment so the summary can refresh. */
  onAssigned?: () => void
}) {
  const [celula, setCelula] = useState(defaultCelula ?? celulas[0] ?? "")
  const [selectedTaskIds, setSelectedTaskIds] = useState<string[]>(tasks[0] ? [tasks[0].id] : [])
  const [taskQuery, setTaskQuery] = useState("")
  const [selected, setSelected] = useState<string[]>([])
  const [assignDate, setAssignDate] = useState(todayISO())
  const [isPending, startTransition] = useTransition()

  const people = peopleByCelula[celula] ?? []

  const allSelected = people.length > 0 && selected.length === people.length

  function togglePerson(personId: string, checked: boolean) {
    setSelected(checked ? [...selected, personId] : selected.filter((id) => id !== personId))
  }

  function toggleAll(checked: boolean) {
    setSelected(checked ? people.map((p) => p.personId) : [])
  }

  function toggleTask(taskId: string) {
    setSelectedTaskIds((ids) => (ids.includes(taskId) ? ids.filter((id) => id !== taskId) : [...ids, taskId]))
  }

  const selectedTasks = tasks.filter((t) => selectedTaskIds.includes(t.id))
  const filteredTasks = tasks.filter((t) => t.title.toLowerCase().includes(taskQuery.trim().toLowerCase()))

  function run(personIds: string[], label: string) {
    startTransition(async () => {
      const result = await assignTasksAction({ taskIds: selectedTaskIds, personIds, assignDate })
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
        // Limpiar la selección tras asignar: badges de tareas y personas,
        // para no tener que deseleccionar a mano en la siguiente tanda.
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
              <Label htmlFor="assign-celula">Célula</Label>
              <Select
                value={celula}
                onValueChange={(value) => {
                  setCelula(value ?? "")
                  setSelected([])
                }}
                items={celulas.map((c) => ({ value: c, label: c }))}
              >
                <SelectTrigger id="assign-celula" aria-label="Célula" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {celulas.map((c) => (
                    <SelectItem key={c} value={c}>
                      {c}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="flex items-end gap-2">
              <Button
                type="button"
                onClick={() => run(selected, "Asignadas")}
                disabled={isPending || selectedTaskIds.length === 0 || selected.length === 0}
                className="flex-1"
              >
                {isPending ? (
                  <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <PlusIcon className="size-4" aria-hidden />
                )}
                Asignar {selectedTaskIds.length} tarea(s) a {selected.length} persona(s)
              </Button>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-foreground/5 pt-3">
            <p className="text-sm font-medium text-foreground">
              Personas de <span className="font-semibold">{celula || "—"}</span>
            </p>
            <label className="flex items-center gap-1.5 text-sm">
              <Checkbox checked={allSelected} onCheckedChange={(checked) => toggleAll(checked === true)} />
              Seleccionar todas
            </label>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => run(people.map((p) => p.personId), "Asignación a todos")}
              disabled={isPending || selectedTaskIds.length === 0 || people.length === 0}
            >
              <UsersIcon className="size-3.5" aria-hidden />
              Asignar a todos ({people.length})
            </Button>
          </div>

          {people.length === 0 ? (
            <p className="rounded-lg bg-foreground/5 px-3 py-2 text-xs text-muted-foreground">
              Esta célula no tiene personas activas vinculadas (members.person_id).
            </p>
          ) : (
            <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
              {people.map((person) => (
                <li key={person.personId}>
                  <label
                    className={cn(
                      "flex cursor-pointer items-center gap-2 rounded-lg border border-foreground/10 px-3 py-2 text-sm transition-colors hover:bg-foreground/5",
                      selected.includes(person.personId) && "border-primary/40 bg-primary/5",
                    )}
                  >
                    <Checkbox
                      checked={selected.includes(person.personId)}
                      onCheckedChange={(checked) => togglePerson(person.personId, checked === true)}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate font-medium text-foreground">{person.displayName}</span>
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
              ))}
            </ul>
          )}
        </div>
      )}
    </AppleCard>
  )
}
