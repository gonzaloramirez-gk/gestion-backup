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
import { Textarea } from "@/components/ui/textarea"
import type { AccessLogEntry } from "@/lib/db/repos/login-logs"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { getBacheWindowsAction, type BacheSwitchWindow, type JustifiedBacheWindow } from "@/lib/actions/pm-dashboard"
import {
  createGapJustificationAction,
  voidGapJustificationAction,
} from "@/lib/actions/gap-justifications"
import { INTRA_TASK_BACHE_MIN_SECONDS, LONG_BACHE_MINUTES, netMinutesOfWindowHM, pauseCutHeaderLabel, pauseCutPieceLabel } from "@/lib/domain/baches"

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
 * Ventana a auto-abrir (pura, testeable): solo sin justificar + canJustify +
 * clave exacta. Justificadas/permisos/faltantes → null (modo Ver/lista).
 */
export function findAutoOpenWindow(
  windows: JustifiedBacheWindow[],
  initialFormKey: string | null | undefined,
): JustifiedBacheWindow | null {
  if (!initialFormKey) return null
  const target = windows.find((window) => bacheWindowFormKey(window.date, window.from, window.to) === initialFormKey)
  if (!target) return null
  if (target.justification !== null) return null
  if (!target.canJustify) return null
  return target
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
  // Una auto-apertura por clave: evita reabrir tras Cancelar/Enviar.
  const autoOpenedRef = useRef<string | null>(null)

  const refresh = useCallback(() => {
    setFormKey(null)
    setFormError(null)
    return getBacheWindowsAction(taskId, memberId, desde, hasta, personId).then((result) => {
      if (result.ok) {
        setWindows(result.data.windows)
        setSwitches(result.data.switches)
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
  // esa ventana sigue sin justificar + canJustify, el form abre solo en la
  // carga, sin el click intermedio. Ver (justificada/null) queda en detalle.
  useEffect(() => {
    if (!open) return
    let cancelled = false
    getBacheWindowsAction(taskId, memberId, desde, hasta, personId).then(
      (result) => {
        if (cancelled) return
        if (result.ok) {
          setWindows(result.data.windows)
          setSwitches(result.data.switches)
          setTotalMinutes(result.data.totalMinutes)
          setThresholdMinutes(result.data.thresholdMinutes)
          if (initialFormKey && autoOpenedRef.current !== initialFormKey) {
            const target = findAutoOpenWindow(result.data.windows, initialFormKey)
            if (target) {
              autoOpenedRef.current = initialFormKey
              setFormKey(initialFormKey)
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
      setError(null)
      setFormKey(null)
      setFormError(null)
      setMotive("")
      setLink("")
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
    setFormPending(true)
    setFormError(null)
    const result = await createGapJustificationAction({
      taskId,
      memberId,
      personId: personId ?? null,
      gapDate: window.date,
      windowFrom: window.from,
      windowTo: window.to,
      minutes: window.minutes,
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
    await refresh()
  }

  const justified = windows?.filter((window) => window.justification !== null) ?? []
  const unjustified = windows?.filter((window) => window.justification === null) ?? []
  const justifiedMinutes = justified.reduce((sum, window) => sum + window.minutes, 0)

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
            ) : windows.length === 0 && switches.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                Sin gaps de bache para esta persona en el período.
              </p>
            ) : (
          <>
            {justified.length > 0 ? (
              <div className="space-y-2">
                <p className="text-[11px] font-medium tracking-wide text-blue-600 uppercase dark:text-blue-400">
                  Justificados ({justified.length})
                </p>
                <ul className="space-y-2">
                  {justified.map((window) => {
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
                            {window.autoBreak ? (
                              <span
                                title={`Break automático: ${Math.round((window.autoBreakSeconds ?? 0) / 60)}′ no cuentan (primeros 15 min de inactividad de la franja, una vez por franja/persona/día/tarea)`}
                                className="ml-2 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                              >
                                Break automático · {Math.round((window.autoBreakSeconds ?? 0) / 60)}′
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

            {unjustified.length > 0 ? (
              <div className="space-y-1">
                {justified.length > 0 ? (
                  <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                    Sin justificar ({unjustified.length})
                  </p>
                ) : null}
                <ul className="divide-y divide-foreground/5">
                  {unjustified.map((window, index) => {
                    const key = `${window.date}-${window.from}-${window.to}`
                    const formOpen = formKey === key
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
                              {window.autoBreak ? (
                                <span
                                  title={`Break automático: ${Math.round((window.autoBreakSeconds ?? 0) / 60)}′ no cuentan (primeros 15 min de inactividad de la franja, una vez por franja/persona/día/tarea)`}
                                  className="ml-2 rounded-full bg-emerald-500/10 px-2 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400"
                                >
                                  Break automático · {Math.round((window.autoBreakSeconds ?? 0) / 60)}′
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
                            {window.minutes}′
                          </span>
                        </div>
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
                                setMotive("")
                                setLink("")
                                setFormError(null)
                              }}
                            >
                              Justificar
                            </Button>
                          </div>
                        ) : null}
                        {window.canJustify && formOpen ? (
                          <div className="mt-2 space-y-2 rounded-xl border border-foreground/10 bg-muted/30 p-3">
                            <p className="text-[11px] tabular-nums text-muted-foreground">
                              {(() => {
                                const net = netMinutesOfWindowHM(window.from, window.to)
                                return `La ventana neta es ${net}′ (sin almuerzo) — se registra ${net}′.`
                              })()}
                            </p>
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
                        {item.date} · {item.from} → {item.to} · {Math.round(item.seconds / 60)}′ ·{" "}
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
