"use client"

/**
 * Drill-down de un miembro en /seguimiento: timeline visual del día
 * (trabajo-vs-bache) + sus tareas con horario inicio/fin derivado
 * (inicio = submitted_at − duration, patrón lib/domain/seguimiento) +
 * duración + intento. Carga on-demand al abrir (server actions con scope de
 * roster propio).
 */
import { useEffect, useState } from "react"
import { ClockIcon } from "lucide-react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Badge } from "@/components/ui/badge"
import { dedupeDeliveries, toInterval, type DayTimeline } from "@/lib/domain/seguimiento"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { getMemberDayDeliveriesAction, getMemberDayTimelineAction } from "@/app/seguimiento/actions"
import { formatArgTime, formatDuration } from "./format"
import { MemberTimeline } from "./member-timeline"

export type MemberDrilldownProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  memberName: string
  artDate: string
  schemaId: string
  memberId: string
}

type TaskView = {
  key: string
  taskId: string
  start: string
  end: string
  durationSeconds: number
  attempt: number
  reintentos: number
  /** Bache posterior (segundos, waterfill) hasta la siguiente tarea; 0 si no hay. */
  gapAfterSeconds: number
}

export function MemberDayDialog({
  open,
  onOpenChange,
  memberName,
  artDate,
  schemaId,
  memberId,
}: MemberDrilldownProps) {
  const [tasks, setTasks] = useState<TaskView[] | null>(null)
  const [timeline, setTimeline] = useState<DayTimeline | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Clave de lo cargado: evita mostrar tareas de otro miembro si el diálogo
  // se reabre con distinta selección (el parent remonta por key, esto cubre
  // el caso de mismo key reabierto con datos frescos en camino).
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const requestKey = `${artDate}|${schemaId}|${memberId}`

  useEffect(() => {
    if (!open || loadedKey === requestKey) return
    let cancelled = false
    getMemberDayDeliveriesAction(artDate, schemaId, memberId)
      .then((result) => {
        if (cancelled) return
        if (!result.ok) {
          setError(result.error)
          setLoadedKey(requestKey)
          return
        }
        setError(null)
        setTasks(toTaskViews(result.data))
        setLoadedKey(requestKey)
      })
      .catch(() => {
        // Sin catch el diálogo quedaba en "Cargando…" eterno ante un fallo
        // de red: se muestra el error en vez de colgar.
        if (cancelled) return
        setError("No se pudo cargar el detalle")
        setLoadedKey(requestKey)
      })
    // La timeline corre en paralelo: si falla, la lista de tareas (fuente de
    // verdad del mismo scope) ya muestra el error — no bloquea el diálogo.
    getMemberDayTimelineAction(artDate, schemaId, memberId)
      .then((result) => {
        if (cancelled) return
        if (result.ok) setTimeline(result.data)
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [open, artDate, schemaId, memberId, requestKey, loadedKey])

  // Al cerrar se limpia: cada apertura parte de "cargando" y refetchea
  // (en handler, no en efecto — react-hooks/set-state-in-effect).
  function handleOpenChange(next: boolean) {
    if (!next) {
      setTasks(null)
      setTimeline(null)
      setError(null)
      setLoadedKey(null)
    }
    onOpenChange(next)
  }

  const loading = loadedKey !== requestKey

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{memberName}</DialogTitle>
          <DialogDescription>
            Cómo usó el día: trabajo en verde, pausas por severidad — y abajo las tareas más largas, de mayor a menor.
          </DialogDescription>
        </DialogHeader>

        {error && !loading ? (
          <p className="py-6 text-center text-sm text-destructive">{error}</p>
        ) : loading ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando tareas…</p>
        ) : (
          <div className="space-y-4">
            {timeline ? <MemberTimeline timeline={timeline} artDate={artDate} /> : null}
            {tasks === null || tasks.length === 0 ? (
              <p className="py-3 text-center text-sm text-muted-foreground">
                Sin tareas de más de 5 minutos este día.
              </p>
            ) : (
              <div>
                <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  Tareas más largas (más de 5 min)
                </p>
                <ul className="divide-y divide-foreground/5">
                  {tasks.map((task) => (
                    <li key={task.key} className="py-2.5">
                      <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium tabular-nums text-foreground">
                            {task.start} → {task.end}
                          </p>
                          <p className="truncate text-xs text-muted-foreground">
                            Tarea {task.taskId.slice(0, 8)}… · intento {task.attempt}
                          </p>
                        </div>
                        <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                          {formatDuration(task.durationSeconds)}
                        </span>
                        {task.reintentos > 0 ? (
                          <Badge variant="outline" className="shrink-0">
                            +{task.reintentos} reintento{task.reintentos === 1 ? "" : "s"}
                          </Badge>
                        ) : null}
                      </div>
                      {task.gapAfterSeconds > 0 ? (
                        <p className="mt-1 flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                          <ClockIcon className="size-3" aria-hidden />
                          bache de {formatDuration(task.gapAfterSeconds)} hasta la siguiente tarea
                        </p>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}

/**
 * Agrupa intentos por tarea (gana el mayor, como el ranking), deriva
 * horarios, y devuelve SOLO las tareas de más de 5 minutos, ordenadas de
 * mayor a menor duración (el foco del drill-down: ver en qué se fue el
 * tiempo). El bache posterior se calcula sobre el orden CRONOLÓGICO real
 * antes de filtrar/reordenar, así "hasta la siguiente tarea" no miente.
 */
const MIN_TASK_SECONDS = 5 * 60

function toTaskViews(rows: InitiativeDeliveryRow[]): TaskView[] {
  const adapted = rows.map((row) => ({
    task_id: row.task_id,
    submitted_at: row.submitted_at,
    duration_seconds: row.duration_seconds,
    attempt_number: row.attempt_number,
    row,
  }))
  const unique = dedupeDeliveries(adapted)
  const attemptsByTask = new Map<string, number>()
  for (const item of adapted) {
    attemptsByTask.set(item.task_id, (attemptsByTask.get(item.task_id) ?? 0) + 1)
  }
  const views: Array<Omit<TaskView, "gapAfterSeconds"> & { startMs: number }> = []
  for (const item of unique) {
    const interval = toInterval(item.submitted_at, item.duration_seconds)
    if (!interval) continue
    views.push({
      key: item.task_id,
      taskId: item.task_id,
      startMs: interval.startMs,
      start: formatArgTime(new Date(interval.startMs).toISOString()),
      end: formatArgTime(item.submitted_at),
      durationSeconds: item.duration_seconds,
      attempt: item.attempt_number,
      reintentos: (attemptsByTask.get(item.task_id) ?? 1) - 1,
    })
  }
  // Orden cronológico por ms (los labels "HH:MM" ya vienen cero-padeados,
  // pero comparar strings acopla el orden al formato).
  views.sort((a, b) => a.startMs - b.startMs)
  // Bache posterior por tarea con waterfill (misma semántica que
  // buildDayTimeline/sumGaps): cursor = máximo fin visto; el bache de la
  // tarea i se mide contra el inicio de la i+1. La última tarea no tiene
  // bache posterior (y antes de la primera no hay nada contra qué medir).
  const withGaps: Array<TaskView & { startMs: number }> = []
  let cursor = -1 // sin fin visto aún
  for (let i = 0; i < views.length; i++) {
    const view = views[i]
    const nextStart = i < views.length - 1 ? views[i + 1].startMs : Number.POSITIVE_INFINITY
    const gapAfterSeconds = cursor < 0 || !Number.isFinite(nextStart) ? 0 : Math.max(0, (nextStart - cursor) / 1000)
    withGaps.push({ ...view, gapAfterSeconds })
    cursor = Math.max(cursor, view.startMs + view.durationSeconds * 1000)
  }
  return withGaps
    .filter((view) => view.durationSeconds > MIN_TASK_SECONDS)
    .sort((a, b) => b.durationSeconds - a.durationSeconds)
    .map((view) => {
      const { startMs: _omit, ...rest } = view
      void _omit
      return rest
    })
}
