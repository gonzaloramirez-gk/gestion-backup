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
  externalCoverNames,
  gapCrossSourceLabel,
  gapRotationLabel,
  gapSourceOfKey,
  getLunchOverlapSeconds,
  getPauseCutReasons,
  netTaskSeconds,
  splitGapByWindows,
  toInterval,
  type DayTimeline,
  type ExternalWorkInterval,
  type GapTransition,
} from "@/lib/domain/seguimiento"
import { applyFlexBreaks, BACHE_MIN_SECONDS, pauseCutExclusionNoun, pauseCutGapLabel, type FlexBreakItem, type PauseCutReason } from "@/lib/domain/baches"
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
  /** Net de la tarea (sin almuerzo): la fila ES bache, se muestra con "(bache)". */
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
   * Iniciativas EXTERNAS que cubren la FILA (2026-09-16): la persona trabajó en
   * otra iniciativa durante esa ventana, así que la fila NO es bache (mismo
   * criterio que el overview y el timeline). Nombres deduplicados; [] = bache
   * normal.
   */
  coveredByInitiative: string[]
  /**
   * Iniciativas externas que cubren el gap posterior (tramo entero, sin
   * prorrateo). El tramo cubierto NO suma a `gapAfterSeconds`.
   */
  gapAfterCoveredByInitiative: string[]
  /**
   * Break flexible de la FILA (regla 2026-09-16, mismo permitido que el
   * overview): segundos automáticos de la propia tarea (0 sin consumo). La
   * fila sigue cruda en `durationSeconds` (la UI la marca con badge).
   */
  autoBreakSeconds: number
  /**
   * Break flexible del gap posterior: suma de los automáticos de sus piezas
   * contadas (cada tramo ≥10 min consume por separado, igual que el
   * agregado). `gapAfterSeconds` sigue crudo (la UI lo marca con badge).
   */
  gapAfterAutoBreakSeconds: number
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
   * Lunch-only desde la regla flexible 2026-09-16 (sin breaks fijos).
   */
  lunchExcludedSeconds: number
  /**
   * Motivos de la pausa que corta la tarea (lunch-only): ["lunch"] / [] sin
   * cruce. La fila etiqueta "Excluye {motivo}" en vez del genérico.
   */
  pauseCuts: PauseCutReason[]
  /**
   * Segundos de almuerzo excluidos del gap posterior (mismo helper sobre
   * [fin cobertura, inicio siguiente]). >0 → el gap muestra "pausa neta,
   * {motivo} excluido" (el gapAfterSeconds ya es neto, sin pausas).
   */
  gapAfterLunchExcludedSeconds: number
  /** Motivos de la pausa que corta el gap posterior. */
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
        setTasks(toTaskViews(result.data, artDate, result.externalWork))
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
  // Gap posterior: caso simple = clave exacta; con cruce de almuerzo el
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
          <DialogDescription title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 excluido">
            Tarea ≥10′ o espera ≥10′ · sin almuerzo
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
                  title="Tarea neta ≥10 min o espera neta ≥10 min · almuerzo 12:55–14:05 excluido"
                  className="mb-2 text-[11px] font-medium tracking-wide text-muted-foreground uppercase"
                >
                  Baches del día
                  {(() => {
                    // Neto pendiente del listado (lo justificado, el break
                    // automático y los cambios de iniciativa descuentan pero la
                    // fila sigue como registro, igual que la card, el overview y
                    // el timeline).
                    let pending = 0
                    let justifiedCount = 0
                    let autoBreakCount = 0
                    let switchCount = 0
                    for (const task of tasks) {
                      const self = justifiedByKey.get(justifiedGapViewKey(artDate, task.start, task.end))
                      const selfAuto = Math.min(task.durationSeconds, task.autoBreakSeconds ?? 0)
                      // Fila cubierta por otra iniciativa: no es bache.
                      const selfCovered = task.coveredByInitiative.length > 0
                      if (selfCovered) switchCount += 1
                      if (selfAuto > 0) autoBreakCount += 1
                      if (self) justifiedCount += 1
                      else if (!selfCovered) pending += Math.max(0, task.durationSeconds - selfAuto)
                      if (task.gapAfterSeconds >= BACHE_MIN_SECONDS) {
                        const gapJustified = gapJustifiedSeconds(task)
                        const gapAuto = Math.min(task.gapAfterSeconds, task.gapAfterAutoBreakSeconds ?? 0)
                        if (gapAuto > 0) autoBreakCount += 1
                        if (gapJustified >= task.gapAfterSeconds) justifiedCount += 1
                        else pending += Math.max(0, task.gapAfterSeconds - gapJustified - gapAuto)
                      }
                      if (task.gapAfterCoveredByInitiative.length > 0) switchCount += 1
                    }
                    return (
                      <>
                        {" · "}
                        {formatDuration(pending)} pendientes
                        {justifiedCount > 0 ? ` · ${justifiedCount} justificados` : null}
                        {autoBreakCount > 0 ? ` · ${autoBreakCount} break automático` : null}
                        {switchCount > 0 ? ` · ${switchCount} cambio de iniciativa` : null}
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
                    // Cambio de iniciativa (2026-09-16): la fila y/o el tramo
                    // posterior los cubrió trabajo en OTRA iniciativa — no son
                    // bache y no dicen "bache"/"En tarea"/"Entre tareas".
                    const selfCovered = task.coveredByInitiative.length > 0
                    const gapCovered = task.gapAfterCoveredByInitiative.length > 0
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
                            {selfCovered ? (
                              <span
                                title={`Cambio de iniciativa: la persona trabajó en ${task.coveredByInitiative.join(", ")} en ese rango (no es inactividad)`}
                                className="ml-2 rounded-full bg-gray-500/10 px-2 py-0.5 text-[10px] font-medium text-gray-700 dark:text-gray-300"
                              >
                                Cambio de iniciativa · trabajó en {task.coveredByInitiative.join(", ")}
                              </span>
                            ) : null}
                            {(task.autoBreakSeconds ?? 0) > 0 ? (
                              <span
                                title={`Break automático: ${formatDuration(task.autoBreakSeconds)} no cuentan (primeros 15 min de inactividad de la franja, una vez por franja/persona/día/tarea)`}
                                className="ml-2 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                              >
                                Break automático · {formatDuration(task.autoBreakSeconds)}
                              </span>
                            ) : null}
                          </p>
                          <p className="truncate text-xs text-muted-foreground">
                            Tarea {task.taskId.slice(0, 8)}… · intento {task.attempt}
                          </p>
                        </div>
                        <span className="shrink-0 text-sm font-semibold tabular-nums text-foreground">
                          {formatDuration(task.durationSeconds)}
                          {selfCovered ? " (cambio de iniciativa)" : " (bache)"}
                        </span>
                        {task.isIntraTask && !selfCovered ? (
                          <span
                            title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo)"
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
                      {task.lunchExcludedSeconds > 0 ? (
                        <p className="mt-1 text-xs text-muted-foreground">
                          Excluye {pauseCutExclusionNoun(task.pauseCuts)} (
                          {formatDuration(task.lunchExcludedSeconds)} no contados)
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
                      {gapCovered && task.gapAfterSeconds < BACHE_MIN_SECONDS ? (
                        // Todo el hueco posterior lo cubrió trabajo en otra
                        // iniciativa: se muestra como registro (no es bache, no
                        // se puede justificar).
                        <div className="mt-1">
                          <p className="flex items-center gap-1 text-xs text-muted-foreground">
                            <ClockIcon className="size-3" aria-hidden />
                            <span
                              title={`Cambio de iniciativa: la persona trabajó en ${task.gapAfterCoveredByInitiative.join(", ")} en ese rango (no es inactividad)`}
                              className="rounded-full bg-gray-500/10 px-2 py-0.5 text-[10px] font-medium text-gray-700 dark:text-gray-300"
                            >
                              Cambio de iniciativa · trabajó en {task.gapAfterCoveredByInitiative.join(", ")}
                            </span>
                          </p>
                        </div>
                      ) : task.gapAfterSeconds >= BACHE_MIN_SECONDS ? (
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
                          {(task.gapAfterAutoBreakSeconds ?? 0) > 0 ? (
                            <span
                              title={`Break automático: ${formatDuration(task.gapAfterAutoBreakSeconds)} no cuentan (primeros 15 min de inactividad de la franja, una vez por franja/persona/día/tarea)`}
                              className="rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                            >
                              Break automático · {formatDuration(task.gapAfterAutoBreakSeconds)}
                            </span>
                          ) : null}
                          {gapCovered ? (
                            <span
                              title={`Cambio de iniciativa: otra parte del hueco la cubrió trabajo en ${task.gapAfterCoveredByInitiative.join(", ")} (no es inactividad)`}
                              className="rounded-full bg-gray-500/10 px-2 py-0.5 text-[10px] font-medium text-gray-700 dark:text-gray-300"
                            >
                              también trabajó en {task.gapAfterCoveredByInitiative.join(", ")}
                            </span>
                          ) : null}
                          {task.gapAfterLunchExcludedSeconds > 0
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
 * 2026-09-14, lunch-only desde la regla flexible 2026-09-16) ordenadas de
 * mayor a menor net. Cada fila ES un bache por definición (su net sin
 * almuerzo); `durationSeconds` es el NET (bache), no el wall crudo
 * (start/end siguen siendo wall para el horario). El bache posterior
 * (`gapAfterSeconds`) es SOLO el inter hasta la siguiente (waterfill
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
 *
 * Break flexible (decisión 2026-09-16): re-finaliza por pieza contada ANTES
 * del merge en `gapAfter` (cada tramo ≥10 min consume por separado — el
 * merge fusionado diverge del agregado, caso 12:50→16:05: 300s de mañana
 * fusionado vs 0 partido). Reutiliza la fuente única `applyFlexBreaks` sobre
 * la lista plana cronológica (filas self + piezas del gap, pre-filtro, mismo
 * orden que el `counted` canónico) con alcance (tarea, fecha, ventana). Las
 * filas siguen crudas (`durationSeconds`/`gapAfterSeconds`); el automático
 * viaja en `autoBreakSeconds`/`gapAfterAutoBreakSeconds` para badges + neto
 * pendiente. `artDate` agrupa el consumo por día (las filas son de un solo
 * día por contrato del caller; ausente = un solo grupo).
 *
 * Cobertura externa (decisión 2026-09-16): `externalWork` (opcional) es el
 * trabajo de la MISMA persona/día en OTRAS iniciativas — las filas y los tramos
 * posteriores que pisan esos intervalos se marcan como cambio de iniciativa y
 * NO cuentan como bache (misma semántica y misma fuente de nombres que el
 * timeline: `externalCoverNames`, overlap estricto sin prorrateo). Ausente =
 * comportamiento idéntico al de siempre.
 */
export function toTaskViews(
  rows: InitiativeDeliveryRow[],
  artDate?: string | null,
  externalWork: ReadonlyArray<ExternalWorkInterval> = [],
): TaskView[] {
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
  const views: Array<Omit<TaskView, "gapAfterSeconds" | "gapAfterFromHM" | "gapAfterToHM" | "gapAfterLunchExcludedSeconds" | "gapAfterPauseCuts" | "gapAfterFrom" | "gapAfterTo" | "gapAfterIsRotation" | "gapAfterCrossSource" | "gapAfterRotationLabel" | "gapAfterCrossLabel" | "autoBreakSeconds" | "gapAfterAutoBreakSeconds" | "gapAfterCoveredByInitiative"> & { startMs: number; endMs: number; netSeconds: number; schemaId: string | null; initiativeName: string | null }> = []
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
      // muestra "Excluye {motivo}…" si >0, con motivo lunch-only).
      lunchExcludedSeconds: getLunchOverlapSeconds(interval.startMs, interval.endMs),
      pauseCuts: getPauseCutReasons(interval.startMs, interval.endMs),
      // Cobertura externa de la FILA: si la persona trabajaba en otra
      // iniciativa en esa ventana, la fila es un cambio de iniciativa.
      coveredByInitiative: externalCoverNames(interval.startMs, interval.endMs, externalWork),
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
  const gapAfterCuts: PauseCutReason[][] = views.map(() => [])
  // Piezas contadas del gap posterior (cada tramo ≥10 min, con su ventana
  // HH:MM): el consumo flexible se finaliza SOBRE ELLAS antes del merge en
  // `gapAfterSeconds` (el merge fusionado diverge del agregado cuando un
  // tramo bajo el piso toca una franja — caso 12:50→16:05).
  const gapAfterPieces: Array<Array<{ fromHM: string; toHM: string; seconds: number }>> = views.map(() => [])
  // Iniciativas externas que cubren el gap posterior (tramo entero, sin
  // prorrateo): esos tramos NO son bache y no cuentan en `gapAfterSeconds`.
  const gapAfterCovered: string[][] = views.map(() => [])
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
    let pauseCuts: PauseCutReason[] = []
    if (i < views.length - 1) {
      const nextStart = views[i + 1].startMs
      if (nextStart > taskEnd) {
        const { pieces } = splitGapByWindows(taskEnd, nextStart)
        const counted = pieces.filter((p) => p.seconds >= BACHE_MIN_SECONDS)
        // Cobertura externa POR PIEZA (misma unidad que el `counted` canónico:
        // los tramos bajo el piso no existen para la regla): las cubiertas se
        // descartan enteras y solo las sobrevivientes suman al bache posterior
        // (mismo pipeline que el overview: cobertura ANTES del flex).
        const coveredSlot = gapAfterCovered[i]
        const surviving: typeof counted = []
        for (const piece of counted) {
          const names = externalCoverNames(piece.startMs, piece.endMs, externalWork)
          if (names.length > 0) {
            if (coveredSlot) {
              for (const name of names) if (!coveredSlot.includes(name)) coveredSlot.push(name)
            }
            continue
          }
          surviving.push(piece)
        }
        inter = surviving.reduce((s, p) => s + p.seconds, 0)
        // Piezas contadas para el consumo flexible (antes del merge).
        const slot = gapAfterPieces[i]
        if (slot) {
          for (const piece of surviving) {
            slot.push({
              fromHM: formatArgTime(new Date(piece.startMs).toISOString()),
              toHM: formatArgTime(new Date(piece.endMs).toISOString()),
              seconds: piece.seconds,
            })
          }
        }
        // Ventana HH:MM para el match con justificados (mismo formato que el
        // diálogo: toArgTime/formatArgTime ART). Solo cuando hay gap neto.
        if (inter >= BACHE_MIN_SECONDS) {
          gapAfterFromHM[i] = formatArgTime(new Date(taskEnd).toISOString())
          gapAfterToHM[i] = formatArgTime(new Date(nextStart).toISOString())
        }
        // Pausa neta: el almuerzo ya está split fuera del gapAfter; se
        // expone aparte para el "pausa neta, {motivo} excluido".
        lunchExcluded = getLunchOverlapSeconds(taskEnd, nextStart)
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
    gapAfterCuts[i] = pauseCuts
    coverage = taskEnd
  }  // Break flexible (decisión 2026-09-16, fuente única `applyFlexBreaks`): lista
  // plana cronológica con filas self + piezas contadas del gap (pre-filtro,
  // para que los tramos de filas cortas ocultas también consuman como en el
  // canónico) en el mismo entrelazado que el `counted` (self, piezas, self…).
  // Cada átomo vuelve a su fila+parte para badges + neto pendiente.
  const flexDay = artDate ?? ""
  const flexAtoms: FlexBreakItem[] = []
  const flexOwners: Array<{ row: number; part: "self" | "gap" }> = []
  views.forEach((view, i) => {
    if (view.netSeconds >= BACHE_MIN_SECONDS) {
      flexAtoms.push({
        date: flexDay,
        from: view.start,
        to: view.end,
        seconds: view.netSeconds,
        autoBreak: false,
      })
      flexOwners.push({ row: i, part: "self" })
    }
    for (const piece of gapAfterPieces[i] ?? []) {
      flexAtoms.push({
        date: flexDay,
        from: piece.fromHM,
        to: piece.toHM,
        seconds: piece.seconds,
        autoBreak: false,
      })
      flexOwners.push({ row: i, part: "gap" })
    }
  })
  applyFlexBreaks(flexAtoms)
  const selfAuto = new Array<number>(views.length).fill(0)
  const gapAuto = new Array<number>(views.length).fill(0)
  flexAtoms.forEach((atom, index) => {
    const owner = flexOwners[index]
    if (!owner) return
    const granted = atom.autoBreak ? (atom.autoBreakSeconds ?? 0) : 0
    if (granted <= 0) return
    if (owner.part === "self") selfAuto[owner.row] = (selfAuto[owner.row] ?? 0) + granted
    else gapAuto[owner.row] = (gapAuto[owner.row] ?? 0) + granted
  })
  // El flex corre sobre los SOBREVIVIENTES (la cobertura externa ya sacó sus
  // tramos): un átomo cubierto no consume el permitido, igual que el overview.
  const withGaps: Array<TaskView & { startMs: number; endMs: number; netSeconds: number; schemaId: string | null; initiativeName: string | null }> = views.map((view, i) => ({
    ...view,
    gapAfterSeconds: gapAfters[i] ?? 0,
    gapAfterFromHM: gapAfterFromHM[i] ?? null,
    gapAfterToHM: gapAfterToHM[i] ?? null,
    gapAfterLunchExcludedSeconds: gapAfterLunch[i] ?? 0,
    gapAfterPauseCuts: gapAfterCuts[i] ?? [],
    autoBreakSeconds: selfAuto[i] ?? 0,
    gapAfterAutoBreakSeconds: gapAuto[i] ?? 0,
    gapAfterCoveredByInitiative: gapAfterCovered[i] ?? [],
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
