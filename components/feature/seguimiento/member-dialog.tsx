"use client"

/**
 * Drill-down de un miembro en /seguimiento: timeline visual del día
 * (trabajo-vs-bache) + sus tareas con horario inicio/fin derivado
 * (inicio = submitted_at − duration, patrón lib/domain/seguimiento) +
 * duración + intento. Carga on-demand al abrir (server actions con scope de
 * roster propio).
 */
import { useCallback, useEffect, useState } from "react"
import { useRouter } from "next/navigation"
import { ClockIcon } from "lucide-react"

import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Badge } from "@/components/ui/badge"
import {
  dedupeDeliveries,
  gapCrossSourceLabel,
  gapRotationLabel,
  gapSourceOfKey,
  getBreaksOverlapSeconds,
  getLunchOverlapSeconds,
  getPauseCutReasons,
  netTaskSeconds,
  splitGapByWindows,
  toInterval,
  type DayTimeline,
  type GapTransition,
} from "@/lib/domain/seguimiento"
import { BACHE_MIN_SECONDS, pauseCutExclusionNoun, pauseCutGapLabel, type PauseCutReason } from "@/lib/domain/baches"
import { justifiedGapViewKey } from "@/lib/domain/gap-justification-keys"
import type { InitiativeDeliveryRow } from "@/lib/db/schema"
import { getMemberDayDeliveriesAction, getMemberDayTimelineAction } from "@/app/seguimiento/actions"
import { getBacheWindowsAction, type JustifiedBacheWindow } from "@/lib/actions/pm-dashboard"
import { BachePersonDialog, bacheWindowFormKey } from "@/components/feature/pm-dashboard/detail-dialogs"
import { formatArgTime, formatDuration } from "./format"
import { MemberTimeline } from "./member-timeline"

export type MemberDrilldownProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  memberName: string
  artDate: string
  schemaId: string
  memberId: string
  /** people.id para justificar Supabase (memberId "" — anclaje por persona). */
  personId?: string | null
  /** PM read-only: sin botones Justificar/Ver (badges visibles). */
  readOnly?: boolean
  /** Nombre display de la iniciativa para el diálogo de justificar. */
  initiativeTitle?: string
}

/**
 * Clave de apertura directa al form (pura, testeable): Justificar →
 * `fecha-desde-hasta`; Ver (ya justificado) o ventana incompleta → null
 * (el diálogo abre en vista detalle/lista, sin auto-form).
 */
export function memberBacheInitialFormKey(
  date: string,
  from: string | null,
  to: string | null,
  alreadyJustified: boolean,
): string | null {
  if (alreadyJustified) return null
  if (!from || !to) return null
  return bacheWindowFormKey(date, from, to)
}

type TaskView = {
  key: string
  taskId: string
  start: string
  end: string
  /** Net de la tarea (sin lunch/breaks): la fila ES bache, se muestra con "(bache)". */
  durationSeconds: number
  attempt: number
  reintentos: number
  /**
   * Origen visible de la FILA (2026-09-14): true = en-tarea (la fila misma es
   * self-bache net>=10min con tarea abierta). Siempre true hoy (el filtro
   * net>=600 solo deja self); el gap posterior es siempre entre-tareas
   * (inter) — la UI lo pinta con su propio badge "Entre tareas".
   */
  isIntraTask: boolean
  /** Bache posterior INTER (segundos netos, waterfill) hasta la siguiente; 0 si no hay o <10 min. */
  gapAfterSeconds: number
  /**
   * Ventana HH:MM del gap posterior (from = fin cobertura, to = inicio
   * siguiente, mismo formato que el diálogo de justificar). Null sin gap
   * ≥10 min — solo para el match de justificados (el gapAfterSeconds ya es
   * neto, suma de tramos ≥10 min).
   */
  gapAfterFromHM: string | null
  gapAfterToHM: string | null
  /**
   * Transición de iniciativa del gap posterior (rotación 2026-09-14,
   * informativa): from/to son nombres display (null = desconocido), isRotation
   * = la siguiente ya apareció antes en el día (A→B→A), crossSource = cruza
   * planilla↔Supabase. Solo cuando el hueco va a otra iniciativa conocida.
   */
  gapAfterFrom: string | null
  gapAfterTo: string | null
  gapAfterIsRotation: boolean
  gapAfterCrossSource: boolean
  /** "Rotación: X → Y" (+ " · vuelve a Y") — null sin cambio conocido. */
  gapAfterRotationLabel: string | null
  /** "Planilla → Supabase" (o viceversa) — null sin cruce. */
  gapAfterCrossLabel: string | null
  /**
   * Segundos de almuerzo 12:55–14:05 excluidos del net de la tarea
   * (vía `getLunchOverlapSeconds`, misma fórmula prioritaria que el
   * splitter). >0 → la fila muestra "Excluye … (X no contados)".
   */
  lunchExcludedSeconds: number
  /**
   * Segundos de break 11:00–11:15/16:00–16:15 excluidos del net de la tarea
   * (vía `getBreaksOverlapSeconds`). Se suman al lunch para el "no contados".
   */
  breakExcludedSeconds: number
  /**
   * Motivos de las pausas que cortan la tarea (fix etiquetas 2026-09-14):
   * ["lunch"] / ["break-afternoon"] / ["break-morning","lunch"] / [] sin
   * cruce. La fila etiqueta "Excluye {motivo}" en vez del genérico almuerzo.
   */
  pauseCuts: PauseCutReason[]
  /**
   * Segundos de almuerzo excluidos del gap posterior (mismo helper sobre
   * [fin cobertura, inicio siguiente]). >0 → el gap muestra "pausa neta,
   * {motivo} excluido" (el gapAfterSeconds ya es neto, sin pausas).
   */
  gapAfterLunchExcludedSeconds: number
  /** Segundos de break excluidos del gap posterior. */
  gapAfterBreakExcludedSeconds: number
  /** Motivos de las pausas que cortan el gap posterior. */
  gapAfterPauseCuts: PauseCutReason[]
}

export function MemberDayDialog({
  open,
  onOpenChange,
  memberName,
  artDate,
  schemaId,
  memberId,
  personId = null,
  readOnly = false,
  initiativeTitle,
}: MemberDrilldownProps) {
  const router = useRouter()
  const [tasks, setTasks] = useState<TaskView[] | null>(null)
  const [timeline, setTimeline] = useState<DayTimeline | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Clave de lo cargado: evita mostrar tareas de otro miembro si el diálogo
  // se reabre con distinta selección (el parent remonta por key, esto cubre
  // el caso de mismo key reabierto con datos frescos en camino).
  const [loadedKey, setLoadedKey] = useState<string | null>(null)
  const requestKey = `${artDate}|${schemaId}|${memberId}`
  // Justificados del día (mismo BachePersonDialog del supervisor): para el
  // badge + neto pendiente sin tocar el conteo canónico. Sheets usa el mismo
  // diálogo por member (task-sheet-detail, intacto); acá el scope es
  // Supabase (supabase:<schema>|personId|fecha|HH:MM).
  const [justifyWindows, setJustifyWindows] = useState<JustifiedBacheWindow[] | null>(null)
  const [derivedTitle, setDerivedTitle] = useState<string>(initiativeTitle ?? schemaId.slice(0, 8))
  // Ventana pedida al diálogo (fix triple-modal 2026-09-15): Justificar guarda
  // from/to para auto-abrir el form; Ver guarda nulls (solo detalle).
  const [supaJustify, setSupaJustify] = useState<{ date: string; from: string | null; to: string | null } | null>(null)
  const cleanPersonId = (personId ?? "").trim() || null
  // Solo supervisor con persona vinculada justifica (PM read-only sin botones,
  // badges visibles). El server revalida canJustify/canVoid igual.
  const canOpenJustify = !readOnly && cleanPersonId !== null
  const justifyTaskId = `supabase:${schemaId.trim()}`

  const refreshJustified = useCallback(() => {
    if (!open || !cleanPersonId) return Promise.resolve()
    return getBacheWindowsAction(justifyTaskId, "", artDate, artDate, cleanPersonId).then((result) => {
      if (result.ok) setJustifyWindows(result.data.windows)
    })
  }, [open, cleanPersonId, justifyTaskId, artDate])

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
        // Nombre real para el diálogo de justificar (JOIN initiatives, sin
        // query extra); fallback al prop o al schema corto.
        setDerivedTitle(result.data[0]?.initiative_name ?? initiativeTitle ?? schemaId.slice(0, 8))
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
  }, [open, artDate, schemaId, memberId, requestKey, loadedKey, initiativeTitle])

  // Justificados en paralelo (display): si falla, las filas igual se ven sin
  // badge — no bloquea el diálogo.
  useEffect(() => {
    if (!open || !cleanPersonId) return
    let cancelled = false
    getBacheWindowsAction(justifyTaskId, "", artDate, artDate, cleanPersonId).then(
      (result) => {
        if (cancelled) return
        if (result.ok) setJustifyWindows(result.data.windows)
      },
      () => {},
    )
    return () => {
      cancelled = true
    }
  }, [open, cleanPersonId, justifyTaskId, artDate])

  // Al cerrar se limpia: cada apertura parte de "cargando" y refetchea
  // (en handler, no en efecto — react-hooks/set-state-in-effect).
  function handleOpenChange(next: boolean) {
    if (!next) {
      setTasks(null)
      setTimeline(null)
      setError(null)
      setLoadedKey(null)
      setJustifyWindows(null)
      setSupaJustify(null)
    }
    onOpenChange(next)
  }

  const loading = loadedKey !== requestKey

  // Índice de justificadas activas por clave fecha|desde|hasta (misma
  // normalización que el pintado barra ↔ justificación).
  const justifiedByKey = new Map<string, JustifiedBacheWindow>()
  for (const window of justifyWindows ?? []) {
    if (window.justification !== null) {
      justifiedByKey.set(justifiedGapViewKey(window.date, window.from, window.to), window)
    }
  }
  function selfJustification(task: TaskView): JustifiedBacheWindow | null {
    return justifiedByKey.get(justifiedGapViewKey(artDate, task.start, task.end)) ?? null
  }
  // Gap posterior: caso simple = clave exacta; con cruce de almuerzo/break el
  // canónico lo parte en piezas (el gapAfter es la suma) — se consideran las
  // justificadas contenidas en [from, to] para badge + pendiente minutes-aware.
  function gapJustifiedSeconds(task: TaskView): number {
    if (task.gapAfterFromHM === null || task.gapAfterToHM === null) return 0
    const exact = justifiedByKey.get(justifiedGapViewKey(artDate, task.gapAfterFromHM, task.gapAfterToHM))
    if (exact) return Math.min(task.gapAfterSeconds, exact.minutes * 60)
    let sum = 0
    for (const window of justifyWindows ?? []) {
      if (window.justification === null || window.date !== artDate) continue
      if (window.from >= task.gapAfterFromHM && window.to <= task.gapAfterToHM) {
        sum += window.minutes * 60
      }
    }
    return Math.min(task.gapAfterSeconds, sum)
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{memberName}</DialogTitle>
          <DialogDescription title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 y breaks 11:00–11:15/16:00–16:15 excluidos">
            Tarea ≥10′ o espera ≥10′ · sin almuerzo/breaks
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
                Sin tareas este día.
              </p>
            ) : (
              <div>
                <p
                  title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 y breaks 11:00–11:15/16:00–16:15 excluidos"
                  className="mb-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
                >
                  Baches del día
                  {(() => {
                    // Neto pendiente del listado (lo justificado descuenta pero
                    // la fila sigue como registro, igual que la card).
                    let pending = 0
                    let justifiedCount = 0
                    for (const task of tasks) {
                      const self = justifiedByKey.get(justifiedGapViewKey(artDate, task.start, task.end))
                      if (self) justifiedCount += 1
                      else pending += task.durationSeconds
                      if (task.gapAfterSeconds >= BACHE_MIN_SECONDS) {
                        const gapJustified = gapJustifiedSeconds(task)
                        if (gapJustified >= task.gapAfterSeconds) justifiedCount += 1
                        else pending += task.gapAfterSeconds - gapJustified
                      }
                    }
                    return (
                      <>
                        {" · "}
                        {formatDuration(pending)} pendientes
                        {justifiedCount > 0 ? ` · ${justifiedCount} justificados` : null}
                      </>
                    )
                  })()}
                </p>
                <ul className="divide-y divide-foreground/5">
                  {tasks.map((task) => {
                    const selfJust = selfJustification(task)
                    const gapJustified = gapJustifiedSeconds(task)
                    const gapFullyJustified =
                      task.gapAfterSeconds >= BACHE_MIN_SECONDS && gapJustified >= task.gapAfterSeconds
                    return (
                    <li key={task.key} className="py-2.5">
                      <div className="flex items-center gap-3">
                        <div className="min-w-0 flex-1">
                          <p className="text-sm font-medium tabular-nums text-foreground">
                            {task.start} → {task.end}
                            {selfJust ? (
                              <span
                                title={selfJust.justification?.motive ?? undefined}
                                className="ml-2 rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400"
                              >
                                Justificado
                              </span>
                            ) : null}
                          </p>
                          <p className="truncate text-xs text-muted-foreground">
                            Tarea {task.taskId.slice(0, 8)}… · intento {task.attempt}
                          </p>
                        </div>
                        <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                          {formatDuration(task.durationSeconds)} (bache)
                        </span>
                        {task.isIntraTask ? (
                          <span
                            title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo/breaks)"
                            className="shrink-0 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                          >
                            En tarea
                          </span>
                        ) : null}
                        {task.reintentos > 0 ? (
                          <Badge variant="outline" className="shrink-0">
                            +{task.reintentos} reintento{task.reintentos === 1 ? "" : "s"}
                          </Badge>
                        ) : null}
                      </div>
                      {task.lunchExcludedSeconds + task.breakExcludedSeconds > 0 ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Excluye {pauseCutExclusionNoun(task.pauseCuts)} (
                          {formatDuration(task.lunchExcludedSeconds + task.breakExcludedSeconds)} no contados)
                        </p>
                      ) : null}
                      {canOpenJustify ? (
                        <div className="mt-1 flex justify-end">
                          <button
                            type="button"
                            onClick={() =>
                              setSupaJustify(
                                selfJust
                                  ? { date: artDate, from: null, to: null }
                                  : { date: artDate, from: task.start, to: task.end },
                              )
                            }
                            className="shrink-0 rounded-full border border-foreground/15 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
                          >
                            {selfJust ? "Ver" : "Justificar"}
                          </button>
                        </div>
                      ) : null}
                      {task.gapAfterSeconds >= BACHE_MIN_SECONDS ? (
                        <div className="mt-1">
                        <p className="flex items-center gap-1 text-xs text-amber-700 dark:text-amber-300">
                          <ClockIcon className="size-3" aria-hidden />
                          bache de {formatDuration(task.gapAfterSeconds)} hasta la siguiente
                          <span
                            title="Entre tareas: espera hasta la próxima ≥10min"
                            className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                          >
                            Entre tareas
                          </span>
                          {gapFullyJustified ? (
                            <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                              Justificado
                            </span>
                          ) : null}
                          {task.gapAfterLunchExcludedSeconds + task.gapAfterBreakExcludedSeconds > 0
                            ? ` · ${pauseCutGapLabel(task.gapAfterPauseCuts)}`
                            : null}
                          {task.gapAfterRotationLabel ? (
                            <span
                              title={`Rotación de iniciativa a ${task.gapAfterTo ?? "?"}${task.gapAfterIsRotation ? " (vuelve a la anterior del día)" : ""}`}
                              className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              {task.gapAfterRotationLabel}
                            </span>
                          ) : null}
                          {task.gapAfterCrossLabel ? (
                            <span
                              title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                              className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                            >
                              {task.gapAfterCrossLabel}
                            </span>
                          ) : null}
                        </p>
                        {canOpenJustify ? (
                          <div className="mt-1 flex justify-end">
                            <button
                              type="button"
                              onClick={() =>
                                setSupaJustify(
                                  gapFullyJustified || !task.gapAfterFromHM || !task.gapAfterToHM
                                    ? { date: artDate, from: null, to: null }
                                    : { date: artDate, from: task.gapAfterFromHM, to: task.gapAfterToHM },
                                )
                              }
                              className="shrink-0 rounded-full border border-foreground/15 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
                            >
                              {gapFullyJustified ? "Ver" : "Justificar"}
                            </button>
                          </div>
                        ) : null}
                        </div>
                      ) : null}
                    </li>
                    )
                  })}
                </ul>
              </div>
            )}
          </div>
        )}
        <BachePersonDialog
          open={supaJustify !== null}
          onOpenChange={(next) => {
            if (!next) {
              setSupaJustify(null)
              // Badge + neto del listado + datos server (misma UX que la card).
              void refreshJustified().then(() => router.refresh())
            }
          }}
          personName={memberName}
          initiativeTitle={initiativeTitle ?? derivedTitle}
          taskId={justifyTaskId}
          memberId=""
          personId={cleanPersonId}
          desde={supaJustify?.date ?? artDate}
          hasta={supaJustify?.date ?? artDate}
          initialFormKey={
            supaJustify?.from && supaJustify?.to
              ? memberBacheInitialFormKey(supaJustify.date, supaJustify.from, supaJustify.to, false)
              : null
          }
        />
      </DialogContent>
    </Dialog>
  )
}

/**
 * Agrupa intentos por tarea (gana el mayor, como el ranking), deriva
 * horarios y devuelve SOLO las tareas-bache (net >=10 min, tarea-y-espera
 * 2026-09-14) ordenadas de mayor a menor net. Cada fila ES un bache por
 * definición (su net sin lunch/breaks); `durationSeconds` es el NET (bache),
 * no el wall crudo (start/end siguen siendo wall para el horario). El bache
 * posterior (`gapAfterSeconds`) es SOLO el inter hasta la siguiente (waterfill
 * + splitGapByWindows + piso 10 min por tramo, misma matemática que
 * `buildNetGaps` counted): se calcula sobre el orden CRONOLÓGICO real con
 * TODAS las tareas ANTES de filtrar/reordenar, así "hasta la siguiente" no
 * miente. El own-interior NO se suma al gapAfter (colapsa en la propia fila:
 * sin doble-vía self+intra). Filtrar después evita inflar el gap con el
 * trabajo corto oculto.
 * Transición (rotación 2026-09-14, informativa): cuando el hueco va a otra
 * iniciativa conocida (schema_id distinto), la fila expone gapAfterFrom/To +
 * isRotation (el destino ya apareció antes en el día) + crossSource
 * (planilla↔Supabase por namespace) con sus etiquetas listas para la UI.
 */
export function toTaskViews(rows: InitiativeDeliveryRow[]): TaskView[] {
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
  const views: Array<Omit<TaskView, "gapAfterSeconds" | "gapAfterFromHM" | "gapAfterToHM" | "gapAfterLunchExcludedSeconds" | "gapAfterBreakExcludedSeconds" | "gapAfterPauseCuts" | "gapAfterFrom" | "gapAfterTo" | "gapAfterIsRotation" | "gapAfterCrossSource" | "gapAfterRotationLabel" | "gapAfterCrossLabel"> & { startMs: number; endMs: number; netSeconds: number; schemaId: string | null; initiativeName: string | null }> = []
  for (const item of unique) {
    const interval = toInterval(item.submitted_at, item.duration_seconds)
    if (!interval) continue
    const net = netTaskSeconds(interval.startMs, interval.endMs)
    views.push({
      key: item.task_id,
      taskId: item.task_id,
      startMs: interval.startMs,
      endMs: interval.endMs,
      netSeconds: net,
      start: formatArgTime(new Date(interval.startMs).toISOString()),
      end: formatArgTime(item.submitted_at),
      durationSeconds: net,
      attempt: item.attempt_number,
      reintentos: (attemptsByTask.get(item.task_id) ?? 1) - 1,
      // La fila ES self-bache (en-tarea): tarea abierta net>=10min.
      isIntraTask: true,
      // Transición: la iniciativa productora (schema_id crudo + nombre del
      // JOIN; null = legacy sin traza — nunca emite rotación).
      schemaId: (item.row as { schema_id?: string | null }).schema_id ?? null,
      initiativeName: (item.row as { initiative_name?: string | null }).initiative_name ?? null,
      // Pausas excluidas del net (misma fórmula que el splitter; la fila
      // muestra "Excluye {motivo}…" si >0, con motivo fix etiquetas).
      lunchExcludedSeconds: getLunchOverlapSeconds(interval.startMs, interval.endMs),
      breakExcludedSeconds: getBreaksOverlapSeconds(interval.startMs, interval.endMs),
      pauseCuts: getPauseCutReasons(interval.startMs, interval.endMs),
    })
  }
  // Orden cronológico por ms (los labels "HH:MM" ya vienen cero-padeados,
  // pero comparar strings acopla el orden al formato).
  views.sort((a, b) => a.startMs - b.startMs)
  // Gap posterior INTER solamente (tarea-y-espera): desde la cobertura
  // extendida (waterfill: máximo fin visto, incluye baches para no duplicar)
  // hasta la siguiente. Cada tramo >=10 min suma (igual que counted).
  const gapAfters = new Array<number>(views.length).fill(0)
  const gapAfterFromHM: Array<string | null> = views.map(() => null)
  const gapAfterToHM: Array<string | null> = views.map(() => null)
  const gapAfterLunch = new Array<number>(views.length).fill(0)
  const gapAfterBreak = new Array<number>(views.length).fill(0)
  const gapAfterCuts: PauseCutReason[][] = views.map(() => [])
  // Transición del gap posterior (rotación 2026-09-14, informativa): se
  // resuelve en orden cronológico con TODAS (igual que el gapAfter) — from =
  // la fila actual, to = la siguiente; isRotation = to ya apareció antes en
  // el día (historial de schemas distintos consecutivos).
  const gapAfterTransitions: Array<Pick<TaskView, "gapAfterFrom" | "gapAfterTo" | "gapAfterIsRotation" | "gapAfterCrossSource" | "gapAfterRotationLabel" | "gapAfterCrossLabel">> =
    views.map(() => ({
      gapAfterFrom: null,
      gapAfterTo: null,
      gapAfterIsRotation: false,
      gapAfterCrossSource: false,
      gapAfterRotationLabel: null,
      gapAfterCrossLabel: null,
    }))
  const seenBefore = (uptoIndex: number, key: string): boolean => {
    // Esquemas distintos consecutivos vistos ANTES de la fila uptoIndex
    // (sin incluirla): A→B→A es rotación porque A ya apareció.
    const distinct: string[] = []
    for (let k = 0; k < uptoIndex; k++) {
      const schema = views[k]?.schemaId
      if (schema !== null && schema !== undefined && distinct[distinct.length - 1] !== schema) {
        distinct.push(schema)
      }
    }
    return distinct.includes(key)
  }
  let coverage = Number.NEGATIVE_INFINITY // máximo fin visto (waterfill)
  for (let i = 0; i < views.length; i++) {
    const taskEnd = Number.isFinite(coverage) ? Math.max(coverage, views[i].endMs) : views[i].endMs
    let inter = 0
    let lunchExcluded = 0
    let breakExcluded = 0
    let pauseCuts: PauseCutReason[] = []
    if (i < views.length - 1) {
      const nextStart = views[i + 1].startMs
      if (nextStart > taskEnd) {
        const { pieces } = splitGapByWindows(taskEnd, nextStart)
        inter = pieces.filter((p) => p.seconds >= BACHE_MIN_SECONDS).reduce((s, p) => s + p.seconds, 0)
        // Ventana HH:MM para el match con justificados (mismo formato que el
        // diálogo: toArgTime/formatArgTime ART). Solo cuando hay gap neto.
        if (inter >= BACHE_MIN_SECONDS) {
          gapAfterFromHM[i] = formatArgTime(new Date(taskEnd).toISOString())
          gapAfterToHM[i] = formatArgTime(new Date(nextStart).toISOString())
        }
        // Pausa neta: lunch+break ya están split fuera del gapAfter; se
        // exponen aparte para el "pausa neta, {motivo} excluido".
        lunchExcluded = getLunchOverlapSeconds(taskEnd, nextStart)
        breakExcluded = getBreaksOverlapSeconds(taskEnd, nextStart)
        pauseCuts = getPauseCutReasons(taskEnd, nextStart)
        // Cambio de iniciativa A→B en el hueco (solo informativo).
        const fromKey = views[i].schemaId
        const toKey = views[i + 1].schemaId
        if (fromKey !== null && toKey !== null && fromKey !== toKey) {
          const fromSource = gapSourceOfKey(fromKey)
          const toSource = gapSourceOfKey(toKey)
          const transition: GapTransition = {
            fromKey,
            toKey,
            fromInitiative: views[i].initiativeName ?? fromKey,
            toInitiative: views[i + 1].initiativeName ?? toKey,
            fromSource,
            toSource,
            isRotation: seenBefore(i, toKey),
            crossSource: fromSource !== null && toSource !== null && fromSource !== toSource,
          }
          const slot = gapAfterTransitions[i]
          if (slot) {
            slot.gapAfterFrom = transition.fromInitiative
            slot.gapAfterTo = transition.toInitiative
            slot.gapAfterIsRotation = transition.isRotation
            slot.gapAfterCrossSource = transition.crossSource
            slot.gapAfterRotationLabel = gapRotationLabel({ coveredBySwitch: true, transition })
            slot.gapAfterCrossLabel = gapCrossSourceLabel({ coveringSource: transition.crossSource ? "cross" : null, transition })
          }
        }
      }
    }
    gapAfters[i] = inter
    gapAfterLunch[i] = lunchExcluded
    gapAfterBreak[i] = breakExcluded
    gapAfterCuts[i] = pauseCuts
    coverage = taskEnd
  }
  const withGaps: Array<TaskView & { startMs: number; endMs: number; netSeconds: number; schemaId: string | null; initiativeName: string | null }> = views.map((view, i) => ({
    ...view,
    gapAfterSeconds: gapAfters[i] ?? 0,
    gapAfterFromHM: gapAfterFromHM[i] ?? null,
    gapAfterToHM: gapAfterToHM[i] ?? null,
    gapAfterLunchExcludedSeconds: gapAfterLunch[i] ?? 0,
    gapAfterBreakExcludedSeconds: gapAfterBreak[i] ?? 0,
    gapAfterPauseCuts: gapAfterCuts[i] ?? [],
    ...(gapAfterTransitions[i] ?? {
      gapAfterFrom: null,
      gapAfterTo: null,
      gapAfterIsRotation: false,
      gapAfterCrossSource: false,
      gapAfterRotationLabel: null,
      gapAfterCrossLabel: null,
    }),
  }))
  // Solo net >=10 min (cada fila ES bache); el gapAfter ya es el canónico
  // calculado sobre TODAS (preservado, no recomputado sobre el subset).
  return withGaps
    .filter((view) => view.netSeconds >= BACHE_MIN_SECONDS)
    .sort((a, b) => b.durationSeconds - a.durationSeconds)
    .map((view) => {
      const { startMs: _omit, endMs: _omit2, netSeconds: _omit3, schemaId: _omit4, initiativeName: _omit5, ...rest } = view
      void _omit
      void _omit2
      void _omit3
      void _omit4
      void _omit5
      return rest
    })
}
