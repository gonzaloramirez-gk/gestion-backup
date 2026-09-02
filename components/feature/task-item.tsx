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
}

/**
 * One informational task with inline edit and delete (with confirmation).
 * Tasks are central (not tenant-owned): the creator is shown as audit, and
 * the PM view is read-only. Tasks with a linked sheet are fully clickable
 * and jump to their counts view. Tasks with a sheet can be ARCHIVED: they
 * stop syncing every 5 minutes but keep all history (archived variant shows
 * a compact row with an "Desarchivar" button).
 */
export function TaskItem({ task, members, taskSheetMembers, avgElapsedSeconds, readOnly = false, archived = false }: TaskItemProps) {
  const [editing, setEditing] = useState(false)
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

  if (archived) {
    return (
      <li className="flex items-center justify-between gap-3 rounded-2xl bg-muted/40 px-4 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <Badge variant="secondary">Archivada</Badge>
          <Link
            href={`/tasks/${task.id}`}
            aria-label={`Ver detalle de ${task.title}`}
            className="min-w-0 truncate text-sm font-medium text-foreground transition-colors hover:text-primary"
          >
            {task.title}
          </Link>
          <span className="shrink-0 text-xs text-muted-foreground">
            {task.lastSyncedAt
              ? `sincronizada ${new Date(task.lastSyncedAt).toLocaleDateString("es-AR", { day: "numeric", month: "short" })}`
              : "sin sincronizar"}
          </span>
        </div>
        {!readOnly ? (
          <Button type="button" variant="ghost" size="sm" onClick={unarchive} disabled={isPending}>
            <ArchiveRestoreIcon className="size-4" aria-hidden />
            Desarchivar
          </Button>
        ) : null}
      </li>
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
    <li className="flex items-start justify-between gap-3 rounded-2xl bg-muted/40 px-4 py-3">
      {/* Contenido: clickeable completo cuando hay planilla (acción principal). */}
      {task.sheetUrl ? (
        <Link
          href={`/tasks/${task.id}`}
          aria-label={`Ver detalle de ${task.title}`}
          className="group flex min-w-0 flex-1 flex-col gap-1 text-left focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <CardContent task={task} avgElapsedSeconds={avgElapsedSeconds} />
        </Link>
      ) : (
        <div className="flex min-w-0 flex-1 flex-col gap-1">
          <CardContent task={task} avgElapsedSeconds={avgElapsedSeconds} />
        </div>
      )}

      <div className="flex shrink-0 items-center gap-1">
        {!readOnly ? (
          <>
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
              onClick={() => setEditing(true)}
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
          </>
        ) : null}
      </div>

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
    </li>
  )
}

type CardContentProps = {
  task: Task
  avgElapsedSeconds?: number | null
}

function CardContent({ task, avgElapsedSeconds }: CardContentProps) {
  return (
    <>
      <p className="truncate text-sm font-medium text-foreground transition-colors group-hover:text-primary">
        {task.title}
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
            {task.lastSyncedAt
              ? ` · sincronizada ${new Date(task.lastSyncedAt).toLocaleDateString("es-AR", { day: "numeric", month: "short" })}`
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
