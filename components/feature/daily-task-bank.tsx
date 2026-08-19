"use client"

import { useState, useTransition } from "react"
import { ArrowDownIcon, ArrowUpIcon, ExternalLinkIcon, Loader2Icon, PencilIcon, PlusIcon, ShieldIcon, Trash2Icon, UsersIcon } from "lucide-react"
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
import { createBankTaskAction, deleteBankTaskAction, reorderBankTasksAction, updateBankTaskAction } from "@/lib/actions/daily-tasks"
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
  index,
  total,
  onMove,
  moveState,
}: {
  task: BankTask
  canEdit: boolean
  isPending: boolean
  onEdit: (task: BankTask) => void
  onRemove: (task: BankTask) => void
  index: number
  total: number
  onMove: (task: BankTask, direction: "up" | "down") => void
  /** "saving" mientras persiste; "saved" como confirmación efímera. */
  moveState?: "saving" | "saved"
}) {
  const hasCriteria = Boolean(task.description?.trim())
  const isFirst = index === 0
  const isLast = index === total - 1
  const single = total <= 1
  return (
    <li className="flex flex-col gap-3 rounded-2xl border border-foreground/10 bg-card p-4 shadow-sm transition-shadow hover:shadow-md">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="min-w-0 text-sm font-semibold leading-snug text-foreground">{task.title}</p>
        <div className="flex shrink-0 items-center gap-1">
          {canEdit && !single ? (
            <div className="flex items-center gap-0.5" aria-label="Reordenar">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="Mover arriba"
                disabled={isFirst || moveState === "saving"}
                onClick={() => onMove(task, "up")}
              >
                <ArrowUpIcon className="size-3.5" aria-hidden />
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="Mover abajo"
                disabled={isLast || moveState === "saving"}
                onClick={() => onMove(task, "down")}
              >
                <ArrowDownIcon className="size-3.5" aria-hidden />
              </Button>
            </div>
          ) : null}
          <Badge
            variant="outline"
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
            {task.scope === "shared" ? "Compartida" : "Privada"}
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
              {task.description}
            </PopoverDescription>
          </PopoverContent>
        </Popover>
      ) : null}

      <div className="mt-auto flex items-center justify-between gap-2 pt-1">
        <a
          href={task.link}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
        >
          <ExternalLinkIcon className="size-3.5" aria-hidden />
          Abrir
        </a>

        {canEdit ? (
          <div className="flex shrink-0 items-center gap-0.5">
            {moveState === "saving" ? (
              <span className="text-xs font-medium text-muted-foreground">Guardando…</span>
            ) : null}
            {moveState === "saved" ? (
              <span className="text-xs font-medium text-emerald-600 dark:text-emerald-400">Listo</span>
            ) : null}
            <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(task)} disabled={isPending}>
              <PencilIcon className="size-3.5" aria-hidden />
              Editar
            </Button>
            <AlertDialog>
              <AlertDialogTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    className="text-destructive hover:text-destructive"
                    disabled={isPending}
                  />
                }
              >
                <Trash2Icon className="size-3.5" aria-hidden />
                Eliminar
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
  const [movingId, setMovingId] = useState<string | null>(null)
  const [savedId, setSavedId] = useState<string | null>(null)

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

  function move(task: BankTask, direction: "up" | "down") {
    setMovingId(task.id)
    setSavedId(null)
    startTransition(async () => {
      const result = await reorderBankTasksAction(task.id, direction)
      setMovingId(null)
      if (result.ok) {
        setSavedId(task.id)
        setTimeout(() => {
          setSavedId((curr) => (curr === task.id ? null : curr))
        }, 1500)
      } else {
        toast.error(result.error)
      }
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

      {tasks.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <UsersIcon className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">
            Todavía no hay tareas en el banco — creá la primera.
          </p>
        </div>
      ) : (
          <ul className="grid items-start gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {tasks.map((task, index) => (
              <BankTaskCard
                key={task.id}
                task={task}
                canEdit={canEdit}
                isPending={isPending}
                onEdit={openEdit}
                onRemove={remove}
                index={index}
                total={tasks.length}
                onMove={move}
                moveState={movingId === task.id ? "saving" : savedId === task.id ? "saved" : undefined}
              />
            ))}
          </ul>
      )}

      {canEdit && formOpen ? (
        <div className="mt-4 space-y-4 rounded-xl border border-foreground/10 p-4">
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

          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={submit} disabled={isPending || !form.title.trim() || !form.link.trim()}>
              {isPending ? (
                <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
              ) : (
                <PlusIcon className="size-4" aria-hidden />
              )}
              {editing ? "Guardar cambios" : "Crear tarea"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setFormOpen(false)} disabled={isPending}>
              Cancelar
            </Button>
          </div>
        </div>
      ) : null}
    </AppleCard>
  )
}
