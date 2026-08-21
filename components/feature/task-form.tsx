"use client"

import { useRef, useState, useTransition } from "react"
import { CheckIcon, ChevronsUpDownIcon, FileSpreadsheetIcon, Loader2Icon, PlusIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Textarea } from "@/components/ui/textarea"
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover"
import { ScrollArea } from "@/components/ui/scroll-area"
import { createTaskAction, updateTaskAction } from "@/lib/actions/tasks"
import type { Task, TaskSheetMember } from "@/lib/domain"

type MemberRow = {
  memberId: string
  sheetUser: string
}

/** Selector de miembro de planilla con búsqueda (todos los usuarios, sin PM). */
function MemberSelect({
  value,
  members,
  label,
  onChange,
}: {
  value: string
  members: Array<{ id: string; name: string }>
  label: string
  onChange: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState("")
  const selected = members.find((m) => m.id === value)
  const filtered = members.filter((m) => m.name.toLowerCase().includes(query.trim().toLowerCase()))

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button type="button" variant="outline" role="combobox" aria-label={`${label} miembro`} className="w-48 justify-start font-normal" onClick={() => setOpen((o) => !o)}>
            <span className="min-w-0 flex-1 truncate text-left">{selected?.name ?? "Seleccionar…"}</span>
            <ChevronsUpDownIcon className="size-4 shrink-0 opacity-50" aria-hidden />
          </Button>
        }
      />
      <PopoverContent align="start" side="bottom" sideOffset={6} className="w-72 p-0">
        <div className="border-b border-foreground/10 p-2">
          <Input
            autoFocus
            placeholder="Buscar usuario..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            className="h-8"
          />
        </div>
        <ScrollArea className="max-h-60">
          <ul className="p-1">
            {filtered.length === 0 ? (
              <li className="px-2 py-2 text-sm text-muted-foreground">Sin resultados</li>
            ) : (
              filtered.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    onClick={() => {
                      onChange(m.id)
                      setOpen(false)
                      setQuery("")
                    }}
                    className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-sm text-left transition-colors hover:bg-accent hover:text-accent-foreground"
                  >
                    <span className="min-w-0 flex-1 truncate">{m.name}</span>
                    {m.id === value ? <CheckIcon className="size-4 shrink-0 text-primary" aria-hidden /> : null}
                  </button>
                </li>
              ))
            )}
          </ul>
        </ScrollArea>
      </PopoverContent>
    </Popover>
  )
}

type TaskFormProps = {
  /** Select options: own members ∪ already-linked on the task. */
  members: Array<{ id: string; name: string }>
  /** When provided the form edits this task, otherwise it creates one. */
  task?: Task
  /** Member ↔ sheet-user mapping currently stored on the task (edit mode). */
  taskSheetMembers?: TaskSheetMember[]
  /** Called after a successful submit (used to close inline editors). */
  onClose?: () => void
}

/**
 * Create/edit task. When a Google Sheets URL is pasted, the task becomes a
 * "planilla": the server imports the sheet automatically and the form maps
 * each member to their username in the sheet (e.g. Eduardo Cardoso →
 * ext_cardedua) — the mapping is typed by hand, the counting is automatic.
 */
export function TaskForm({ members, task, taskSheetMembers, onClose }: TaskFormProps) {
  const [isPending, startTransition] = useTransition()
  const [title, setTitle] = useState(task?.title ?? "")
  const [sheetUrl, setSheetUrl] = useState(task?.sheetUrl ?? "")
  const [gapThreshold, setGapThreshold] = useState(() =>
    task ? String(Math.round((task.gapThresholdSeconds ?? 120) / 60)) : "2",
  )
  const [rows, setRows] = useState<MemberRow[]>(() => {
    if (taskSheetMembers && taskSheetMembers.length > 0) {
      return taskSheetMembers.map((link) => ({ memberId: link.memberId, sheetUser: link.sheetUser }))
    }
    return [{ memberId: members[0]?.id ?? "", sheetUser: "" }]
  })
  const formRef = useRef<HTMLFormElement>(null)
  const formKey = task?.id ?? "create"
  const titleId = `task-title-${formKey}`
  const descriptionId = `task-description-${formKey}`

  function updateRow(index: number, patch: Partial<MemberRow>) {
    setRows((current) => current.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }

  function submit(formData: FormData) {
    const title = String(formData.get("title") ?? "")
    const description = String(formData.get("description") ?? "") || undefined
    const url = sheetUrl.trim() || null
    const gapMinutes = Number(gapThreshold)
    const gapThresholdSeconds = Number.isFinite(gapMinutes) && gapMinutes > 0 ? gapMinutes * 60 : 120
    const sheetMembers = rows.filter((row) => row.memberId && row.sheetUser.trim())

    startTransition(async () => {
      const result = task
        ? await updateTaskAction(task.id, {
            title,
            description: description ?? null,
            sheetUrl: url,
            sheetMembers,
            gapThresholdSeconds,
          })
        : await createTaskAction({ title, description, sheetUrl: url, sheetMembers, gapThresholdSeconds })
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      const { sync } = result.data
      if (sync) {
        if (sync.warning) {
          toast.warning(
            `Tarea ${task ? "actualizada" : "creada"}, pero ${sync.warning.charAt(0).toLowerCase()}${sync.warning.slice(1)}`,
          )
        } else {
          toast.success(
            `Planilla importada: ${sync.countedRows} tareas done de ${sync.totalRows} filas.`,
          )
        }
        const unmatched = Object.keys(sync.unmatchedUsers)
        if (unmatched.length > 0) {
          toast.warning(
            `${unmatched.length} usuario(s) sin mapear: ${unmatched.slice(0, 5).join(", ")}${unmatched.length > 5 ? "…" : ""}`,
          )
        }
      } else {
        toast.success(task ? "Tarea actualizada" : "Tarea creada")
      }
      if (!task) {
        formRef.current?.reset()
        setSheetUrl("")
        setRows([{ memberId: members[0]?.id ?? "", sheetUser: "" }])
      }
      onClose?.()
    })
  }

  const hasSheet = Boolean(sheetUrl.trim())
  const valid = Boolean(title.trim()) && (!hasSheet || rows.some((row) => row.memberId && row.sheetUser.trim()))

  return (
    <form
      ref={formRef}
      action={submit}
      className="grid gap-4 rounded-2xl bg-muted/40 p-4"
    >
      <div className="space-y-1.5">
        <Label htmlFor={titleId}>Título</Label>
        <Input
          id={titleId}
          name="title"
          required
          value={title}
          onChange={(event) => setTitle(event.target.value)}
          placeholder="Qué hay que hacer…"
        />
      </div>

      <div className="space-y-1.5">
        <Label htmlFor={descriptionId}>Descripción</Label>
        <Textarea
          id={descriptionId}
          name="description"
          defaultValue={task?.description ?? ""}
          placeholder="Contexto opcional…"
          rows={2}
        />
      </div>

      <div className="space-y-2 border-t border-foreground/5 pt-3">
        <div className="flex items-center gap-2">
          <FileSpreadsheetIcon className="size-4 text-muted-foreground" aria-hidden />
          <Label htmlFor={`task-sheet-${formKey}`} className="text-sm font-semibold">
            Planilla de Google Sheets (opcional)
          </Label>
        </div>
        <p className="text-xs text-muted-foreground">
          Pegá la URL pública de la hoja y el sistema importa los conteos automáticamente
          (filas con estado <span className="font-medium text-foreground">done</span>, con
          desglose por resultado).
        </p>
        <Input
          id={`task-sheet-${formKey}`}
          value={sheetUrl}
          onChange={(event) => setSheetUrl(event.target.value)}
          placeholder="https://docs.google.com/spreadsheets/d/…"
          inputMode="url"
        />
      </div>

      {hasSheet ? (
        <div className="space-y-1.5">
          <Label htmlFor={`task-gap-${formKey}`}>Umbral de bache (minutos)</Label>
          <Input
            id={`task-gap-${formKey}`}
            type="number"
            min={1}
            value={gapThreshold}
            onChange={(event) => setGapThreshold(event.target.value)}
            className="w-32"
          />
          <p className="text-xs text-muted-foreground">
            Gaps menores a este tiempo no se cuentan como baches. Default: 2 min (planillas de ritmo rápido, usá 1).
          </p>
        </div>
      ) : null}

      {hasSheet ? (
        <div className="space-y-2 border-t border-foreground/5 pt-3">
          <Label className="text-sm font-semibold">Miembros que trabajan en la planilla</Label>
          <div className="space-y-2">
            {rows.map((row, index) => (
              <div key={index} className="flex items-center gap-2">
                <MemberSelect
                  value={row.memberId}
                  members={members}
                  label={`Miembro ${index + 1}`}
                  onChange={(memberId) => updateRow(index, { memberId })}
                />
                <Input
                  value={row.sheetUser}
                  onChange={(event) => updateRow(index, { sheetUser: event.target.value })}
                  placeholder="Usuario en la planilla (ej: ext_cardedua)"
                  className="flex-1"
                />
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label="Quitar miembro"
                  disabled={rows.length === 1}
                  onClick={() => setRows((current) => current.filter((_, i) => i !== index))}
                >
                  <Trash2Icon className="size-4" />
                </Button>
              </div>
            ))}
          </div>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRows((current) => [...current, { memberId: members[0]?.id ?? "", sheetUser: "" }])}
          >
            <PlusIcon className="size-4" aria-hidden />
            Agregar miembro
          </Button>
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <Button type="submit" disabled={isPending || !valid}>
          {isPending ? (
            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
          ) : task ? (
            "Guardar cambios"
          ) : (
            "Crear tarea"
          )}
        </Button>
        {onClose ? (
          <Button type="button" variant="ghost" onClick={onClose}>
            Cancelar
          </Button>
        ) : null}
      </div>
    </form>
  )
}
