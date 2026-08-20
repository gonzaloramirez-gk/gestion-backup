"use client"

import { useState, useTransition } from "react"
import { ExternalLinkIcon, Loader2Icon, PencilIcon, PlusIcon, SearchIcon, ShieldIcon, Trash2Icon, UsersIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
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
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  Popover,
  PopoverContent,
  PopoverDescription,
  PopoverHeader,
  PopoverTitle,
  PopoverTrigger,
} from "@/components/ui/popover"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { ScrollArea } from "@/components/ui/scroll-area"
import { createBankTaskAction, deleteBankTaskAction, updateBankTaskAction } from "@/lib/actions/daily-tasks"
import type { BankTask } from "@/lib/db/repos/task-bank"
import { cn } from "@/lib/utils"

type BankFormState = {
  title: string
  link: string
  description: string
  scope: "shared" | "private"
}

const EMPTY_FORM: BankFormState = { title: "", link: "", description: "", scope: "shared" }

/** Card del banco con los criterios en un popover (no deforma la grilla). */
function BankTaskCard({
  task,
  canEdit,
  isPending,
  onEdit,
  onRemove,
}: {
  task: BankTask
  canEdit: boolean
  isPending: boolean
  onEdit: (task: BankTask) => void
  onRemove: (task: BankTask) => void
}) {
  const hasCriteria = Boolean(task.description?.trim())
  return (
    <li className="flex flex-col gap-3 rounded-2xl border border-foreground/10 bg-card p-4 shadow-sm transition-shadow hover:shadow-md">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 text-sm font-semibold leading-snug text-foreground">{task.title}</p>
        <div className="flex shrink-0 items-center gap-1">
          <Badge
            variant="outline"
            role="img"
            title={task.scope === "shared" ? "Compartida" : "Privada"}
            aria-label={task.scope === "shared" ? "Compartida" : "Privada"}
            className={cn(
              "shrink-0",
              task.scope === "shared"
                ? "bg-sky-500/10 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300"
                : "bg-violet-500/10 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300",
            )}
          >
            {task.scope === "shared" ? (
              <UsersIcon className="size-3" aria-hidden />
            ) : (
              <ShieldIcon className="size-3" aria-hidden />
            )}
          </Badge>
        </div>
      </div>

      {hasCriteria ? (
        <Popover>
          <PopoverTrigger
            render={
              <span className="inline-flex w-fit cursor-pointer items-center gap-1 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground">
                Criterios
              </span>
            }
          />
          <PopoverContent align="start" side="bottom" sideOffset={6} className="w-80">
            <PopoverHeader>
              <PopoverTitle>{task.title}</PopoverTitle>
            </PopoverHeader>
            <PopoverDescription className="whitespace-pre-line leading-relaxed">
              <ScrollArea className="max-h-40">
                {task.description}
              </ScrollArea>
            </PopoverDescription>
          </PopoverContent>
        </Popover>
      ) : null}

      <div className="mt-auto flex items-center justify-between gap-2 pt-1">
        <a
          href={task.link}
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Abrir"
          title="Abrir"
          className="inline-flex size-8 shrink-0 items-center justify-center rounded-lg text-primary transition-colors hover:bg-primary/10 hover:text-primary"
        >
          <ExternalLinkIcon className="size-3.5" aria-hidden />
        </a>

        {canEdit ? (
          <div className="flex shrink-0 items-center gap-0.5">
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              onClick={() => onEdit(task)}
              disabled={isPending}
              aria-label="Editar"
              title="Editar"
            >
              <PencilIcon className="size-3.5" aria-hidden />
            </Button>
            <AlertDialog>
              <AlertDialogTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    className="text-destructive hover:text-destructive"
                    disabled={isPending}
                    aria-label="Eliminar"
                    title="Eliminar"
                  />
                }
              >
                <Trash2Icon className="size-3.5" aria-hidden />
              </AlertDialogTrigger>
              <AlertDialogContent size="sm">
                <AlertDialogHeader>
                  <AlertDialogTitle>¿Eliminar esta tarea del banco?</AlertDialogTitle>
                  <AlertDialogDescription>
                    También se borran sus asignaciones y el historial de aperturas. No se puede deshacer.
                  </AlertDialogDescription>
                </AlertDialogHeader>
                <AlertDialogFooter>
                  <AlertDialogCancel>Cancelar</AlertDialogCancel>
                  <AlertDialogAction variant="destructive" onClick={() => onRemove(task)}>
                    Eliminar
                  </AlertDialogAction>
                </AlertDialogFooter>
              </AlertDialogContent>
            </AlertDialog>
          </div>
        ) : null}
      </div>
    </li>
  )
}

/**
 * Banco de tareas diarias — tabla + diálogo de alta/edición con toggle de
 * alcance (shared: cualquier supervisor; private: solo el creador). El
 * warning de link roto (spec 2.2) se muestra sin bloquear nada.
 */
export function DailyTaskBank({
  tasks,
  canEdit = true,
}: {
  tasks: BankTask[]
  canEdit?: boolean
}) {
  const [isPending, startTransition] = useTransition()
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<BankTask | null>(null)
  const [form, setForm] = useState<BankFormState>(EMPTY_FORM)
  const [query, setQuery] = useState("")

  const visibleTasks = tasks.filter((t) => t.title.toLowerCase().includes(query.trim().toLowerCase()))

  function openCreate() {
    setEditing(null)
    setForm(EMPTY_FORM)
    setFormOpen(true)
  }

  function openEdit(task: BankTask) {
    setEditing(task)
    setForm({
      title: task.title,
      link: task.link,
      description: task.description ?? "",
      scope: task.scope,
    })
    setFormOpen(true)
  }

  function submit() {
    if (editing) {
      startTransition(async () => {
        const result = await updateBankTaskAction(editing.id, {
          title: form.title,
          link: form.link,
          description: form.description || null,
          scope: form.scope,
        })
        if (result.ok) {
          toast.success("Tarea actualizada")
          setFormOpen(false)
        } else {
          toast.error(result.error)
        }
      })
    } else {
      startTransition(async () => {
        const result = await createBankTaskAction({
          title: form.title,
          link: form.link,
          description: form.description || undefined,
          scope: form.scope,
        })
        if (result.ok) {
          toast.success("Tarea creada en el banco")
          setFormOpen(false)
          setForm(EMPTY_FORM)
        } else {
          toast.error(result.error)
        }
      })
    }
  }

  function remove(task: BankTask) {
    startTransition(async () => {
      const result = await deleteBankTaskAction(task.id)
      if (result.ok) toast.success("Tarea eliminada")
      else toast.error(result.error)
    })
  }

  return (
    <AppleCard>
      <AppleCardHeader>
        <div>
          <AppleCardTitle>Banco de tareas</AppleCardTitle>
          <AppleCardDescription>
            {canEdit
              ? "Las tareas que se asignan por día. Compartida: la ve cualquier supervisor. Privada: solo vos."
              : "Vista de solo lectura."}
          </AppleCardDescription>
        </div>
        {canEdit ? (
          <Button type="button" size="sm" onClick={openCreate} disabled={isPending}>
            <PlusIcon className="size-4" aria-hidden />
            Nueva tarea
          </Button>
        ) : null}
      </AppleCardHeader>

      <div className="relative">
        <SearchIcon className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Buscar tarea..."
          aria-label="Buscar tarea en el banco"
          className="h-9 pl-8"
        />
      </div>

      {visibleTasks.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <UsersIcon className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">
            {tasks.length === 0
              ? "Todavía no hay tareas en el banco — creá la primera."
              : "No hay tareas que coincidan con tu búsqueda."}
          </p>
        </div>
      ) : (
          <ul className="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {visibleTasks.map((task) => (
              <BankTaskCard
                key={task.id}
                task={task}
                canEdit={canEdit}
                isPending={isPending}
                onEdit={openEdit}
                onRemove={remove}
              />
            ))}
          </ul>
      )}

      {canEdit ? (
        <Dialog open={formOpen} onOpenChange={(open) => setFormOpen(open)}>
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{editing ? "Editar tarea" : "Nueva tarea"}</DialogTitle>
              <DialogDescription>
                {editing
                  ? "Actualizá los datos de la tarea del banco."
                  : "Agregá una tarea al banco para asignar por día."}
              </DialogDescription>
            </DialogHeader>

            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bank-title">Título</Label>
                <Input
                  id="bank-title"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                  placeholder="Ej: Llamar 20 clientes del M6"
                  maxLength={120}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bank-link">Link de la tarea (AppScript)</Label>
                <Input
                  id="bank-link"
                  value={form.link}
                  onChange={(e) => setForm({ ...form, link: e.target.value })}
                  placeholder="https://script.google.com/..."
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bank-scope">Alcance</Label>
                <Select
                  value={form.scope}
                  onValueChange={(value) => setForm({ ...form, scope: (value as "shared" | "private") ?? "shared" })}
                  items={[
                    { value: "shared", label: "Compartida — la ve todo supervisor" },
                    { value: "private", label: "Privada — solo yo" },
                  ]}
                >
                  <SelectTrigger id="bank-scope" aria-label="Alcance" className="w-full">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="shared">Compartida — la ve todo supervisor</SelectItem>
                    <SelectItem value="private">Privada — solo yo</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="bank-description">Criterios / requisitos (opcional)</Label>
                <Textarea
                  id="bank-description"
                  value={form.description}
                  onChange={(e) => setForm({ ...form, description: e.target.value })}
                  rows={5}
                  placeholder="Detallá acá los requisitos, pasos o criterios de la tarea (se ven en el desplegable de la card)"
                  maxLength={4000}
                />
              </div>
            </div>

            <DialogFooter>
              <Button type="button" variant="ghost" size="sm" onClick={() => setFormOpen(false)} disabled={isPending}>
                Cancelar
              </Button>
              <Button type="button" onClick={submit} disabled={isPending || !form.title.trim() || !form.link.trim()}>
                {isPending ? (
                  <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <PlusIcon className="size-4" aria-hidden />
                )}
                {editing ? "Guardar cambios" : "Crear tarea"}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </AppleCard>
  )
}
