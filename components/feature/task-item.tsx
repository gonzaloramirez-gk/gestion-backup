"use client"

import { useState, useTransition } from "react"
import Link from "next/link"
import { ArchiveIcon, ArchiveRestoreIcon, CopyIcon, FileSpreadsheetIcon, PencilIcon, TimerIcon, Trash2Icon } from "lucide-react"
import { toast } from "sonner"

import { Button } from "@/components/ui/button"
import { Badge } from "@/components/ui/badge"
import { TaskForm } from "@/components/feature/task-form"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog"
import { archiveTaskAction, deleteTaskAction, unarchiveTaskAction } from "@/lib/actions/tasks"
import type { Task, TaskSheetMember } from "@/lib/domain"
import { formatArgDateTime, isISODate } from "@/lib/domain/date"
import { useLiveTaskSyncStatus } from "@/components/feature/live-sync-status"

type TaskItemProps = {
  task: Task
  /** Form select options: own members ∪ already-linked (edit prefill). */
  members: Array<{ id: string; name: string }>
  /** Member mapping for the sheet (edit prefill). */
  taskSheetMembers?: TaskSheetMember[]
  /** Global average elapsed time in seconds (from "done" stat rows), or null. */
  avgElapsedSeconds?: number | null
  /** PM cross-tenant view: no edit/delete actions. */
  readOnly?: boolean
  /** Variante archivada: fila compacta con "Desarchivar" (sección "Archivadas"). */
  archived?: boolean
  /**
   * Fuente(s) de la tarea — chips tiny como metadata, SOLO cuando se pasa
   * explícito. /seguimiento muestra UN solo badge junto a la config
   * seleccionada y lo omite acá; /tasks no lo pasa → sin chips, sin cambio
   * visual.
   */
  sources?: TaskSource[]
  /**
   * Variante `bare` para las pills de /seguimiento: MISMA lógica y chrome
   * interior, pero raíz <div> en vez de <li> (la pill ya es el <li> y un
   * <li> anidado sería HTML inválido).
   */
  bare?: boolean
  /**
   * When false, the row content is NOT wrapped in a link to `/tasks/[id]`.
   * Used by the management rows in `/seguimiento`, which stay fully
   * actionable (edit/archive/delete) without navigating away.
   */
  linkToDetail?: boolean
}

/** Fuente de una iniciativa en el listado unificado ("es lo mismo"). */
export type TaskSource = "sheets" | "supabase"

const SOURCE_LABEL: Record<TaskSource, string> = { sheets: "Sheets", supabase: "Supabase" }

/** Chips tiny de fuente (metadata, no sección) — mismo estilo en ambas filas. */
export function TaskSourceChips({ sources }: { sources: TaskSource[] }) {
  return (
    <span className="inline-flex shrink-0 items-center gap-1">
      {sources.map((source) => (
        <span
          key={source}
          className="rounded-full bg-foreground/5 px-1.5 py-px text-[10px] font-medium text-muted-foreground"
        >
          {SOURCE_LABEL[source]}
        </span>
      ))}
    </span>
  )
}

/**
 * One informational task with inline edit and delete (with confirmation).
 * Tasks are central (not tenant-owned): the creator is shown as audit, and
 * the PM view is read-only. Tasks with a linked sheet are fully clickable
 * and jump to their counts view, unless `linkToDetail` is false (management
 * rows in /seguimiento keep the content but do not navigate). Tasks with a
 * sheet can be ARCHIVED: they stop syncing every 5 minutes but keep all
 * history (archived variant shows a compact row with an "Desarchivar" button).
 */
export function TaskItem({ task, members, taskSheetMembers, avgElapsedSeconds, readOnly = false, archived = false, sources, bare = false, linkToDetail = true }: TaskItemProps) {
  const [editing, setEditing] = useState(false)
  const [isPending, startTransition] = useTransition()
  const lastSyncedAt = useLiveTaskSyncStatus(task.id, task.lastSyncedAt)
  const liveTask = lastSyncedAt === task.lastSyncedAt ? task : { ...task, lastSyncedAt }
  // La pill de /seguimiento ya es el <li>: adentro se usa <div>.
  const Root = bare ? "div" : "li"

  function unarchive() {
    startTransition(async () => {
      const result = await unarchiveTaskAction(task.id)
      if (result.ok) {
        toast.success("Iniciativa desarchivada")
      } else {
        toast.error(result.error)
      }
    })
  }

  if (archived) {
    return (
      <Root className="flex items-center justify-between gap-3 rounded-2xl bg-muted/40 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="secondary">Archivada</Badge>
          {linkToDetail ? (
            <Link
              href={`/tasks/${task.id}`}
              aria-label={`Ver detalle de ${task.title}`}
              className="min-w-0 truncate text-sm font-medium text-foreground transition-colors hover:text-primary"
            >
              {task.title}
            </Link>
          ) : (
            <span className="min-w-0 truncate text-sm font-medium text-foreground">{task.title}</span>
          )}
          <span className="shrink-0 text-xs text-muted-foreground">
            {lastSyncedAt
              ? `sincronizada ${new Date(lastSyncedAt).toLocaleDateString("es-AR", { day: "numeric", month: "short" })}`
              : "sin sincronizar"}
          </span>
        </div>
        {!readOnly ? (
          <Button type="button" variant="ghost" size="sm" onClick={unarchive} disabled={isPending}>
            <ArchiveRestoreIcon className="size-4" aria-hidden />
            Desarchivar
          </Button>
        ) : null}
      </Root>
    )
  }

  if (editing) {
    return (
      <div className="py-3">
        <TaskForm task={task} members={members} taskSheetMembers={taskSheetMembers} onClose={() => setEditing(false)} />
      </div>
    )
  }

  return (
    <Root className="flex items-start justify-between gap-3 rounded-2xl bg-muted/40 px-4 py-3">
      {/* Contenido: clickeable completo cuando hay planilla (acción principal). */}
      {task.sheetUrl && linkToDetail ? (
        <Link
          href={`/tasks/${task.id}`}
          aria-label={`Ver detalle de ${task.title}`}
          className="group flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <CardContent task={liveTask} lastSyncedAt={lastSyncedAt} avgElapsedSeconds={avgElapsedSeconds} sources={sources} />
        </Link>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardContent task={task} lastSyncedAt={lastSyncedAt} avgElapsedSeconds={avgElapsedSeconds} sources={sources} />
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1">
        {!readOnly ? (
          <TaskItemActions task={task} members={members} taskSheetMembers={taskSheetMembers} onEdit={() => setEditing(true)} />
        ) : null}
      </div>
    </Root>
  )
}

type TaskItemActionsProps = {
  task: Task
  /** Form select options: own members ∪ already-linked (edit prefill). */
  members: Array<{ id: string; name: string }>
  /** Member mapping for the sheet (edit prefill). */
  taskSheetMembers?: TaskSheetMember[]
  /**
   * "icons": columna compacta para la fila de listado (default).
   * "text": botones con etiqueta para la barra de la vista embebida.
   */
  variant?: "icons" | "text"
  /** Oculta Eliminar (la vista embebida conserva el historial; borrar ahí es raro). */
  showDelete?: boolean
  /** Abrir el modo edición — el TaskForm lo renderiza el caller (reemplaza la card o la barra). */
  onEdit?: () => void
}

/**
 * Acciones de una tarea/iniciativa — editar, archivar (con confirmación),
 * eliminar (con confirmación) y copiar descripción. Una sola implementación
 * para la fila de listado (/tasks, /seguimiento) y la barra embebida de la
 * iniciativa seleccionada en /seguimiento.
 */
export function TaskItemActions({ task, members, taskSheetMembers, variant = "icons", showDelete = true, onEdit }: TaskItemActionsProps) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [isPending, startTransition] = useTransition()

  function remove() {
    startTransition(async () => {
      const result = await deleteTaskAction(task.id)
      if (result.ok) {
        toast.success("Tarea eliminada")
      } else {
        toast.error(result.error)
      }
    })
  }

  function archive() {
    startTransition(async () => {
      const result = await archiveTaskAction(task.id)
      if (result.ok) {
        toast.success("Iniciativa archivada")
      } else {
        toast.error(result.error)
      }
    })
  }

  async function copyDescription() {
    if (!task.description) {
      return
    }
    try {
      await navigator.clipboard.writeText(task.description)
      toast.success("Descripción copiada")
    } catch {
      toast.error("No se pudo copiar la descripción")
    }
  }

  const buttons =
    variant === "text" ? (
      <div className="flex flex-wrap items-center gap-2">
        {task.description ? (
          <Button type="button" variant="outline" size="sm" onClick={copyDescription}>
            Copiar descripción
          </Button>
        ) : null}
        <Button type="button" variant="outline" size="sm" onClick={() => onEdit?.()}>
          Editar
        </Button>
        {task.sheetUrl ? (
          <Button type="button" variant="outline" size="sm" onClick={() => setArchiveOpen(true)}>
            Archivar iniciativa
          </Button>
        ) : null}
        {showDelete ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="text-destructive hover:text-destructive"
            onClick={() => setConfirmOpen(true)}
          >
            Eliminar
          </Button>
        ) : null}
      </div>
    ) : (
      <div className="flex items-center gap-1">
        {task.description ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Copiar descripción"
            title="Copiar descripción"
            onClick={copyDescription}
          >
            <CopyIcon className="size-4" aria-hidden />
          </Button>
        ) : null}
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label="Editar tarea"
          onClick={() => onEdit?.()}
        >
          <PencilIcon className="size-4" aria-hidden />
        </Button>
        {task.sheetUrl ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Archivar iniciativa"
            title="Archivar iniciativa"
            onClick={() => setArchiveOpen(true)}
          >
            <ArchiveIcon className="size-4" aria-hidden />
          </Button>
        ) : null}
        {showDelete ? (
          <Button
            type="button"
            variant="ghost"
            size="icon"
            aria-label="Eliminar tarea"
            className="text-destructive hover:text-destructive"
            onClick={() => setConfirmOpen(true)}
          >
            <Trash2Icon className="size-4" aria-hidden />
          </Button>
        ) : null}
      </div>
    )

  return (
    <>
      {buttons}

      <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>¿Eliminar esta tarea?</AlertDialogTitle>
            <AlertDialogDescription>
              Se quita del listado informativo. Esta acción no se puede deshacer.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={remove} disabled={isPending}>
              Eliminar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={archiveOpen} onOpenChange={setArchiveOpen}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>¿Archivar la iniciativa?</AlertDialogTitle>
            <AlertDialogDescription>
              Deja de sincronizarse cada 5 minutos pero conserva todo el historial.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={archive} disabled={isPending}>
              Archivar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  )
}


type CardContentProps = {
  task: Task
  lastSyncedAt?: string | null
  avgElapsedSeconds?: number | null
  sources?: TaskSource[]
}

function CardContent({ task, lastSyncedAt = task.lastSyncedAt, avgElapsedSeconds, sources }: CardContentProps) {
  return (
    <>
      <p className="flex min-w-0 items-center gap-1.5">
        <span className="truncate text-sm font-medium text-foreground transition-colors group-hover:text-primary">
          {task.title}
        </span>
        {sources && sources.length > 0 ? <TaskSourceChips sources={sources} /> : null}
      </p>
      {task.description ? (
        <p className="line-clamp-2 text-sm text-muted-foreground">{task.description}</p>
      ) : null}
      <p className="text-xs text-muted-foreground">
        Creada el {formatCreatedAt(task.createdAt)}
        {task.createdByUsername ? ` por ${task.createdByUsername}` : ""}
      </p>

      {task.sheetUrl ? (
        <div className="mt-0.5 flex flex-wrap items-center gap-1.5">
          <span className="inline-flex items-center gap-1.5 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-foreground">
            <FileSpreadsheetIcon className="size-3.5" aria-hidden />
            Planilla vinculada
            {lastSyncedAt
              ? ` · sincronizada ${new Date(lastSyncedAt).toLocaleDateString("es-AR", { day: "numeric", month: "short" })}`
              : " · sin sincronizar"}
          </span>
          {task.lastSyncError ? (
            <Badge variant="destructive" title={task.lastSyncError} className="cursor-help">
              Error de sincronización
            </Badge>
          ) : null}
          {avgElapsedSeconds ? (
            <span
              className="inline-flex items-center gap-1 rounded-full bg-foreground/5 px-2 py-0.5 text-xs text-muted-foreground"
              title="Tiempo promedio global"
            >
              <TimerIcon className="size-3" aria-hidden />
              Promedio {formatElapsed(avgElapsedSeconds)}
            </span>
          ) : null}
        </div>
      ) : null}
    </>
  )
}

/** "5 ago 2026" for old date-only tasks; "05/08/2026, 09:15" for new ISO ones. */
function formatCreatedAt(createdAt: string): string {
  if (isISODate(createdAt)) {
    return new Date(`${createdAt}T00:00:00`).toLocaleDateString("es-AR", {
      month: "short",
      day: "numeric",
      year: "numeric",
    })
  }
  return formatArgDateTime(createdAt)
}

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const secs = seconds % 60
  return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`
}
