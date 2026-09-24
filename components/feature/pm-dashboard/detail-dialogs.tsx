"use client"

/**
 * Diálogos de backing data del bento /pm — el respaldo de cada métrica:
 * ventanas de bache (de → hasta) por persona/inciativa y accesos del día
 * de una persona. Todo on-demand: el fetch de ventanas ocurre al abrir.
 */
import { useCallback, useEffect, useRef, useState } from "react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Slider, minutesSliderProps } from "@/components/ui/slider"
import { Textarea } from "@/components/ui/textarea"
import type { AccessLogEntry } from "@/lib/db/repos/login-logs"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { getBacheWindowsAction, type BacheExcessWindow, type BacheSwitchWindow, type JustifiedBacheWindow } from "@/lib/actions/pm-dashboard"
import {
  createGapJustificationAction,
  voidGapJustificationAction,
} from "@/lib/actions/gap-justifications"
import { bacheMinutes, EXCESS_PERIOD_LABEL, INTRA_TASK_BACHE_MIN_SECONDS, LONG_BACHE_MINUTES, pauseCutHeaderLabel, pauseCutPieceLabel, type ExcessPeriod } from "@/lib/domain/baches"

const argTimeFormatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: "America/Argentina/Buenos_Aires",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
})

function argTime(iso: string): string {
  return argTimeFormatter.format(new Date(iso))
}

// Trazo informativo de anuladas de UNA ventana — sin acciones (re-justificar
// sigue siendo el botón Justificar de la ventana). Mismo nivel que el resto
// del modal: visible para supervisor y PM.
function VoidedJustificationTraces({ items }: { items: JustifiedBacheWindow["voidedJustifications"] }) {
  if (items.length === 0) return null
  return (
    <ul className="mt-2 space-y-1.5">
      {items.map((voided) => (
        <li key={voided.id} className="rounded-lg bg-muted/40 px-2.5 py-1.5">
          <p className="flex flex-wrap items-center gap-1.5">
            <span className="min-w-0 flex-1 text-xs text-muted-foreground">{voided.motive}</span>
            <Badge variant="outline" className="font-normal text-muted-foreground">
              Anulada
            </Badge>
          </p>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
            {voided.link ? (
              <a
                href={voided.link}
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
              >
                Ver link justificado
              </a>
            ) : null}
            <span>
              {voided.authorName ?? "supervisor"} · anulada el {(voided.voidedAt ?? voided.createdAt).slice(0, 10)}
            </span>
          </p>
        </li>
      ))}
    </ul>
  )
}

// ---------------------------------------------------------------------------
// Accesos del día de una persona (client-side, datos ya en el dashboard)
// ---------------------------------------------------------------------------

export type AccessDayDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  subtitle?: string
  /** Entradas (ya filtradas por día/persona por quien abre el diálogo). */
  entries: AccessLogEntry[]
}

export function AccessDayDialog({ open, onOpenChange, title, subtitle, entries }: AccessDayDialogProps) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {subtitle ? <DialogDescription>{subtitle}</DialogDescription> : null}
        </DialogHeader>
        {entries.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Sin accesos registrados.</p>
        ) : (
          <ul className="divide-y divide-foreground/5">
            {entries.map((entry) => (
              <li key={entry.id} className="flex items-center gap-3 py-2.5">
                <PersonAvatar
                  name={entry.personName ?? entry.email}
                  picture={entry.picture}
                  className="size-8 text-[10px]"
                />
                <div className="min-w-0 flex-1">
                  <p className="text-sm font-medium tabular-nums text-foreground">{argTime(entry.loggedInAt)}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {entry.ip ?? "—"}
                    <span className="mx-1.5 text-foreground/20">·</span>
                    {entry.location ?? "—"}
                  </p>
                </div>
              </li>
            ))}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  )
}

// ---------------------------------------------------------------------------
// Ventanas de bache de una persona en una iniciativa (server action)
// ---------------------------------------------------------------------------

export type BachePersonDialogProps = {
  open: boolean
  onOpenChange: (open: boolean) => void
  personName: string
  initiativeTitle: string
  taskId: string
  memberId: string
  /** people.id para Supabase (memberId "" — anclaje por persona). */
  personId?: string | null
  desde: string
  hasta: string
  /**
   * Apertura directa al form (fix triple-modal 2026-09-15): clave
   * `fecha-desde-hasta` de la ventana a justificar. Al cargar, si esa
   * ventana sigue sin justificar y con `canJustify`, el form abre solo;
   * si ya está justificada o es null → vista detalle (Ver).
   */
  initialFormKey?: string | null
}

/**
 * Clave del form por ventana (misma que el `formKey` interno
 * `fecha-desde-hasta`): la usa el day-dialog para pedir apertura directa.
 */
export function bacheWindowFormKey(date: string, from: string, to: string): string {
  return `${date}-${from}-${to}`
}

/**
 * Clave del form de EXCESO por (fecha, período) (rework-baches Fase 7):
 * namespace `excess-…` para que el form del exceso y el de las ventanas no
 * colisionen aunque compartan estado del diálogo.
 */
export function excessBucketFormKey(date: string, period: ExcessPeriod): string {
  return `excess-${date}-${period}`
}

/**
 * Valor inicial del slider de exceso: el resto pendiente del bucket (≥ 1),
 * espejo de `defaultJustifyMinutes` para las ventanas.
 */
export function defaultExcessJustifyMinutes(bucket: Pick<BacheExcessWindow, "pendingMinutes">): number {
  return Math.max(1, bucket.pendingMinutes)
}

/**
 * Ventana a auto-abrir (pura, testeable): con resto pendiente + canJustify +
 * clave exacta. Sin resto (total) / sin permiso / faltante → null (modo
 * Ver/lista). Un parcial con resto (20/50 + canJustify) auto-abre el form del
 * remanente; un total (50/50) queda en detalle.
 */
export function findAutoOpenWindow(
  windows: JustifiedBacheWindow[],
  initialFormKey: string | null | undefined,
): JustifiedBacheWindow | null {
  if (!initialFormKey) return null
  const target = windows.find((window) => bacheWindowFormKey(window.date, window.from, window.to) === initialFormKey)
  if (!target) return null
  if (!target.canJustify) return null
  const pending =
    typeof target.pendingMinutes === "number"
      ? target.pendingMinutes
      : target.justification !== null
        ? 0
        : 1
  if (pending <= 0) return null
  return target
}

/**
 * Minutos ya justificados de la ventana (spec baches-partial-justify):
 * suma apilada almacenada, no `window.minutes`. Fallback al primario para
 * fixtures legacy sin `justifiedMinutes`.
 */
function windowJustifiedMinutes(window: JustifiedBacheWindow): number {
  if (typeof window.justifiedMinutes === "number") return window.justifiedMinutes
  return window.justification ? window.minutes : 0
}

/** Resto pendiente de la ventana (≥ 0). Fallback legacy como en el auto-open. */
function windowPendingMinutes(window: JustifiedBacheWindow): number {
  if (typeof window.pendingMinutes === "number") return window.pendingMinutes
  return window.justification ? 0 : window.minutes
}

/** Valor inicial del slider: el resto pendiente (neto en fresca, remanente en parcial). */
export function defaultJustifyMinutes(window: Pick<JustifiedBacheWindow, "minutes" | "pendingMinutes" | "justifiedMinutes">): number {
  const pending = typeof window.pendingMinutes === "number" ? window.pendingMinutes : window.minutes
  const net = window.minutes
  return Math.min(Math.max(1, pending), Math.max(1, net))
}

export function BachePersonDialog({
  open,
  onOpenChange,
  personName,
  initiativeTitle,
  taskId,
  memberId,
  personId = null,
  desde,
  hasta,
  initialFormKey = null,
}: BachePersonDialogProps) {
  const [windows, setWindows] = useState<JustifiedBacheWindow[] | null>(null)
  // Huecos cubiertos por otra iniciativa (cambios de iniciativa): no son
  // baches y no totalizan — se listan aparte para explicar por qué no cuentan.
  const [switches, setSwitches] = useState<BacheSwitchWindow[]>([])
  const [totalMinutes, setTotalMinutes] = useState<number | null>(null)
  const [thresholdMinutes, setThresholdMinutes] = useState<number | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [voidPending, setVoidPending] = useState<string | null>(null)
  const [formKey, setFormKey] = useState<string | null>(null)
  const [motive, setMotive] = useState("")
  const [link, setLink] = useState("")
  const [formError, setFormError] = useState<string | null>(null)
  const [formPending, setFormPending] = useState(false)
  // Minutos elegidos en el slider (spec baches-partial-justify): default al
  // resto pendiente (neto en fresca, remanente en parcial), min 1, max resto.
  const [selMinutes, setSelMinutes] = useState<number | null>(null)
  // Exceso por período (rework-baches Fase 7): viaja en `data.excess` con sus
  // filas activas (id) para justificar con el MISMO slider y anular por id.
  const [excess, setExcess] = useState<BacheExcessWindow[]>([])
  const [excessFormKey, setExcessFormKey] = useState<string | null>(null)
  const [excessSelMinutes, setExcessSelMinutes] = useState<number | null>(null)
  const [excessMotive, setExcessMotive] = useState("")
  const [excessLink, setExcessLink] = useState("")
  const [excessFormError, setExcessFormError] = useState<string | null>(null)
  const [excessFormPending, setExcessFormPending] = useState(false)
  // Una auto-apertura por clave: evita reabrir tras Cancelar/Enviar.
  const autoOpenedRef = useRef<string | null>(null)

  const refresh = useCallback(() => {
    setFormKey(null)
    setFormError(null)
    setSelMinutes(null)
    setExcessFormKey(null)
    setExcessFormError(null)
    setExcessSelMinutes(null)
    return getBacheWindowsAction(taskId, memberId, desde, hasta, personId).then((result) => {
      if (result.ok) {
        setWindows(result.data.windows)
        setSwitches(result.data.switches)
        setExcess(result.data.excess)
        setTotalMinutes(result.data.totalMinutes)
        setThresholdMinutes(result.data.thresholdMinutes)
      } else {
        setError(result.error)
      }
    })
  }, [taskId, memberId, personId, desde, hasta])

  // Carga on-demand al abrir (los setState viven en el callback de la
  // promesa — patrón suscripción; el reset a "Cargando…" ocurre al cerrar).
  // Apertura directa al form (day-dialog Justificar): si hay initialFormKey y
  // esa ventana tiene resto pendiente + canJustify, el form abre solo en la
  // carga, sin el click intermedio. Total (sin resto) o null → vista detalle.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    getBacheWindowsAction(taskId, memberId, desde, hasta, personId).then(
      (result) => {
        if (cancelled) return
        if (result.ok) {
          setWindows(result.data.windows)
          setSwitches(result.data.switches)
          setExcess(result.data.excess)
          setTotalMinutes(result.data.totalMinutes)
          setThresholdMinutes(result.data.thresholdMinutes)
          if (initialFormKey && autoOpenedRef.current !== initialFormKey) {
            const target = findAutoOpenWindow(result.data.windows, initialFormKey)
            if (target) {
              autoOpenedRef.current = initialFormKey
              setFormKey(initialFormKey)
              setSelMinutes(defaultJustifyMinutes(target))
              setMotive("")
              setLink("")
              setFormError(null)
            }
          }
        } else {
          setError(result.error)
        }
      },
      () => {
        if (!cancelled) setError("No se pudieron cargar los baches.")
      },
    )
    return () => {
      cancelled = true
    }
  }, [open, taskId, memberId, personId, desde, hasta, initialFormKey])

  function handleOpenChange(next: boolean) {
    if (!next) {
      setWindows(null)
      setSwitches([])
      setExcess([])
      setError(null)
      setFormKey(null)
      setFormError(null)
      setSelMinutes(null)
      setMotive("")
      setLink("")
      setExcessFormKey(null)
      setExcessFormError(null)
      setExcessSelMinutes(null)
      setExcessMotive("")
      setExcessLink("")
      autoOpenedRef.current = null
    }
    onOpenChange(next)
  }

  async function handleVoid(justificationId: string) {
    setVoidPending(justificationId)
    setError(null)
    const result = await voidGapJustificationAction(justificationId)
    setVoidPending(null)
    if (!result.ok) {
      setError(result.error)
      return
    }
    await refresh()
  }

  async function handleSubmit(window: JustifiedBacheWindow) {
    if (!motive.trim()) {
      setFormError("El motivo no puede estar vacío.")
      return
    }
    const pending = windowPendingMinutes(window)
    const minutes = Math.min(Math.max(1, selMinutes ?? pending), Math.max(1, pending))
    setFormPending(true)
    setFormError(null)
    const result = await createGapJustificationAction({
      taskId,
      memberId,
      personId: personId ?? null,
      gapDate: window.date,
      windowFrom: window.from,
      windowTo: window.to,
      minutes,
      motive: motive.trim(),
      link: link.trim() ? link.trim() : null,
    })
    setFormPending(false)
    if (!result.ok) {
      setFormError(result.error)
      return
    }
    setMotive("")
    setLink("")
    setFormKey(null)
    setSelMinutes(null)
    await refresh()
  }

  // Justifica el EXCESO de un período (083): mismo flujo (motivo/link, slider,
  // inmutabilidad) pero ancla por fecha + período (`anchorKind='excess'`). El
  // server recomputa el bucket y capea con el clamp O2; el slider se
  // pre-clampea al resto pendiente.
  async function handleExcessSubmit(bucket: BacheExcessWindow) {
    if (!excessMotive.trim()) {
      setExcessFormError("El motivo no puede estar vacío.")
      return
    }
    const pending = Math.max(1, bucket.pendingMinutes)
    const minutes = Math.min(Math.max(1, excessSelMinutes ?? pending), pending)
    setExcessFormPending(true)
    setExcessFormError(null)
    const result = await createGapJustificationAction({
      taskId,
      memberId,
      personId: personId ?? null,
      gapDate: bucket.date,
      minutes,
      motive: excessMotive.trim(),
      link: excessLink.trim() ? excessLink.trim() : null,
      anchorKind: "excess",
      excessPeriod: bucket.period,
    })
    setExcessFormPending(false)
    if (!result.ok) {
      setExcessFormError(result.error)
      return
    }
    setExcessMotive("")
    setExcessLink("")
    setExcessFormKey(null)
    setExcessSelMinutes(null)
    await refresh()
  }

  // Partición por resto pendiente (spec baches-partial-justify): un parcial
  // (20/50) sigue en abiertas con acción al remanente; solo el total (50/50,
  // sin resto) va a justificadas. Suma con minutos almacenados, no con el
  // neto de la ventana.
  const fullyJustified = windows?.filter((window) => windowPendingMinutes(window) <= 0) ?? []
  const openWindows = windows?.filter((window) => windowPendingMinutes(window) > 0) ?? []
  const justifiedMinutes = (windows ?? []).reduce((sum, window) => sum + windowJustifiedMinutes(window), 0)

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Baches · {personName} · {initiativeTitle}
          </DialogTitle>
          <DialogDescription
            title={`Entre un inicio y el siguiente ≥${thresholdMinutes ?? "…"} min o dentro de una misma tarea ≥${INTRA_TASK_BACHE_MIN_SECONDS / 60} min · almuerzo 12:55–14:05 excluido`}
          >
            Tarea ≥10′ o espera ≥10′ · sin almuerzo
          </DialogDescription>
        </DialogHeader>

        {error ? (
          <p className="py-6 text-center text-sm text-destructive">{error}</p>
        ) : windows === null ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando gaps…</p>
            ) : windows.length === 0 && switches.length === 0 && excess.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                Sin gaps de bache para esta persona en el período.
              </p>
            ) : (
          <>
            {fullyJustified.length > 0 ? (
              <div className="space-y-2">
                <p className="text-[11px] font-medium tracking-wide text-blue-600 uppercase dark:text-blue-400">
                  Justificados ({fullyJustified.length})
                </p>
                <ul className="space-y-2">
                  {fullyJustified.map((window) => {
                    const justification = window.justification!
                    const key = `${window.date}-${window.from}-${window.to}`
                    return (
                      <li
                        key={key}
                        className="rounded-xl border border-blue-500/20 bg-blue-500/10 px-3 py-2.5"
                      >
                        <div className="flex items-center gap-3">
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{window.date}</span>
                          <p className="min-w-0 flex-1 text-sm font-medium tabular-nums text-foreground">
                            {window.from} → {window.to}
                            {window.kind === "self" ? (
                              <span
                                title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo)"
                                className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                En tarea
                              </span>
                            ) : window.kind === "gap" ? (
                              <span
                                title="Entre tareas: espera hasta la próxima ≥10min"
                                className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                Entre tareas
                              </span>
                            ) : null}
                            {window.fromInitiative || window.toInitiative ? (
                              <span
                                title={`Rotación de iniciativa a ${window.toInitiative ?? "?"}${window.isRotation ? " (vuelve a la anterior del día)" : ""}`}
                                className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                Rotación: {window.fromInitiative ?? "?"} → {window.toInitiative ?? "?"}
                                {window.isRotation ? ` · vuelve a ${window.toInitiative ?? "?"}` : ""}
                              </span>
                            ) : null}
                            {window.crossSource ? (
                              <span
                                title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                                className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                Planilla ↔ Supabase
                              </span>
                            ) : null}
                            {window.pieces && window.pieces.length > 1 ? (
                              <span
                                title="El bache cruza el almuerzo: se cuenta neto por tramos, nunca continuo"
                                className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                {pauseCutHeaderLabel(window.cuts ?? window.pieces?.[0]?.cuts ?? [])}
                              </span>
                            ) : null}
                          </p>
                          <span className="shrink-0 text-sm font-semibold tabular-nums text-blue-600 dark:text-blue-400">
                            {window.minutes}′
                          </span>
                        </div>
                        {window.pieces && window.pieces.length > 1 ? (
                          <ul className="mt-1 space-y-0.5 pl-14">
                            {window.pieces.map((piece) => (
                              <li
                                key={`${piece.from}|${piece.to}`}
                                className="text-[11px] tabular-nums text-muted-foreground"
                              >
                                {piece.from} → {piece.to} · {piece.minutes}′ · {pauseCutPieceLabel(piece.cuts ?? window.cuts ?? [])}
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <p className="mt-1.5 text-sm text-foreground">{justification.motive}</p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          {justification.link ? (
                            <a
                              href={justification.link}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded-full bg-blue-500/10 px-2.5 py-1 text-xs font-medium text-blue-600 transition-colors hover:bg-blue-500/20 dark:text-blue-400"
                            >
                              Ver link justificado
                            </a>
                          ) : null}
                          <span className="text-[11px] text-muted-foreground">
                            Justificado por {justification.authorName ?? "supervisor"} ·{" "}
                            {justification.createdAt.slice(0, 10)}
                          </span>
                          {window.canVoid ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={voidPending === justification.id}
                              onClick={() => handleVoid(justification.id)}
                              className="ml-auto h-7 text-xs text-muted-foreground hover:text-destructive"
                            >
                              {voidPending === justification.id ? "Anulando…" : "Anular"}
                            </Button>
                          ) : null}
                        </div>
                        <VoidedJustificationTraces items={window.voidedJustifications} />
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : null}

            {openWindows.length > 0 ? (
              <div className="space-y-1">
                {fullyJustified.length > 0 ? (
                  <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                    Sin justificar ({openWindows.length})
                  </p>
                ) : null}
                <ul className="divide-y divide-foreground/5">
                  {openWindows.map((window, index) => {
                    const key = `${window.date}-${window.from}-${window.to}`
                    const formOpen = formKey === key
                    const net = window.minutes
                    const justified = windowJustifiedMinutes(window)
                    const pending = windowPendingMinutes(window)
                    const sel = Math.min(Math.max(1, selMinutes ?? pending), Math.max(1, pending))
                    const isPartial = justified > 0 && pending > 0
                    return (
                      <li key={`${window.date}-${window.from}-${index}`} className="gap-3 py-2.5">
                        <div className="flex items-center gap-3">
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{window.date}</span>
                          <div className="min-w-0 flex-1">
                            <p className="text-sm font-medium tabular-nums text-foreground">
                              {window.from} → {window.to}
                              {window.kind === "self" ? (
                                <span
                                  title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo)"
                                  className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                >
                                  En tarea
                                </span>
                              ) : window.kind === "gap" ? (
                                <span
                                  title="Entre tareas: espera hasta la próxima ≥10min"
                                  className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                >
                                  Entre tareas
                                </span>
                              ) : null}
                              {window.fromInitiative || window.toInitiative ? (
                                <span
                                  title={`Rotación de iniciativa a ${window.toInitiative ?? "?"}${window.isRotation ? " (vuelve a la anterior del día)" : ""}`}
                                  className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                >
                                  Rotación: {window.fromInitiative ?? "?"} → {window.toInitiative ?? "?"}
                                  {window.isRotation ? ` · vuelve a ${window.toInitiative ?? "?"}` : ""}
                                </span>
                              ) : null}
                              {window.crossSource ? (
                                <span
                                  title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                                  className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                >
                                  Planilla ↔ Supabase
                                </span>
                              ) : null}
                              {window.pieces && window.pieces.length > 1 ? (
                                <span
                                  title="El bache cruza el almuerzo: se cuenta neto por tramos, nunca continuo"
                                  className="ml-2 rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                                >
                                  {pauseCutHeaderLabel(window.cuts ?? window.pieces?.[0]?.cuts ?? [])}
                                </span>
                              ) : null}
                            </p>
                            {window.pieces && window.pieces.length > 1 ? (
                              <ul className="mt-0.5 space-y-0.5">
                                {window.pieces.map((piece) => (
                                  <li
                                    key={`${piece.from}|${piece.to}`}
                                    className="text-[11px] tabular-nums text-muted-foreground"
                                  >
                                    {piece.from} → {piece.to} · {piece.minutes}′ · {pauseCutPieceLabel(piece.cuts ?? window.cuts ?? [])}
                                  </li>
                                ))}
                              </ul>
                            ) : null}
                            {window.minutes >= LONG_BACHE_MINUTES ? (
                              <Badge variant="destructive" className="mt-0.5">
                                Bache largo
                              </Badge>
                            ) : null}
                          </div>
                          <span className="shrink-0 text-sm font-semibold tabular-nums text-destructive">
                            {isPartial ? `${justified}/${net}` : `${net}′`}
                          </span>
                        </div>
                        {isPartial ? (
                          <ul className="mt-1.5 space-y-1.5">
                            {(window.justifications ?? []).map((item) => (
                              <li key={item.id} className="rounded-lg bg-blue-500/10 px-2.5 py-1.5">
                                <p className="flex flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 flex-1 text-xs text-foreground">
                                    {item.motive} · {item.minutes}′
                                  </span>
                                  {window.canVoid ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      disabled={voidPending === item.id}
                                      onClick={() => handleVoid(item.id)}
                                      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                                    >
                                      {voidPending === item.id ? "Anulando…" : "Anular"}
                                    </Button>
                                  ) : null}
                                </p>
                                <p className="mt-0.5 text-[11px] text-muted-foreground">
                                  Justificado por {item.authorName ?? "supervisor"} · {item.createdAt.slice(0, 10)}
                                </p>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        <VoidedJustificationTraces items={window.voidedJustifications} />
                        {window.canJustify && !formOpen ? (
                          <div className="mt-1.5 flex justify-end">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              onClick={() => {
                                setFormKey(key)
                                setSelMinutes(pending)
                                setMotive("")
                                setLink("")
                                setFormError(null)
                              }}
                            >
                              {isPartial ? `Justificar restante (${pending}′)` : "Justificar"}
                            </Button>
                          </div>
                        ) : null}
                        {window.canJustify && formOpen ? (
                          <div className="mt-2 space-y-2 rounded-xl border border-foreground/10 bg-muted/30 p-3">
                            <p className="text-[11px] tabular-nums text-muted-foreground">
                              {justified > 0
                                ? `La ventana neta es ${net}′ (sin almuerzo) — ${justified}/${net} ya justificados.`
                                : `La ventana neta es ${net}′ (sin almuerzo) — se registra ${net}′.`}
                            </p>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`minutes-${key}`} className="text-xs">
                                Minutos a justificar — {sel}′ de {pending}′ pendientes ({justified}/{net})
                              </Label>
                              <div className="flex items-center gap-3">
                                <Slider
                                  {...minutesSliderProps(selMinutes ?? pending, pending, setSelMinutes)}
                                  className="flex-1"
                                  aria-label="Minutos a justificar"
                                />
                                <span
                                  aria-live="polite"
                                  title="Minutos a justificar (se actualiza al arrastrar)"
                                  className="shrink-0 text-xs font-medium tabular-nums text-foreground"
                                >
                                  {sel}′
                                </span>
                              </div>
                            </div>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`motive-${key}`} className="text-xs">
                                Motivo
                              </Label>
                              <Textarea
                                id={`motive-${key}`}
                                value={motive}
                                onChange={(event) => setMotive(event.target.value)}
                                placeholder="Ej: 1:1 con gerencia no agendado"
                                rows={2}
                                className="text-sm"
                              />
                            </div>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`link-${key}`} className="text-xs">
                                Link (opcional)
                              </Label>
                              <Input
                                id={`link-${key}`}
                                value={link}
                                onChange={(event) => setLink(event.target.value)}
                                placeholder="https://…"
                                inputMode="url"
                                className="h-8 text-sm"
                              />
                            </div>
                            {formError ? <p className="text-xs text-destructive">{formError}</p> : null}
                            <div className="flex justify-end gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={formPending}
                                onClick={() => {
                                  setFormKey(null)
                                  setFormError(null)
                                  setSelMinutes(null)
                                }}
                              >
                                Cancelar
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={formPending}
                                onClick={() => handleSubmit(window)}
                              >
                                {formPending ? "Enviando…" : "Enviar"}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : null}

            {/* Exceso por período (rework-baches Fase 7): piezas sub-10-min por
                encima del máximo tolerable, acumuladas por período (tope 1 h).
                Suma al total y el neto descuenta lo justificado (R6/R7). Mismo
                slider y semántica de anular (por id) que las ventanas. */}
            {excess.length > 0 ? (
              <div className="space-y-1">
                <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
                  Exceso por período ({excess.length})
                </p>
                <ul className="divide-y divide-foreground/5">
                  {excess.map((bucket) => {
                    const key = excessBucketFormKey(bucket.date, bucket.period)
                    const formOpen = excessFormKey === key
                    const pending = Math.max(1, bucket.pendingMinutes)
                    const sel = Math.min(Math.max(1, excessSelMinutes ?? pending), pending)
                    const total = bacheMinutes(bucket.seconds)
                    const isPartial = bucket.justifiedMinutes > 0 && bucket.pendingMinutes > 0
                    return (
                      <li key={key} className="py-2.5">
                        <div className="flex items-center gap-3">
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{bucket.date}</span>
                          <div className="min-w-0 flex-1">
                            <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium tabular-nums text-foreground">
                              {EXCESS_PERIOD_LABEL[bucket.period]}
                              <span
                                title="Exceso: huecos menores a 10 min por encima del máximo tolerable, acumulados por período (tope 1 h). Suma al total; el neto descuenta lo justificado."
                                className="rounded-full bg-amber-500/10 px-2 py-0.5 text-[10px] font-medium text-amber-600 dark:text-amber-400"
                              >
                                Exceso
                              </span>
                            </p>
                            <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground">
                              {total}′ · {bucket.justifiedMinutes} justificados · {bucket.pendingMinutes} pendientes
                            </p>
                          </div>
                          <span className="shrink-0 text-sm font-semibold tabular-nums text-amber-600 dark:text-amber-400">
                            {isPartial ? `${bucket.justifiedMinutes}/${total}` : `${total}′`}
                          </span>
                        </div>
                        {bucket.justifications.length > 0 ? (
                          <ul className="mt-1.5 space-y-1.5">
                            {bucket.justifications.map((item) => (
                              <li key={item.id} className="rounded-lg bg-amber-500/10 px-2.5 py-1.5">
                                <p className="flex flex-wrap items-center gap-1.5">
                                  <span className="min-w-0 flex-1 text-xs text-foreground">
                                    {item.motive} · {item.minutes}′
                                  </span>
                                  {item.link ? (
                                    <a
                                      href={item.link}
                                      target="_blank"
                                      rel="noreferrer"
                                      className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
                                    >
                                      Ver link
                                    </a>
                                  ) : null}
                                  {bucket.canVoid ? (
                                    <Button
                                      type="button"
                                      variant="ghost"
                                      size="sm"
                                      disabled={voidPending === item.id}
                                      onClick={() => handleVoid(item.id)}
                                      className="h-6 px-2 text-[11px] text-muted-foreground hover:text-destructive"
                                    >
                                      {voidPending === item.id ? "Anulando…" : "Anular"}
                                    </Button>
                                  ) : null}
                                </p>
                                <p className="mt-0.5 text-[11px] text-muted-foreground">
                                  Justificado por {item.authorName ?? "supervisor"} · {item.createdAt.slice(0, 10)}
                                </p>
                              </li>
                            ))}
                          </ul>
                        ) : null}
                        {bucket.canJustify && !formOpen ? (
                          <div className="mt-1.5 flex justify-end">
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              className="h-7 text-xs"
                              onClick={() => {
                                setExcessFormKey(key)
                                setExcessSelMinutes(pending)
                                setExcessMotive("")
                                setExcessLink("")
                                setExcessFormError(null)
                              }}
                            >
                              {isPartial ? `Justificar restante (${bucket.pendingMinutes}′)` : "Justificar"}
                            </Button>
                          </div>
                        ) : null}
                        {bucket.canJustify && formOpen ? (
                          <div className="mt-2 space-y-2 rounded-xl border border-foreground/10 bg-muted/30 p-3">
                            <p className="text-[11px] tabular-nums text-muted-foreground">
                              {EXCESS_PERIOD_LABEL[bucket.period]} — {total}′ de exceso
                              {bucket.justifiedMinutes > 0
                                ? ` (${bucket.justifiedMinutes}′ ya justificados).`
                                : " (se registra el período entero)."}
                            </p>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`excess-minutes-${key}`} className="text-xs">
                                Minutos a justificar — {sel}′ de {bucket.pendingMinutes}′ pendientes
                              </Label>
                              <div className="flex items-center gap-3">
                                <Slider
                                  {...minutesSliderProps(excessSelMinutes ?? pending, pending, setExcessSelMinutes)}
                                  className="flex-1"
                                  aria-label="Minutos de exceso a justificar"
                                />
                                <span
                                  aria-live="polite"
                                  title="Minutos a justificar (se actualiza al arrastrar)"
                                  className="shrink-0 text-xs font-medium tabular-nums text-foreground"
                                >
                                  {sel}′
                                </span>
                              </div>
                            </div>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`excess-motive-${key}`} className="text-xs">
                                Motivo
                              </Label>
                              <Textarea
                                id={`excess-motive-${key}`}
                                value={excessMotive}
                                onChange={(event) => setExcessMotive(event.target.value)}
                                placeholder="Ej: micro-pausas de coordinación no agendadas"
                                rows={2}
                                className="text-sm"
                              />
                            </div>
                            <div className="grid gap-1.5">
                              <Label htmlFor={`excess-link-${key}`} className="text-xs">
                                Link (opcional)
                              </Label>
                              <Input
                                id={`excess-link-${key}`}
                                value={excessLink}
                                onChange={(event) => setExcessLink(event.target.value)}
                                placeholder="https://…"
                                inputMode="url"
                                className="h-8 text-sm"
                              />
                            </div>
                            {excessFormError ? <p className="text-xs text-destructive">{excessFormError}</p> : null}
                            <div className="flex justify-end gap-2">
                              <Button
                                type="button"
                                variant="ghost"
                                size="sm"
                                disabled={excessFormPending}
                                onClick={() => {
                                  setExcessFormKey(null)
                                  setExcessFormError(null)
                                  setExcessSelMinutes(null)
                                }}
                              >
                                Cancelar
                              </Button>
                              <Button
                                type="button"
                                size="sm"
                                disabled={excessFormPending}
                                onClick={() => handleExcessSubmit(bucket)}
                              >
                                {excessFormPending ? "Enviando…" : "Enviar"}
                              </Button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    )
                  })}
                </ul>
              </div>
            ) : null}

            {/* Sección MUDA de cambios de iniciativa: huecos cubiertos por
                trabajo en OTRA iniciativa. No son baches y no totalizan — se
                listan para explicar el porqué. Estilo apagado a propósito. */}
            {switches.length > 0 ? (
              <div
                title="No cuenta como bache: la persona trabajó en otra iniciativa en ese rango"
                className="rounded-xl border border-foreground/10 bg-muted/30 px-3 py-2.5"
              >
                <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  Cambios de iniciativa · {switches.length}
                </p>
                <ul className="mt-1 space-y-0.5">
                  {switches.map((item) => (
                    <li
                      key={`${item.date}|${item.from}|${item.to}`}
                      className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
                    >
                      <span className="min-w-0 truncate">
                        {item.date} · {item.from} → {item.to} · {bacheMinutes(item.seconds)}′ ·{" "}
                        {item.coveredBy.join(", ")}
                      </span>
                    </li>
                  ))}
                </ul>
                <p className="mt-1 text-[11px] text-muted-foreground/80">
                  No cuenta como bache: la persona trabajó en otra iniciativa en ese rango.
                </p>
              </div>
            ) : null}

            <p className="border-t border-foreground/5 pt-2 text-center text-xs tabular-nums text-muted-foreground">
              {windows.length} gap(s) · {totalMinutes} min en el período
              {justifiedMinutes > 0 ? (
                <span className="text-blue-600 dark:text-blue-400"> · {justifiedMinutes} min justificados</span>
              ) : null}
              {excess.length > 0 ? (
                <span className="text-amber-600 dark:text-amber-400">
                  {" "}
                  · {excess.length} {excess.length === 1 ? "período con exceso" : "períodos con exceso"}
                </span>
              ) : null}
              {switches.length > 0 ? (
                <span className="text-muted-foreground">
                  {" "}
                  · {switches.length}{" "}
                  {switches.length === 1 ? "cambio de iniciativa" : "cambios de iniciativa"}
                </span>
              ) : null}
            </p>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
