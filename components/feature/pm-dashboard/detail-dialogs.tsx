"use client"

/**
 * Diálogos de backing data del bento /pm — el respaldo de cada métrica:
 * ventanas de bache (de → hasta) por persona/inciativa y accesos del día
 * de una persona. Todo on-demand: el fetch de ventanas ocurre al abrir.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"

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
import type { AccessLogEntry } from "@/lib/db/repos/login-logs-switch"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { IpProvidersLine } from "@/components/feature/ip-providers"
import { IpRiskBadge } from "@/components/feature/ip-risk-badge"
import {
  auditPiecesByBucket,
  ExcessJustifyList,
  defaultExcessJustifyMinutes,
  excessBucketFormKey,
  type ExcessBucketAuditGap,
  type ExcessJustifyReconcile,
} from "@/components/feature/baches/excess-by-period"
import { getBacheWindowsAction, type BacheAuditGapPiece, type BacheExcessWindow, type BacheMeetingWindow, type BacheSwitchWindow, type JustifiedBacheWindow, type OrphanBacheJustification } from "@/lib/actions/pm-dashboard"
import {
  createGapJustificationAction,
  voidGapJustificationAction,
} from "@/lib/actions/gap-justifications"
import { bacheMinutes, formatBacheMinutes, LONG_BACHE_MINUTES, pauseCutHeaderLabel, pauseCutPieceLabel } from "@/lib/domain/baches"
import { toArgTime } from "@/lib/domain/date"

// Re-export de compatibilidad: la clave y el default del slider de exceso viven
// ahora en el componente COMPARTIDO (`excess-by-period.tsx`, D7); este módulo
// los sigue exponiendo porque los tests y consumidores los importan de acá.
export { defaultExcessJustifyMinutes, excessBucketFormKey }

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
                  <IpProvidersLine log={entry} className="mt-0.5" />
                </div>
                <IpRiskBadge risk={entry.ipRisk} isProxy={entry.ipIsProxy} />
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

/**
 * Agrupa las piezas del audit servidas por el server con la MISMA función que
 * el resto de las superficies (`groupTimelineGapsByExcessBucket`): el PM ve el
 * desplegable "Ver cortitos" sin timeline cargada en el cliente (fix PM
 * 2026-10-11). Piezas de varias fechas: se agrupan por fecha y se mergean los
 * mapas (las claves ya llevan la fecha).
 */
function auditFromServerPieces(
  pieces: readonly BacheAuditGapPiece[],
  toleranceSeconds: number,
): Map<string, ExcessBucketAuditGap[]> {
  return auditPiecesByBucket(pieces, toleranceSeconds)
}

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
  /**
   * Cortitos por bucket para auditar (usuario/día/período), ya agrupados con
   * `groupTimelineGapsByExcessBucket` desde una timeline YA cargada por quien
   * abre el diálogo (0 queries nuevas). El `MemberDayDialog` lo arma de su
   * propia timeline; la vista agregada de planilla (/seguimiento) lo arma de
   * `report.timelines`. Ausente (superficies PM sin timeline): el diálogo arma
   * el desplegable con las piezas que sirve `getBacheWindowsAction`
   * (`data.auditGaps`, misma extracción que los buckets) y la misma agrupación
   * compartida — el bucket sigue con justificar/anular intactos.
   */
  auditByBucket?: ReadonlyMap<string, readonly ExcessBucketAuditGap[]>
  /**
   * Filas "fuera de período" first-class (fix R5): el término del header que
   * NO alimenta ningún bucket. Permite que un caller con gaps ya cargados pero
   * sin timeline completa (p. ej. planilla) igual rinda la sección — sin esto
   * el modal ocultaba minutos que el header cuenta.
   */
  outsidePeriod?: readonly ExcessBucketAuditGap[]
  /**
   * Footer ÚNICO de cierre: términos COMPLETOS del header por categoría (bruto
   * justificado + pendiente). `ExcessJustifyList` lo usa para mostrar "Total …
   * libres · justificados · pendientes" y una línea de detalle por categoría,
   * así el total cierra con el header. El pie resumido legacy (conteo de gaps y
   * minutos del período) se eliminó: era el segundo footer con números que no
   * cerraban.
   */
  reconcile?: ExcessJustifyReconcile
}

/**
 * Clave del form por ventana (misma que el `formKey` interno
 * `fecha-desde-hasta`): la usa el day-dialog para pedir apertura directa.
 */
export function bacheWindowFormKey(date: string, from: string, to: string): string {
  return `${date}-${from}-${to}`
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
  auditByBucket: auditByBucketProp,
  outsidePeriod,
  reconcile,
}: BachePersonDialogProps) {
  const [windows, setWindows] = useState<JustifiedBacheWindow[] | null>(null)
  // Horas de productividad (misma exclusión que Calendar): se muestran como
  // nota para explicar por qué el bache del período es menor o no aparece.
  const [productivity, setProductivity] = useState<BacheMeetingWindow[]>([])
  // Huecos cubiertos por otra iniciativa (cambios de iniciativa): no son
  // baches y no totalizan — se listan aparte para explicar por qué no cuentan.
  const [switches, setSwitches] = useState<BacheSwitchWindow[]>([])
  // Justificaciones huérfanas (decisión 2026-09-25): su ventana ya no es
  // bache (la fila de planilla es trabajo). No cuentan ni totalizan — se
  // listan para poder anularlas.
  const [orphanJustifications, setOrphanJustifications] = useState<OrphanBacheJustification[]>([])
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
  // Exceso por período (rework-baches Fase 7, D7): viaja en `data.excess` con
  // sus filas activas (id) para justificar/anular; el bloque interactivo vive
  // en el componente COMPARTIDO `ExcessJustifyList`.
  const [excess, setExcess] = useState<BacheExcessWindow[]>([])
  // Audit "Ver cortitos" servido por el server (fix PM 2026-10-11): las
  // superficies PM no tienen timeline cargada en el cliente; el fetch trae las
  // piezas y acá se agrupan con la función compartida. El prop explícito
  // (callers con timeline) tiene prioridad.
  const [serverAudit, setServerAudit] = useState<{
    pieces: BacheAuditGapPiece[]
    toleranceSeconds: number
  } | null>(null)
  // Una auto-apertura por clave: evita reabrir tras Cancelar/Enviar.
  const autoOpenedRef = useRef<string | null>(null)

  const refresh = useCallback(() => {
    setFormKey(null)
    setFormError(null)
    setSelMinutes(null)
    return getBacheWindowsAction(taskId, memberId, desde, hasta, personId).then((result) => {
      if (result.ok) {
        setWindows(result.data.windows)
        setSwitches(result.data.switches)
        setProductivity(result.data.productivity ?? [])
        setOrphanJustifications(result.data.orphanJustifications)
        setExcess(result.data.excess)
        setThresholdMinutes(result.data.thresholdMinutes)
        setServerAudit({ pieces: result.data.auditGaps, toleranceSeconds: result.data.auditToleranceSeconds })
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
          setProductivity(result.data.productivity ?? [])
          setOrphanJustifications(result.data.orphanJustifications)
          setExcess(result.data.excess)
          setThresholdMinutes(result.data.thresholdMinutes)
          setServerAudit({ pieces: result.data.auditGaps, toleranceSeconds: result.data.auditToleranceSeconds })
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

  // El desplegable de cortitos: prop explícito si vino (callers con timeline
  // cargada); si no, las piezas del server agrupadas con la MISMA función
  // compartida que el resto de las superficies.
  const auditByBucket = useMemo(
    () =>
      auditByBucketProp ??
      (serverAudit ? auditFromServerPieces(serverAudit.pieces, serverAudit.toleranceSeconds) : undefined),
    [auditByBucketProp, serverAudit],
  )

  function handleOpenChange(next: boolean) {
    if (!next) {
      setWindows(null)
      setSwitches([])
      setProductivity([])
      setOrphanJustifications([])
      setExcess([])
      setServerAudit(null)
      setError(null)
      setFormKey(null)
      setFormError(null)
      setSelMinutes(null)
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

  // Partición por resto pendiente (spec baches-partial-justify): un parcial
  // (20/50) sigue en abiertas con acción al remanente; solo el total (50/50,
  // sin resto) va a justificadas. Suma con minutos almacenados, no con el
  // neto de la ventana.
  const fullyJustified = windows?.filter((window) => windowPendingMinutes(window) <= 0) ?? []
  const openWindows = windows?.filter((window) => windowPendingMinutes(window) > 0) ?? []

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent className="max-h-[80vh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            Baches · {personName} · {initiativeTitle}
          </DialogTitle>
          <DialogDescription
            title={`Entre un inicio y el siguiente ≥${thresholdMinutes ?? "…"} min o dentro de una misma tarea (remanente ≥${thresholdMinutes ?? "…"} min) · almuerzo 12:55–14:05 excluido`}
          >
            Tarea ≥10′ o espera ≥10′ · sin almuerzo
          </DialogDescription>
        </DialogHeader>

        {productivity.length > 0 ? (
          <div className="rounded-xl border border-violet-500/20 bg-violet-500/10 px-3 py-2 text-xs text-violet-700 dark:text-violet-300">
            <span className="font-medium">Horas de productividad:</span>{" "}
            {productivity
              .map(
                (window) =>
                  `${window.date} ${toArgTime(new Date(window.fromMs))}–${toArgTime(new Date(window.toMs))}`,
              )
              .join(" · ")}
            . Se excluyen del bache, igual que una reunión.
          </div>
        ) : null}

        {error ? (
          <p className="py-6 text-center text-sm text-destructive">{error}</p>
        ) : windows === null ? (
          <p className="py-6 text-center text-sm text-muted-foreground">Cargando gaps…</p>
            ) : windows.length === 0 && switches.length === 0 && excess.length === 0 && orphanJustifications.length === 0 ? (
              <p className="py-6 text-center text-sm text-muted-foreground">
                Sin gaps de bache para esta persona en el período.
              </p>
            ) : (
          <>
            {/* Jerarquía del modal (spec baches-modal-hierarchy): el lector
                tiene que resolver en segundos QUÉ falta justificar, CUÁNTO
                tiempo son, CUÁNDO y con QUÉ acción. Por eso el orden es
                (1) baches sin justificar —la prioridad visual—, (2) exceso por
                período y (3) el resumen del día (que vive dentro del bloque
                compartido). Todo lo que no exige una decisión —los ya
                justificados, las justificaciones que ya no aplican y los
                cambios de iniciativa— queda al final, en una cola apagada y
                separada por un filete: se conserva, no compite. */}
            <div className="space-y-5">
              {openWindows.length > 0 ? (
                <section aria-label="Baches sin justificar" className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h3 className="text-[11px] font-medium tracking-wide text-foreground uppercase">
                      Baches sin justificar ({openWindows.length})
                    </h3>
                    <span
                      title="Bache: pausa neta (dentro de una tarea o espera hasta la siguiente) de 10 min o más."
                      className="text-[10px] tracking-wide text-muted-foreground/70 uppercase"
                    >
                      {"baches ≥10′"}
                    </span>
                  </div>
                  <ul className="space-y-2.5">
                    {openWindows.map((window, index) => {
                      const key = `${window.date}-${window.from}-${window.to}`
                      const formOpen = formKey === key
                      const net = window.minutes
                      const justified = windowJustifiedMinutes(window)
                      const pending = windowPendingMinutes(window)
                      const sel = Math.min(Math.max(1, selMinutes ?? pending), Math.max(1, pending))
                      const isPartial = justified > 0 && pending > 0
                      return (
                        <li
                          key={`${window.date}-${window.from}-${index}`}
                          className="rounded-xl border border-destructive/25 bg-destructive/5 px-3.5 py-3"
                        >
                          <div className="flex items-start justify-between gap-3">
                            <div className="min-w-0 flex-1">
                              {/* Cuánto primero: el tiempo es el dato que contesta
                                  la pregunta del modal, y va solo en su renglón. */}
                              <p className="flex items-baseline gap-1.5">
                                <span className="text-2xl leading-none font-semibold tabular-nums text-destructive">
                                  {formatBacheMinutes((isPartial ? pending : net) * 60)}
                                </span>
                                <span className="text-[11px] tracking-wide text-muted-foreground/80 uppercase">
                                  {isPartial ? "pendientes" : "sin justificar"}
                                </span>
                              </p>
                              {/* Cuándo: el rango, apenas por debajo de la cifra. */}
                              <p className="mt-1.5 text-sm font-medium tabular-nums text-foreground">
                                {window.from} → {window.to}
                              </p>
                              {/* Cuándo día y en qué estado de la cuenta, a la
                                  altura de una nota. */}
                              <p className="mt-0.5 text-[11px] tabular-nums text-muted-foreground/80">
                                {window.date}
                                {isPartial ? ` · ${justified}′ de ${net}′ justificados` : null}
                              </p>
                            </div>
                            {window.minutes >= LONG_BACHE_MINUTES ? (
                              <Badge variant="destructive">Bache largo</Badge>
                            ) : null}
                          </div>
                          {/* Contexto demotado (tipo de bache, rotación, fuente,
                              corte por pausa): está, pero en una sola línea
                              apagada que no compite con la cifra ni el botón. */}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {window.kind === "self" ? (
                              <span
                                title="En tarea: pausa dentro de una tarea abierta ≥10min (neto, sin almuerzo)"
                                className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                En tarea
                              </span>
                            ) : window.kind === "gap" ? (
                              <span
                                title="Entre tareas: espera hasta la próxima ≥10min"
                                className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                Entre tareas
                              </span>
                            ) : null}
                            {window.fromInitiative || window.toInitiative ? (
                              <span
                                title={`Rotación de iniciativa a ${window.toInitiative ?? "?"}${window.isRotation ? " (vuelve a la anterior del día)" : ""}`}
                                className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                Rotación: {window.fromInitiative ?? "?"} → {window.toInitiative ?? "?"}
                                {window.isRotation ? ` · vuelve a ${window.toInitiative ?? "?"}` : ""}
                              </span>
                            ) : null}
                            {window.crossSource ? (
                              <span
                                title="Cambio de fuente: la persona pasó de planilla a Supabase o viceversa"
                                className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                Planilla ↔ Supabase
                              </span>
                            ) : null}
                            {window.pieces && window.pieces.length > 1 ? (
                              <span
                                title="El bache cruza el almuerzo: se cuenta neto por tramos, nunca continuo"
                                className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground"
                              >
                                {pauseCutHeaderLabel(window.cuts ?? window.pieces?.[0]?.cuts ?? [])}
                              </span>
                            ) : null}
                          </div>
                          {window.pieces && window.pieces.length > 1 ? (
                            <ul className="mt-1.5 space-y-0.5 border-l border-foreground/10 pl-3">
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
                          {isPartial ? (
                            <ul className="mt-2 space-y-1.5">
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
                            <div className="mt-2.5 flex justify-end">
                              {/* Alcance UNA VENTANA: la decisión más fina de las
                                  tres, así que es la acción de más peso del
                                  modal (rellena). El de período queda en
                                  `outline` y el "Ver cortitos" es navegación. */}
                              <Button
                                type="button"
                                size="sm"
                                className="h-8 text-xs"
                                onClick={() => {
                                  setFormKey(key)
                                  setSelMinutes(pending)
                                  setMotive("")
                                  setLink("")
                                  setFormError(null)
                                }}
                              >
                                {isPartial ? (
                                  `Justificar restante (${pending}′)`
                                ) : (
                                  <>
                                    Justificar<span className="font-normal opacity-80"> bache</span>
                                  </>
                                )}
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
                </section>
              ) : null}

              {/* (2) Exceso por período y (3) Resumen del día: un solo bloque
                  COMPARTIDO con el diálogo de miembro (/seguimiento) — una sola
                  implementación de render Y del flujo. Reusa anchorKind=excess
                  (083 + clamp O2); el PM queda en lectura por el gate server-side.
                  Los cortitos (`auditByBucket`, HORARIO + aporte por gap que suma
                  el total) los pasa quien abre el diálogo desde su timeline ya
                  cargada; sin ellos el bucket sigue con justificar/anular. */}
              <ExcessJustifyList
                excess={excess}
                anchor={{ taskId, memberId, personId: personId ?? null }}
                onChanged={refresh}
                auditByBucket={auditByBucket}
                outsidePeriod={outsidePeriod}
                reconcile={reconcile}
                showDate={false}
              />

              {/* Cola demotada: nada de esto pide una decisión ahora, así que va
                  después del resumen, con filete y sin competir por atención. */}
              <div className="space-y-5 border-t border-foreground/5 pt-4">
                {fullyJustified.length > 0 ? (
                <section aria-label="Baches justificados" className="space-y-2">
                  <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                    <h3 className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                      Justificados ({fullyJustified.length})
                    </h3>
                    <span
                      title="Bache: pausa neta (dentro de una tarea o espera hasta la siguiente) de 10 min o más."
                      className="text-[10px] tracking-wide text-muted-foreground/70 uppercase"
                    >
                      {"baches ≥10′"}
                    </span>
                  </div>
                  <ul className="space-y-2">
                    {fullyJustified.map((window) => {
                      const justification = window.justification!
                      const key = `${window.date}-${window.from}-${window.to}`
                      return (
                        <li
                          key={key}
                          className="rounded-lg border border-blue-500/20 bg-blue-500/5 px-3 py-2"
                        >
                          <div className="flex items-center gap-3">
                            <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground/70">{window.date}</span>
                            <p className="min-w-0 flex-1 text-xs font-medium tabular-nums text-foreground">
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
                            <span className="shrink-0 text-xs font-medium tabular-nums text-blue-600 dark:text-blue-400">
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
                          <p className="mt-1.5 text-xs text-foreground">{justification.motive}</p>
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
                </section>
              ) : null}

              {/* Justificaciones huérfanas (decisión 2026-09-25): su ventana ya
                  no es bache porque el span de una fila de planilla es TRABAJO.
                  Se listan aparte, NO suman a windows/justificados/pendientes, y
                  el autor puede anularlas con el mismo flujo de las ventanas. */}
              {orphanJustifications.length > 0 ? (
                <div className="space-y-2">
                  <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
                    Ya no aplican ({orphanJustifications.length})
                  </p>
                  <ul className="space-y-2">
                    {orphanJustifications.map((item) => (
                      <li
                        key={item.id}
                        className="rounded-xl border border-amber-500/20 bg-amber-500/5 px-3 py-2.5"
                      >
                        <div className="flex items-center gap-3">
                          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{item.date}</span>
                          <p className="min-w-0 flex-1 text-sm font-medium tabular-nums text-muted-foreground">
                            {item.from} → {item.to}
                          </p>
                          <span className="shrink-0 text-sm font-semibold tabular-nums text-muted-foreground">
                            {item.minutes}′
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm text-muted-foreground">{item.motive}</p>
                        <div className="mt-1.5 flex flex-wrap items-center gap-2">
                          {item.link ? (
                            <a
                              href={item.link}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 rounded-full bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted/70"
                            >
                              Ver link
                            </a>
                          ) : null}
                          <span className="text-[11px] text-muted-foreground">
                            Justificado por {item.authorName ?? "supervisor"} · {item.createdAt.slice(0, 10)}
                          </span>
                          {item.canVoid ? (
                            <Button
                              type="button"
                              variant="ghost"
                              size="sm"
                              disabled={voidPending === item.id}
                              onClick={() => handleVoid(item.id)}
                              className="ml-auto h-7 text-xs text-muted-foreground hover:text-destructive"
                            >
                              {voidPending === item.id ? "Anulando…" : "Anular"}
                            </Button>
                          ) : null}
                        </div>
                      </li>
                    ))}
                  </ul>
                  <p className="text-[11px] text-muted-foreground/80">
                    No hay bache en esa ventana (la fila es trabajo). Podés anularla.
                  </p>
                </div>
              ) : null}

              {/* Sección MUDA de cambios de iniciativa: huecos cubiertos por
                  trabajo en OTRA iniciativa. No son baches y no totalizan — se
                  listan para explicar el porqué. Estilo apagado a propósito. */}
              {switches.length > 0 ? (
                <div
                  title="No cuenta como bache: la persona trabajó en otra iniciativa en ese rango"
                  className="rounded-lg border border-foreground/10 bg-muted/30 px-3 py-2"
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
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  )
}
