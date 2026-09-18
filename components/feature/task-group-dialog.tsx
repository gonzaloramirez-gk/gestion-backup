"use client"

import { useState, useTransition } from "react"
import { Loader2Icon, RefreshCwIcon, SearchIcon, Trash2Icon, TriangleAlertIcon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import {
  createGroupAction,
  deleteGroupAction,
  getWeekendRosterForDateAction,
  updateGroupAction,
} from "@/lib/actions/daily-tasks"
import type { CelulaPerson } from "@/lib/db/repos/people-switch"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups-switch"

type RosterDay = "saturday" | "sunday"

type TaskGroupDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  mode: "create" | "edit"
  initialGroup?: GroupWithMembers
  globalPeople: CelulaPerson[]
  /** Effective guardias weekend (ISO dates) for the in-modal roster sync. */
  weekend: { saturday: string; sunday: string }
  onSaved: () => void
}

/**
 * Create / edit a task group (shared editing — any supervisor can
 * create/rename/edit/delete any group). The member list reuses the caller's
 * global people (every celula, deduped) — zero extra queries (design D8). In
 * edit mode an inline-confirmed delete is offered, plus a guardias roster
 * sync that works for ANY open group (no name inference, no creation): a
 * Sábado/Domingo toggle picks the effective date, fetching copies the saved
 * roster over the checked list in REPLACE mode, and ids with no people row
 * are listed for manual matching. AssignTasks still resolves ACTIVE members
 * at assign time, so deleting/editing here never touches past assignments.
 */
export function TaskGroupDialog({
  open,
  onOpenChange,
  mode,
  initialGroup,
  globalPeople,
  weekend,
  onSaved,
}: TaskGroupDialogProps) {
  const [name, setName] = useState("")
  const [selected, setSelected] = useState<string[]>([])
  const [query, setQuery] = useState("")
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [isPending, startTransition] = useTransition()
  const [rosterDay, setRosterDay] = useState<RosterDay>("saturday")
  const [roster, setRoster] = useState<{ day: RosterDay; matched: string[]; unrecognized: string[] } | null>(null)
  const [isFetching, startFetch] = useTransition()

  // Re-sync the form whenever the dialog (re)opens for a target. Adjusted
  // during render (React docs pattern — "storing information from previous
  // renders", not an effect): setState is conditional on the open prop
  // changing, so React re-renders before committing.
  const [prevOpen, setPrevOpen] = useState(open)
  if (open !== prevOpen) {
    setPrevOpen(open)
    if (open) {
      setName(initialGroup?.name ?? "")
      setSelected(initialGroup?.members.map((m) => m.personId) ?? [])
      setQuery("")
      setConfirmDelete(false)
      setRosterDay("saturday")
      setRoster(null)
    }
  }

  const filteredPeople = globalPeople.filter((p) => {
    const q = query.trim().toLowerCase()
    if (!q) return true
    return (
      p.displayName.toLowerCase().includes(q) ||
      (p.email ?? "").toLowerCase().includes(q)
    )
  })

  function togglePerson(personId: string, checked: boolean) {
    setSelected(checked ? [...selected, personId] : selected.filter((id) => id !== personId))
  }

  function selectRosterDay(day: RosterDay) {
    setRosterDay(day)
    // A day switch invalidates the previous fetch — never show a stale list.
    setRoster(null)
  }

  /**
   * Copy the saved guardias roster of the toggled day over the checked list
   * (REPLACE mode — manual extras are dropped from the selection, not from
   * the DB). The user reviews the checked list and presses Guardar; the
   * existing submit still enforces ≥1 real person. An empty day keeps the
   * current selection untouched.
   */
  function fetchRoster() {
    if (!initialGroup) return
    const day = rosterDay
    const date = day === "saturday" ? weekend.saturday : weekend.sunday
    const dayLabel = day === "saturday" ? "sábado" : "domingo"
    startFetch(async () => {
      const result = await getWeekendRosterForDateAction(date)
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      const { matched, unrecognized } = result.data
      setRoster({ day, matched, unrecognized })
      if (matched.length === 0) {
        toast.warning("No hay fijos guardados para ese día en guardias — guardá el armado del finde primero.")
        return
      }
      setSelected(matched)
      toast.success(
        unrecognized.length > 0
          ? `Se copiaron ${matched.length} persona(s) del ${dayLabel}; ${unrecognized.length} sin reconocer abajo`
          : `Se copiaron ${matched.length} persona(s) del ${dayLabel}`,
      )
    })
  }

  function close() {
    if (!isPending) onOpenChange(false)
  }

  function handleSubmit() {
    startTransition(async () => {
      if (mode === "create") {
        const result = await createGroupAction({ name, personIds: selected })
        if (result.ok) {
          toast.success("Grupo creado")
          onSaved()
        } else {
          toast.error(result.error)
        }
      } else if (initialGroup) {
        const result = await updateGroupAction(initialGroup.id, { name, personIds: selected })
        if (result.ok) {
          toast.success("Grupo actualizado")
          onSaved()
        } else {
          toast.error(result.error)
        }
      }
    })
  }

  function handleDelete() {
    if (!initialGroup) return
    startTransition(async () => {
      const result = await deleteGroupAction(initialGroup.id)
      if (result.ok) {
        toast.success("Grupo borrado")
        onSaved()
      } else {
        toast.error(result.error)
      }
    })
  }

  return (
    <Dialog open={open} onOpenChange={(o) => (o ? onOpenChange(true) : close())}>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{mode === "edit" ? "Editar grupo" : "Nuevo grupo"}</DialogTitle>
          <DialogDescription>
            Agrupá personas de cualquier célula para asignarlas juntas en un click desde el selector de asignación.
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="group-name">Nombre del grupo</Label>
            <Input
              id="group-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="Ej: Mesa 1"
              disabled={isPending}
            />
          </div>

          <div className="flex flex-col gap-1.5">
            <Label>Miembros</Label>
            {globalPeople.length === 0 ? (
              <p className="rounded-lg bg-foreground/5 px-3 py-2 text-xs text-muted-foreground">
                No hay personas disponibles.
              </p>
            ) : (
              <>
                <div className="relative">
                  <SearchIcon
                    className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground"
                    aria-hidden
                  />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Buscar miembro..."
                    className="pl-8"
                    disabled={isPending}
                  />
                </div>
                <ScrollArea className="max-h-60 rounded-lg border border-foreground/10 p-1">
                  {filteredPeople.length === 0 ? (
                    <p className="px-2 py-2 text-sm text-muted-foreground">Sin resultados</p>
                  ) : (
                    <ul className="space-y-1">
                      {filteredPeople.map((person) => (
                        <li key={person.personId}>
                          <label className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-sm transition-colors hover:bg-foreground/5">
                            <Checkbox
                              checked={selected.includes(person.personId)}
                              onCheckedChange={(checked) => togglePerson(person.personId, checked === true)}
                              disabled={isPending}
                              aria-label={person.displayName}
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
                          </label>
                        </li>
                      ))}
                    </ul>
                  )}
                </ScrollArea>
              </>
            )}
          </div>

          {mode === "edit" && initialGroup ? (
            <div className="flex flex-col gap-2 rounded-lg border border-foreground/10 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-medium text-foreground">Copiar armado de guardias</p>
                <div className="flex items-center gap-1" role="group" aria-label="Día de guardias">
                  <Button
                    type="button"
                    variant={rosterDay === "saturday" ? "secondary" : "ghost"}
                    size="sm"
                    className="tabular-nums"
                    onClick={() => selectRosterDay("saturday")}
                    disabled={isFetching || isPending}
                    aria-pressed={rosterDay === "saturday"}
                  >
                    Sáb {Number(weekend.saturday.slice(8, 10))}
                  </Button>
                  <Button
                    type="button"
                    variant={rosterDay === "sunday" ? "secondary" : "ghost"}
                    size="sm"
                    className="tabular-nums"
                    onClick={() => selectRosterDay("sunday")}
                    disabled={isFetching || isPending}
                    aria-pressed={rosterDay === "sunday"}
                  >
                    Dom {Number(weekend.sunday.slice(8, 10))}
                  </Button>
                </div>
              </div>
              <p className="text-xs text-muted-foreground">
                Reemplaza los tildados con los fijos guardados en guardias para ese día. Revisá la lista y presioná
                Guardar.
              </p>
              <div>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={fetchRoster}
                  disabled={isFetching || isPending}
                >
                  {isFetching ? (
                    <Loader2Icon className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                  ) : (
                    <RefreshCwIcon className="size-3.5" aria-hidden />
                  )}
                  Traer armado
                </Button>
              </div>
              {roster && roster.matched.length > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {roster.matched.length} persona(s) del {roster.day === "saturday" ? "sábado" : "domingo"} copiadas a
                  la selección.
                </p>
              ) : null}
              {roster && roster.matched.length === 0 && roster.unrecognized.length === 0 ? (
                <p className="text-xs text-muted-foreground">No hay fijos guardados para ese día en guardias.</p>
              ) : null}
              {roster && roster.unrecognized.length > 0 ? (
                <div className="flex flex-col gap-1">
                  <p className="flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
                    <TriangleAlertIcon className="size-3" aria-hidden />
                    {roster.unrecognized.length} sin reconocer — buscalos por nombre arriba y tildalos a mano
                  </p>
                  <ul className="space-y-0.5">
                    {roster.unrecognized.map((personId) => (
                      <li
                        key={personId}
                        className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-400"
                      >
                        <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
                        <span className="truncate font-mono">{personId}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}
            </div>
          ) : null}
        </div>

        <div className="flex items-center justify-between gap-2 pt-1">
          {mode === "edit" && initialGroup ? (
            confirmDelete ? (
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">¿Borrar el grupo?</span>
                <Button type="button" variant="destructive" size="sm" onClick={handleDelete} disabled={isPending}>
                  {isPending ? <Loader2Icon className="size-4 animate-spin" /> : "Sí, borrar"}
                </Button>
                <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDelete(false)} disabled={isPending}>
                  Cancelar
                </Button>
              </div>
            ) : (
              <Button type="button" variant="outline" size="sm" onClick={() => setConfirmDelete(true)} disabled={isPending}>
                <Trash2Icon className="size-4" aria-hidden />
                Borrar grupo
              </Button>
            )
          ) : (
            <span />
          )}

          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" onClick={close} disabled={isPending}>
              Cancelar
            </Button>
            <Button type="button" onClick={handleSubmit} disabled={isPending || name.trim().length === 0}>
              {isPending ? <Loader2Icon className="size-4 animate-spin" /> : mode === "edit" ? "Guardar" : "Crear grupo"}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
