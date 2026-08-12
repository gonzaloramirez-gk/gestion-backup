"use client"

import { useState, useTransition } from "react"
import { ExternalLinkIcon, Loader2Icon, PencilIcon, PlusIcon, ShieldIcon, TriangleAlertIcon, Trash2Icon, UsersIcon } from "lucide-react"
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
import { createBankTaskAction, deleteBankTaskAction, updateBankTaskAction } from "@/lib/actions/daily-tasks"
import type { BankTask } from "@/lib/db/repos/task-bank"
import type { LinkHealth } from "@/lib/services/daily-tasks"
import { cn } from "@/lib/utils"

type BankFormState = {
  title: string
  link: string
  description: string
  scope: "shared" | "private"
}

const EMPTY_FORM: BankFormState = { title: "", link: "", description: "", scope: "shared" }

function healthLabel(health: LinkHealth): string {
  switch (health) {
    case "malformed":
      return "El link no es una URL válida"
    case "unreachable":
      return "El link no responde (¿URL rota?)"
    default:
      return ""
  }
}

/**
 * Banco de tareas diarias — tabla + diálogo de alta/edición con toggle de
 * alcance (shared: cualquier supervisor; private: solo el creador). El
 * warning de link roto (spec 2.2) se muestra sin bloquear nada.
 */
export function DailyTaskBank({
  tasks,
  linkHealth = {},
  canEdit = true,
}: {
  tasks: BankTask[]
  linkHealth?: Record<string, LinkHealth>
  canEdit?: boolean
}) {
  const [isPending, startTransition] = useTransition()
  const [formOpen, setFormOpen] = useState(false)
  const [editing, setEditing] = useState<BankTask | null>(null)
  const [form, setForm] = useState<BankFormState>(EMPTY_FORM)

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

      {tasks.length === 0 ? (
        <div className="flex flex-col items-center gap-2 py-8 text-center">
          <UsersIcon className="size-6 text-muted-foreground" aria-hidden />
          <p className="text-sm text-muted-foreground">
            Todavía no hay tareas en el banco — creá la primera.
          </p>
        </div>
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
          {tasks.map((task) => {
            const health = linkHealth[task.id] ?? "unknown"
            const healthText = healthLabel(health)
            return (
              <li
                key={task.id}
                className="flex flex-col gap-3 rounded-2xl border border-foreground/10 bg-card p-4 shadow-sm transition-shadow hover:shadow-md"
              >
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <p className="min-w-0 text-sm font-semibold leading-snug text-foreground">{task.title}</p>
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

                {task.description ? (
                  <p className="whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
                    {task.description}
                  </p>
                ) : null}

                {healthText ? (
                  <p className="flex items-center gap-1 text-xs font-medium text-amber-700 dark:text-amber-400">
                    <TriangleAlertIcon className="size-3 shrink-0" aria-hidden />
                    {healthText}
                  </p>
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
                      <Button type="button" variant="ghost" size="xs" onClick={() => openEdit(task)} disabled={isPending}>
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
                            <AlertDialogAction variant="destructive" onClick={() => remove(task)}>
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
          })}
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
              <Label htmlFor="bank-description">Descripción (opcional)</Label>
              <Textarea
                id="bank-description"
                value={form.description}
                onChange={(e) => setForm({ ...form, description: e.target.value })}
                rows={2}
                placeholder="Contexto o instrucciones para la persona"
                maxLength={400}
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
