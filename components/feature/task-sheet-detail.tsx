"use client"

import { useEffect, useMemo, useRef, useState, useTransition } from "react"
import {
  ArrowLeftRightIcon,
  ChevronDownIcon,
  ClockIcon,
  ExternalLinkIcon,
  GaugeIcon,
  Loader2Icon,
  PauseIcon,
  RefreshCwIcon,
  TimerIcon,
  TriangleAlertIcon,
  TrendingUpIcon,
} from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { TaskGoalForm } from "@/components/feature/task-goal-form"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { useLiveTaskSyncStatus } from "@/components/feature/live-sync-status"
import { TaskGoalList } from "@/components/feature/task-goal-list"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Progress } from "@/components/ui/progress"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { syncTaskSheetAction, getTaskWindowsAction, getTaskMemberPauseNetAction } from "@/lib/actions/tasks"
import { listActiveGapJustificationsAction } from "@/lib/actions/gap-justifications"
import {
  buildJustifiedMinutesMap,
  gapPaintState,
  gapSplitPct,
  justifiedGapViewKey,
} from "@/lib/domain/gap-justification-keys"
import { BachePersonDialog } from "@/components/feature/pm-dashboard/detail-dialogs"
import {
  collectOutsidePeriodGaps,
  groupSheetGapsByExcessBucket,
} from "@/components/feature/baches/excess-by-period"
import type { SheetResult, Task, TaskGapDetail, TaskSheetMember, TaskDayStat, TaskWindow } from "@/lib/domain"
import { countPendingGapDetails } from "@/lib/domain/sheet"
import { netTaskSeconds, parseSheetTimestampMs } from "@/lib/domain/seguimiento"
import { formatBacheMinutes, justifiedBacheSecondsOf, libresBreakdownParts, pendingTaskDayLibres, type SheetPauseTotals } from "@/lib/domain/baches"
import { goalRangeForType } from "@/lib/domain/goal"
import { todayISO } from "@/lib/domain/date"
import type { DayElapsed, TaskGoalView } from "@/lib/services/task-sheets"
import { cn } from "@/lib/utils"

type PeriodId = "daily" | "weekly" | "monthly" | "custom"

const PERIOD_TABS: Array<{ id: PeriodId; label: string }> = [
  { id: "daily", label: "Hoy" },
  { id: "weekly", label: "Esta semana" },
  { id: "monthly", label: "Este mes" },
  { id: "custom", label: "Personalizado" },
]

const RESULT_META: Record<SheetResult, { label: string; className: string }> = {
  done: { label: "Hechas", className: "bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300" },
  found: { label: "Found", className: "bg-sky-500/10 text-sky-700 dark:bg-sky-400/15 dark:text-sky-300" },
  hard_match: { label: "Hard match", className: "bg-indigo-500/10 text-indigo-700 dark:bg-indigo-400/15 dark:text-indigo-300" },
  soft_match: { label: "Soft match", className: "bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300" },
  not_found: { label: "Not found", className: "bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-300" },
  no_match: { label: "No match", className: "bg-violet-500/10 text-violet-700 dark:bg-violet-400/15 dark:text-violet-300" },
  other: { label: "Otros", className: "bg-muted text-muted-foreground" },
}

const RESULT_ORDER: SheetResult[] = ["done", "found", "hard_match", "soft_match", "not_found", "no_match", "other"]

function formatElapsed(seconds: number): string {
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  const secs = seconds % 60
  return secs > 0 ? `${minutes}m ${secs}s` : `${minutes}m`
}

function formatHours(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return h > 0 ? `${h}h ${m}m` : `${m}m`
}

function formatTimeOnly(isoString: string | null | undefined): string {
  if (!isoString) return "—"
  try {
    const d = new Date(isoString)
    if (Number.isNaN(d.getTime())) return isoString.slice(11, 16) || isoString
    return d.toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" })
  } catch {
    return isoString.slice(11, 16) || isoString
  }
}

/**
 * "YYYY-MM-DD HH:MM:SS" → segundos dentro del día. Naive sin TZ (el server
 * corre UTC): NO se usa new Date() para posicionar la barra de cobertura.
 */
function secondsOfDay(timestamp: string): number {
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!match) return 0
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

/** "YYYY-MM-DD HH:MM:SS" → "HH:MM" (substring textual, sin parsing de fecha). */
function formatTimeHM(timestamp: string): string {
  return timestamp.length >= 16 ? timestamp.slice(11, 16) : timestamp
}

/** Segundos dentro del día → "HH:MM" (para el tooltip de la timeline). */
function secondsToHM(seconds: number): string {
  const h = Math.floor(seconds / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`
}

/**
 * Umbral de agrupación de la timeline (2 min): ventanas de trabajo con
 * menos de este hueco se fusionan en un solo bloque con tooltip. Es el
 * mismo umbral que el server usa para no contar gaps sub-2-min como baches
 * (MIN_GAP_SECONDS en lib/services/task-sheets.ts) — no se importa desde
 * el servicio para no arrastrar node:fs al bundle del cliente.
 */
const TIMELINE_MERGE_THRESHOLD_SEC = 2 * 60

type TaskSheetDetailProps = {
  task: Task
  members: Array<TaskSheetMember & { memberName: string; celula: string | null; picture?: string | null }>
  stats: Map<string, Map<string, Partial<Record<SheetResult, number>>>>
  elapsed: Map<string, Map<string, DayElapsed>>
  gaps: Map<string, Map<string, TaskDayStat>>
  gapDetails: Map<string, Map<string, TaskGapDetail[]>>
  /**
   * Intensidad precalculada en el server por (memberId, date) — SOLO para
   * los días con cobertura/gaps. Reemplaza el viejo taskWindows (una entrada
   * por fila de planilla): el payload deja de escalar con el volumen de la
   * hoja. Las ventanas de la timeline se traen bajo demanda al expandir.
   */
  intensity: Map<string, Map<string, number>>
  goalViews: TaskGoalView[]
  /** Objetivos archivados con período fijo (rollover), ordenados por fecha desc. */
  archivedGoalViews?: TaskGoalView[]
  /** PM cross-tenant view: hides sync button and goal creation/edit actions. */
  readOnly?: boolean
  /** Célula activa por default (client-side filter, sin round-trip). */
  defaultCelula?: string | null
  /** Mostrar el selector de células (chips) arriba del detalle. */
  showCelulaFilter?: boolean
  /**
   * Día padre YYYY-MM-DD (modo embebido /seguimiento, legacy ?fecha=):
   * default inicial del rango embebido (Hoy = ese día; semana/mes anclados
   * a ese día). El rango embebido puede expandirse sin tocar los filtros
   * del padre.
   */
  fecha?: string
  /**
   * Rango padre YYYY-MM-DD (modo embebido /seguimiento, ?desde=/¿hasta=):
   * el custom defaultea al rango completo y los presets se anclan al fin.
   * Prevalece sobre `fecha` cuando viene (el padre siempre manda el rango).
   */
  desde?: string
  hasta?: string
  /**
   * Célula padre (modo embebido /seguimiento): filtra miembros sin UI
   * propia — la mandan las pills dependientes vía ?celula=.
   */
  celula?: string | null
  /**
   * Modo embebido /seguimiento (single-view): oculta los selects de célula
   * y el header de sync — la célula la manda el padre (?celula=) y su
   * Actualizar ya revalida ambas fuentes. Muestra: título compacto + fila
   * compacta de fechas (presets + desde/hasta, 100% client-side, sin sync)
   * + Resumen de tiempo + Por miembro.
   */
  hideOwnFilters?: boolean
  /** Subtítulo bajo el nombre (contexto del padre en modo embebido). */
  subtitle?: string
  /**
   * Célula del viewer (supervisor). Los baches solo ofrecen "Justificar"
   * para miembros de su propia célula (el server lo vuelve a exigir);
   * null/omitido = sin filtro client-side (el server igualmente rechaza).
   */
  viewerCelula?: string | null
  /**
   * Pausas contadas por (miembro, fecha) con el modelo NUEVO (rework-baches
   * 2026-09-24): exceso (> tolerancia de la tarea, < 10 min) + baches
   * (>= 10 min) + fuera de período; micros bajo tolerancia y cubiertos afuera.
   * Lo calcula el server en la rama scoped y en `/tasks/[id]` sin alcance
   * (bulk de rango en la page, UN escaneo acotado); ausente = SOLO si la
   * lectura falló (fail-open a headers legacy bache-only, nunca normal).
   */
  pauseTotals?: Map<string, Map<string, SheetPauseTotals>>
  /**
   * Exceso justificado por (miembro, fecha) en SEGUNDOS (cierre del residual
   * de `/tasks/[id]` 2026-09-25): suma apilada de las filas activas
   * `anchor_kind='excess'` (083) del rango, `SUM(minutes) * 60` por día. El
   * header la capea al término exceso neto (`min(apilado, excessNetSeconds)`,
   * ver `pendingTaskDayLibres`) — sin buckets a mano es exacto mientras el
   * apilado respete el clamp O2 de escritura y nunca deja pendientes
   * negativos. La provee el server con UNA lectura acotada al rango
   * (`getActiveExcessForRange` filtrada a la tarea); ausente = sin descuento
   * de exceso (el número no cambia).
   */
  justifiedExcessByMemberDate?: ReadonlyMap<string, ReadonlyMap<string, number>>
  /**
   * Ventanas INTRA de bache por (miembro, fecha): `from/to` = el span de la
   * fila de planilla, `seconds` = el remanente `net − M` (auditoría 2026-09-30).
   *
   * `gapDetails` es la extracción INTER, pero `pauseTotals.bacheSeconds` SÍ
   * cuenta los intra: sin esta lista, la justificación de un intra (que el
   * diálogo acepta y marca como total) no se descontaba del chip "libres" ni
   * del cierre del diálogo de la hoja. `coveredBy` viaja con el veredicto del
   * server para que un intra cubierto (switch) no descuente de otro bache.
   * Ausente = sin baches intra conocidos (el header no resta nada de intra).
   */
  intraBacheWindows?: ReadonlyMap<string, ReadonlyMap<string, readonly TaskGapDetail[]>>
}

function formatDate(dateISO: string): string {
  return new Date(`${dateISO}T00:00:00`).toLocaleDateString("es-AR", {
    day: "numeric",
    month: "short",
    year: "numeric",
  })
}

/** Fecha corta es-AR ("7 ago") — usada para el rango personalizado. */
function formatShortDate(dateISO: string): string {
  return new Date(`${dateISO}T00:00:00`).toLocaleDateString("es-AR", {
    day: "numeric",
    month: "short",
  })
}

function emptyCounts(): Record<SheetResult, number> {
  return { done: 0, found: 0, hard_match: 0, soft_match: 0, not_found: 0, no_match: 0, other: 0 }
}

/**
 * Shipping (iniciativa "Shipping"): vista unificada sin células ni
 * resultados — por persona solo conteo de tareas, baches y timeline. Mismo
 * criterio de título que `isShippingTask` del servicio (no se importa el
 * servicio acá: es server-only y arrastraría node:fs al bundle del cliente;
 * el check es intencionalmente idéntico).
 */
function isShippingTitle(title: string): boolean {
  return title.trim().toLowerCase() === "shipping"
}

function MemberAvatar({ name, index, picture }: { name: string; index: number; picture?: string | null }) {
  const PALETTE = ["#6366f1", "#0ea5e9", "#14b8a6", "#22c55e", "#eab308", "#f97316", "#ec4899", "#8b5cf6", "#f43f5e", "#3b82f6"]
  return (
    <PersonAvatar
      name={name}
      picture={picture}
      displayColor={PALETTE[index % PALETTE.length]}
      className="size-9"
    />
  )
}

// -- Gap severity classification -------------------------------------------

type GapSeverity = "micro" | "descanso" | "descanso-largo"

const GAP_SEVERITY: Record<GapSeverity, { label: string; bg: string; text: string; barColor: string }> = {
  "micro": {
    label: "Micro",
    bg: "bg-muted/40",
    text: "text-muted-foreground",
    barColor: "bg-muted-foreground/40",
  },
  "descanso": {
    label: "Descanso",
    bg: "bg-amber-500/10",
    text: "text-amber-700 dark:text-amber-300",
    barColor: "bg-amber-500/70 dark:bg-amber-400/70",
  },
  "descanso-largo": {
    label: "Descanso largo",
    bg: "bg-red-500/10",
    text: "text-red-700 dark:text-red-300",
    barColor: "bg-red-500/70 dark:bg-red-400/70",
  },
}

function getGapSeverity(seconds: number): GapSeverity {
  if (seconds <= 300) return "micro"
  if (seconds <= 1800) return "descanso"
  return "descanso-largo"
}

/**
 * Pintado azul de bache justificado (mismos tokens que el modal
 * `BachePersonDialog`): barra sólida + superficies/bordes de la card.
 * Dark mode OK. Los totales/stats no cambian — es solo capa visual.
 */
const JUSTIFIED_BAR_COLOR = "bg-blue-500/70 dark:bg-blue-400/70"

/**
 * Pintado neutro de "cambio de iniciativa" (2026-09-16): el tramo está cubierto
 * por trabajo en otra tarea de planilla o en una iniciativa de plataforma, así
 * que no es tiempo muerto y no debe leerse como descanso (ámbar/rojo).
 */
const COVERED_BAR_COLOR = "bg-muted-foreground/40 dark:bg-muted-foreground/40"
const EMPTY_JUSTIFIED_MINUTES: ReadonlyMap<string, number> = new Map()

type IntensityLevel = "alto" | "medio" | "bajo"

const INTENSITY_META: Record<IntensityLevel, { label: string; bg: string; text: string; barColor: string }> = {
  alto: { label: "Alta", bg: "bg-green-500/10", text: "text-green-700 dark:text-green-300", barColor: "bg-green-500" },
  medio: { label: "Media", bg: "bg-amber-500/10", text: "text-amber-700 dark:text-amber-300", barColor: "bg-amber-500" },
  bajo: { label: "Baja", bg: "bg-red-500/10", text: "text-red-700 dark:text-red-300", barColor: "bg-red-500" },
}

function getIntensityLevel(pct: number): IntensityLevel {
  if (pct >= 80) return "alto"
  if (pct >= 50) return "medio"
  return "bajo"
}

// -- Timeline builder -------------------------------------------------------

type TimelineSegment = {
  type: "work" | "gap"
  /** Start offset percentage (0–100) */
  left: number
  /** Width percentage (0–100) */
  width: number
  /** Gap severity (only for gap segments) */
  severity?: GapSeverity
  /** Gap detail (only for gap segments) */
  gap?: TaskGapDetail
  /**
   * Cambio de iniciativa (2026-09-16): nombres de lo que cubre el tramo. El
   * segmento se pinta neutro (gris), nunca ámbar/rojo.
   */
  coveredBy?: string[]
  /** Work segment tooltip: "HH:MM — N tareas" (only for work segments) */
  tooltip?: string
}

/**
 * Rebuilds the full timeline for a single day: interleaves work windows
 * and gap details into a single ordered segments array.
 *
 * Modelo baches-overtime-in-tarea 2026-09-30: cada fila aporta `min(net, M)` de
 * trabajo y su remanente `net − M` se pinta como tramo no-trabajo (intra), así
 * `trabajo + intra = net` de la fila (sin minutos faltantes ni doble conteo) y
 * la barra cierra con el `% activo` de `calcIntensity`. Sin `M` (callers
 * legacy) se conserva el span crudo.
 */
function buildTimeline(
  windows: TaskWindow[],
  details: TaskGapDetail[],
  covStartSec: number,
  covEndSec: number,
  maxToleranceSeconds?: number | null,
): TimelineSegment[] {
  const span = covEndSec - covStartSec
  if (span <= 0) return []

  const tolerance =
    Number.isFinite(maxToleranceSeconds as number) && (maxToleranceSeconds as number) > 0
      ? (maxToleranceSeconds as number)
      : null

  const segments: TimelineSegment[] = []

  // Work blocks (con M: `min(net, M)`) + el intra de cada fila. Después se
  // mergean los bloques a < 2 min para que el tooltip diga "HH:MM · N tareas".
  const workBlocks: Array<{ startSec: number; endSec: number }> = []
  const intraGaps: TaskGapDetail[] = []
  for (const w of windows) {
    const startSec = secondsOfDay(w.start)
    const endSec = secondsOfDay(w.end)
    if (endSec <= startSec) continue
    if (tolerance === null) {
      workBlocks.push({ startSec, endSec })
      continue
    }
    const fromMs = parseSheetTimestampMs(w.start)
    const toMs = parseSheetTimestampMs(w.end)
    const net = fromMs !== null && toMs !== null ? netTaskSeconds(fromMs, toMs) : endSec - startSec
    const workSec = Math.min(net, tolerance)
    workBlocks.push({ startSec, endSec: startSec + workSec })
    const remainder = net - workSec
    if (remainder > 0) {
      const from = `${w.start.slice(0, 11)}${secondsToHM(startSec + workSec)}:00`
      intraGaps.push({ from, to: w.end, seconds: Math.round(remainder) })
    }
  }
  workBlocks.sort((a, b) => a.startSec - b.startSec)

  const merged: Array<{ startSec: number; endSec: number; count: number }> = []
  for (const block of workBlocks) {
    const last = merged[merged.length - 1]
    if (last && block.startSec - last.endSec < TIMELINE_MERGE_THRESHOLD_SEC) {
      last.endSec = Math.max(last.endSec, block.endSec)
      last.count += 1
    } else {
      merged.push({ startSec: block.startSec, endSec: block.endSec, count: 1 })
    }
  }

  for (const block of merged) {
    const left = Math.max(0, Math.min(100, ((block.startSec - covStartSec) / span) * 100))
    const width = Math.max(0, Math.min(100 - left, ((block.endSec - block.startSec) / span) * 100))
    if (width > 0.5) {
      segments.push({
        type: "work",
        left,
        width,
        tooltip: `${secondsToHM(block.startSec)} → ${secondsToHM(block.endSec)} · ${block.count} tarea${block.count === 1 ? "" : "s"}`,
      })
    }
  }

  // Add gap segments (for the colored gap overlay on the bar): los huecos
  // entre-tareas servidos + el intra de cada fila (misma unidad visual).
  for (const gap of [...details, ...intraGaps]) {
    const gapStart = secondsOfDay(gap.from)
    const gapEnd = secondsOfDay(gap.to)
    const left = Math.max(0, Math.min(100, ((gapStart - covStartSec) / span) * 100))
    const width = Math.max(0, Math.min(100 - left, ((gapEnd - gapStart) / span) * 100))
    if (width > 0.5) {
      segments.push({
        type: "gap",
        left,
        width,
        severity: getGapSeverity(gap.seconds),
        gap,
        ...(gap.coveredBy && gap.coveredBy.length > 0 ? { coveredBy: gap.coveredBy } : {}),
      })
    }
  }

  // Sort by position
  segments.sort((a, b) => a.left - b.left)

  return segments
}

export function TaskSheetDetail({ task, members, stats, elapsed, gaps, gapDetails, intensity, goalViews, archivedGoalViews = [], readOnly = false, defaultCelula = null, showCelulaFilter = false, fecha, desde, hasta, celula, hideOwnFilters = false, subtitle, viewerCelula = null, pauseTotals, justifiedExcessByMemberDate, intraBacheWindows }: TaskSheetDetailProps) {
  const liveLastSyncedAt = useLiveTaskSyncStatus(task.id, task.lastSyncedAt)
  const embedded = hideOwnFilters === true
  // Shipping: modo unificado — sin UI de célula ni secciones basadas en
  // resultados (tasas, desgloses, gráficos por resultado). Tiempos, baches y
  // timeline se mantienen (no dependen de resultados).
  const shipping = isShippingTitle(task.title)
  const [period, setPeriod] = useState<PeriodId>("daily")
  const [isSyncing, startSync] = useTransition()
  const [expandedMemberId, setExpandedMemberId] = useState<string | null>(null)
  const [showHistory, setShowHistory] = useState(false)
  // Tooltip de la timeline de pausas: texto + centro del segmento hovereado.
  const [timelineTip, setTimelineTip] = useState<{ text: string; leftPct: number } | null>(null)
  // Bache destacado (barra ↔ cards): key "from|to" del bache resaltado.
  const [highlightedGap, setHighlightedGap] = useState<string | null>(null)
  // Justificación de baches (spec V1): qué (miembro, día) abrió el modal de
  // justificar/anular — el diálogo resuelve estado y permisos en el server.
  const [justifyTarget, setJustifyTarget] = useState<{
    memberId: string
    memberName: string
    date: string
  } | null>(null)
  // Filtro por célula: 100% client-side sobre el array de members (los
  // stats quedan keyed por member_id, no se re-consultan). Default = la
  // célula del viewer (supervisor) o "all" (PM).
  const [celulaFilter, setCelulaFilter] = useState<string>(defaultCelula ?? "all")
  // Modo embebido: la célula la manda el padre (?celula=, pills
  // dependientes) — sin UI propia; null = todas ("all").
  const effectiveCelulaFilter = embedded ? (celula ?? "all") : celulaFilter

  // Rango personalizado: defaults = mes actual (1º día → hoy), inicializados una sola vez.
  const [customStart, setCustomStart] = useState(() => `${todayISO().slice(0, 8)}01`)
  const [customEnd, setCustomEnd] = useState(() => todayISO())

  const celulas = useMemo(() => {
    const set = new Set<string>()
    for (const member of members) set.add(member.celula ?? "—")
    return [...set].sort((a, b) => a.localeCompare(b, "es"))
  }, [members])

  const visibleMembers = useMemo(() => {
    if (effectiveCelulaFilter === "all") return members
    return members.filter((member) => (member.celula ?? "—") === effectiveCelulaFilter)
  }, [members, effectiveCelulaFilter])

  const visibleMemberIds = useMemo(() => new Set(visibleMembers.map((m) => m.memberId)), [visibleMembers])

  const standaloneRange = useMemo(() => {
    if (period !== "custom") return goalRangeForType(period, todayISO())
    // Validaciones: si falta una fecha, colapsa al día de la otra; si start > end, se invierten.
    const fallbackStart = `${todayISO().slice(0, 8)}01`
    const fallbackEnd = todayISO()
    const start = customStart || customEnd || fallbackStart
    const end = customEnd || customStart || fallbackEnd
    return start <= end
      ? goalRangeForType("custom", todayISO(), { start, end })
      : goalRangeForType("custom", todayISO(), { start: end, end: start })
  }, [period, customStart, customEnd])

  // Modo embebido (/seguimiento single-view): el rango lo manda el padre
  // (?desde=/¿hasta=) y es la ÚNICA fuente de verdad — sin controles propios.
  // El server ya acota stats al rango (getTaskSheetView scoped) o entrega el
  // histórico (unscoped) y acá solo se filtra en memoria. Scoped a esta task
  // vía props (el padre ya filtra por ?schema=).
  const parentStart = desde ?? fecha ?? todayISO()
  const parentEnd = hasta ?? fecha ?? todayISO()
  // Identidad estable: `range` alimenta memos/efectos abajo y un objeto
  // literal nuevo por render los haría correr en loop.
  const parentRange = useMemo(
    () => ({ startDate: parentStart, endDate: parentEnd }),
    [parentStart, parentEnd],
  )
  const range = embedded ? parentRange : standaloneRange

  function syncNow() {
    startSync(async () => {
      const result = await syncTaskSheetAction(task.id)
      if (!result.ok) {
        toast.error(result.error)
        return
      }
      const sync = result.data
      if (sync.warning) {
        toast.warning(sync.warning)
      } else {
        toast.success(`Sincronización completada: ${sync.countedRows} tareas done de ${sync.totalRows} filas.`)
      }
      const unmatched = Object.keys(sync.unmatchedUsers)
      if (unmatched.length > 0) {
        toast.warning(
          `${unmatched.length} usuario(s) sin mapear: ${unmatched.slice(0, 5).join(", ")}${unmatched.length > 5 ? "…" : ""}`,
        )
      }
    })
  }

  const rows = useMemo(() => {
    const result: Array<{ date: string; memberId: string; counts: Record<SheetResult, number> }> = []
    for (const [memberId, byDate] of stats) {
      if (!visibleMemberIds.has(memberId)) continue
      for (const [date, day] of byDate) {
        if (date >= range.startDate && date <= range.endDate) {
          result.push({ date, memberId, counts: { ...emptyCounts(), ...day } })
        }
      }
    }
    result.sort((a, b) => (a.date === b.date ? a.memberId.localeCompare(b.memberId) : b.date.localeCompare(a.date)))
    return result
  }, [stats, range, visibleMemberIds])

  const memberTotals = useMemo(() => {
    const totals = new Map<string, Record<SheetResult, number>>()
    for (const row of rows) {
      let memberTotal = totals.get(row.memberId)
      if (!memberTotal) {
        memberTotal = emptyCounts()
        totals.set(row.memberId, memberTotal)
      }
      for (const result of RESULT_ORDER) {
        memberTotal[result] += row.counts[result]
      }
    }
    return totals
  }, [rows])

  const periodTotal = useMemo(
    () => [...memberTotals.values()].reduce((sum, counts) => sum + counts.done, 0),
    [memberTotals],
  )

  // Shipping: los usuarios se listan de MAYOR a MENOR por cantidad de tareas
  // del período (empate → nombre). El resto de las planillas conserva el orden
  // de los vínculos — no se toca su UI.
  const orderedMembers = useMemo(() => {
    if (!shipping) return visibleMembers
    return [...visibleMembers].sort((a, b) => {
      const doneA = memberTotals.get(a.memberId)?.done ?? 0
      const doneB = memberTotals.get(b.memberId)?.done ?? 0
      if (doneA !== doneB) return doneB - doneA
      return a.memberName.localeCompare(b.memberName, "es")
    })
  }, [shipping, visibleMembers, memberTotals])

  const activePeriod = embedded ? (parentStart !== parentEnd ? "custom" : "daily") : period
  const formatRangeDate = (dateISO: string) => (activePeriod === "custom" ? formatShortDate(dateISO) : formatDate(dateISO))
  const periodLabel =
    range.startDate === range.endDate
      ? formatRangeDate(range.startDate)
      : `${formatRangeDate(range.startDate)} → ${formatRangeDate(range.endDate)}`

  // -- Tiempo (elapsed) summary -------------------------------------------------
  // -- Tiempo (elapsed) summary — solo días dentro del rango activo ------------
  const elapsedSummary = useMemo(() => {
    let totalAvg = 0
    let count = 0
    let fastest = Infinity
    let slowest = 0
    for (const [memberId, byDate] of elapsed) {
      if (!visibleMemberIds.has(memberId)) continue
      for (const [date, day] of byDate) {
        if (date < range.startDate || date > range.endDate) continue
        totalAvg += day.avgElapsedSeconds
        count += 1
        if (day.avgElapsedSeconds < fastest) fastest = day.avgElapsedSeconds
        if (day.avgElapsedSeconds > slowest) slowest = day.avgElapsedSeconds
      }
    }
    if (count === 0) return null
    return {
      avg: Math.round(totalAvg / count),
      fastest: fastest === Infinity ? 0 : fastest,
      slowest,
      totalDays: count,
    }
  }, [elapsed, range, visibleMemberIds])

  const hasElapsedInPeriod = useMemo(() => {
    for (const row of rows) {
      const dayElapsed = elapsed.get(row.memberId)?.get(row.date)
      if (dayElapsed && dayElapsed.rowsWithElapsed > 0) return true
    }
    return false
  }, [rows, elapsed])

  // -- Accordion: general stats per member for the current period ---------------
  // Days with data for each member within the period, newest first.
  const memberDays = useMemo(() => {
    const byMember = new Map<string, Array<{ date: string; counts: Record<SheetResult, number> }>>()
    for (const [memberId, byDate] of stats) {
      if (!visibleMemberIds.has(memberId)) continue
      const days: Array<{ date: string; counts: Record<SheetResult, number> }> = []
      for (const [date, day] of byDate) {
        if (date >= range.startDate && date <= range.endDate) {
          days.push({ date, counts: { ...emptyCounts(), ...day } })
        }
      }
      days.sort((a, b) => b.date.localeCompare(a.date))
      byMember.set(memberId, days)
    }
    return byMember
  }, [stats, range, visibleMemberIds])

  // -- Timeline bajo demanda ---------------------------------------------------
  // Las ventanas de trabajo ya no viajan en el payload (escalan con el
  // volumen de la hoja): al expandir un miembro se traen UNA vez por
  // (miembro, días con cobertura del rango) vía server action. La intensidad
  // viene precalculada del server — la UI nunca espera por ella.
  const [windowsByDay, setWindowsByDay] = useState<Map<string, TaskWindow[]>>(new Map())
  const [windowsLoading, setWindowsLoading] = useState(false)
  const windowsRequestedRef = useRef<Set<string>>(new Set())
  // Pintado azul barra↔cards por ratio (spec baches-partial-justify
  // 2026-09-21): minutos justificados por ventana (`fecha|desde|hasta`
  // HH:MM normalizadas → SUM). Mismo ciclo on-demand que `windowsByDay` —
  // UNA vez por (miembro, días) — y refresh liviano del día al cerrar el
  // modal (sin refetch de ventanas).
  const [justifiedMinutesByMember, setJustifiedMinutesByMember] = useState<Map<string, Map<string, number>>>(new Map())
  const justifiedRequestedRef = useRef<Set<string>>(new Set())
  // Neto on-demand SOLO como retry fail-open (sin `pauseTotals` porque el bulk
  // de rango de la page falló): contados + exceso justificado por día del
  // miembro expandido, UNA llamada acotada a sus días con cobertura (nunca N
  // por gap/día). Con `pauseTotals` (scoped + unscoped `/tasks/[id]` vía bulk)
  // no se usa — el server ya mandó lo contado y el exceso viaja por prop
  // (`justifiedExcessByMemberDate`, UNA lectura de rango en la page).
  const [onDemandNetByMember, setOnDemandNetByMember] = useState<
    Map<
      string,
      {
        totals: Map<string, SheetPauseTotals>
        excess: Map<string, number>
        /** Ventanas intra de bache del (miembro, día) para el descuento. */
        intra: Map<string, readonly TaskGapDetail[]>
      }
    >
  >(new Map())
  const onDemandNetRequestedRef = useRef<Set<string>>(new Set())
  // Exceso refrescado al cerrar el diálogo (crear/anular): pisa la prop de la
  // page (estática) y el on-demand inicial para ese (miembro, día).
  const [excessOverrideByMember, setExcessOverrideByMember] = useState<Map<string, Map<string, number>>>(new Map())

  // Días con cobertura del miembro expandido en el rango activo (memberDays
  // ya está scoped al rango) — es el set de fechas que pide el fetch.
  const expandedGapDays = useMemo(() => {
    if (!expandedMemberId) return []
    return (memberDays.get(expandedMemberId) ?? [])
      .filter((day) => {
        const stat = gaps.get(expandedMemberId)?.get(day.date)
        return !!stat && !!stat.coverageStart && !!stat.coverageEnd
      })
      .map((day) => day.date)
  }, [expandedMemberId, memberDays, gaps])
  const expandedWindowsKey = expandedMemberId && expandedGapDays.length > 0 ? `${expandedMemberId}|${expandedGapDays.join(",")}` : null

  useEffect(() => {
    if (!expandedMemberId || !expandedWindowsKey) return
    if (windowsRequestedRef.current.has(expandedWindowsKey)) return
    windowsRequestedRef.current.add(expandedWindowsKey)
    setWindowsLoading(true)
    let cancelled = false
    getTaskWindowsAction(task.id, expandedMemberId, expandedGapDays).then((result) => {
      if (cancelled) return
      if (result.ok) {
        setWindowsByDay((prev) => {
          const byDay = new Map(prev)
          for (const entry of result.data) byDay.set(`${expandedMemberId}|${entry.date}`, entry.windows)
          return byDay
        })
      } else {
        toast.error(result.error)
        // Permite reintentar si el usuario colapsa y vuelve a expandir.
        windowsRequestedRef.current.delete(expandedWindowsKey)
      }
      setWindowsLoading(false)
    })
    // Justificaciones activas (pintado azul): mismo ciclo on-demand que las
    // ventanas — UNA vez por (miembro, días). Display-only: si falla, la
    // timeline sigue con severidad y se reintenta al re-expandir.
    if (!justifiedRequestedRef.current.has(expandedWindowsKey)) {
      justifiedRequestedRef.current.add(expandedWindowsKey)
      const justifiedMemberId = expandedMemberId
      const sortedDays = [...expandedGapDays].sort()
      const desde = sortedDays[0]
      const hasta = sortedDays[sortedDays.length - 1]
      listActiveGapJustificationsAction(task.id, justifiedMemberId, desde, hasta).then((result) => {
        if (cancelled) return
        if (result.ok) {
          const minutes = buildJustifiedMinutesMap(result.data)
          setJustifiedMinutesByMember((prev) => new Map(prev).set(justifiedMemberId, minutes))
        } else {
          justifiedRequestedRef.current.delete(expandedWindowsKey)
        }
      })
    }
    // Neto on-demand SOLO fail-open (sin `pauseTotals` porque el bulk falló):
    // contados + exceso justificado del miembro expandido en SUS días — UNA
    // llamada acotada, mismo ciclo que ventanas/justificadas. Display-only: si
    // falla, el header queda en legacy y se reintenta al re-expandir.
    if (!pauseTotals && !onDemandNetRequestedRef.current.has(expandedWindowsKey)) {
      onDemandNetRequestedRef.current.add(expandedWindowsKey)
      const netMemberId = expandedMemberId
      const netDays = [...expandedGapDays]
      getTaskMemberPauseNetAction(task.id, netMemberId, netDays).then((result) => {
        if (cancelled) return
        if (result.ok) {
          setOnDemandNetByMember((prev) => {
            const next = new Map(prev)
            next.set(netMemberId, {
              totals: new Map(result.data.pauseTotals.map((entry) => [entry.date, entry.totals])),
              excess: new Map(result.data.justifiedExcess.map((entry) => [entry.date, entry.seconds])),
              intra: new Map(result.data.intraBacheWindows.map((entry) => [entry.date, entry.windows])),
            })
            return next
          })
        } else {
          onDemandNetRequestedRef.current.delete(expandedWindowsKey)
        }
      })
    }
    return () => {
      cancelled = true
    }
  }, [expandedMemberId, expandedWindowsKey, expandedGapDays, task.id, pauseTotals])

  // Minutos justificados del miembro expandido (memoizado) + refresh
  // liviano de UN día al cerrar el modal (crear/anular), sin refetch de
  // ventanas.
  const justifiedMinutes = useMemo(
    () =>
      expandedMemberId
        ? (justifiedMinutesByMember.get(expandedMemberId) ?? EMPTY_JUSTIFIED_MINUTES)
        : EMPTY_JUSTIFIED_MINUTES,
    [justifiedMinutesByMember, expandedMemberId],
  )

  async function refreshJustifiedDay(memberId: string, date: string) {
    const result = await listActiveGapJustificationsAction(task.id, memberId, date, date)
    if (!result.ok) return
    const fresh = buildJustifiedMinutesMap(result.data)
    setJustifiedMinutesByMember((prev) => {
      const next = new Map(prev)
      const perMember = new Map(next.get(memberId) ?? [])
      for (const key of perMember.keys()) {
        if (key.startsWith(`${date}|`)) perMember.delete(key)
      }
      for (const [key, value] of fresh) perMember.set(key, (perMember.get(key) ?? 0) + value)
      next.set(memberId, perMember)
      return next
    })
    // Exceso del día (crear/anular desde el diálogo): UNA lectura acotada al
    // día que pisa la prop/on-demand para ese (miembro, día) — el header queda
    // neto sin recargar la page ni refetchear ventanas.
    const net = await getTaskMemberPauseNetAction(task.id, memberId, [date])
    if (!net.ok) return
    const freshExcess = net.data.justifiedExcess.find((entry) => entry.date === date)?.seconds ?? 0
    setExcessOverrideByMember((prev) => {
      const next = new Map(prev)
      const perMember = new Map(next.get(memberId) ?? [])
      perMember.set(date, Math.max(0, freshExcess))
      next.set(memberId, perMember)
      return next
    })
    if (!pauseTotals) {
      const freshTotals = net.data.pauseTotals.find((entry) => entry.date === date)?.totals
      const freshIntra = net.data.intraBacheWindows.find((entry) => entry.date === date)?.windows
      setOnDemandNetByMember((prev) => {
        const next = new Map(prev)
        const current = next.get(memberId) ?? { totals: new Map(), excess: new Map(), intra: new Map() }
        const totals = new Map(current.totals)
        const excess = new Map(current.excess)
        const intra = new Map(current.intra)
        if (freshTotals && freshTotals.count > 0) totals.set(date, freshTotals)
        else totals.delete(date)
        excess.set(date, Math.max(0, freshExcess))
        if (freshIntra && freshIntra.length > 0) intra.set(date, freshIntra)
        else intra.delete(date)
        next.set(memberId, { totals, excess, intra })
        return next
      })
    }
  }

  /**
   * Contados del (miembro, día) para el header neto: prop `pauseTotals` (scoped
   * + unscoped `/tasks/[id]` vía bulk) u on-demand SOLO fail-open (bulk falló).
   * Ausente = legacy (solo ante fallo).
   */
  function countedFor(memberId: string, date: string): SheetPauseTotals | undefined {
    return pauseTotals?.get(memberId)?.get(date) ?? onDemandNetByMember.get(memberId)?.totals.get(date)
  }

  /**
   * Exceso justificado del (miembro, día) en segundos: override refrescado al
   * cerrar el diálogo > on-demand (unscoped) > prop de la page (UNA lectura de
   * rango). El header lo capea al exceso neto (ver `pendingTaskDayLibres`).
   */
  function justifiedExcessFor(memberId: string, date: string): number {
    const override = excessOverrideByMember.get(memberId)?.get(date)
    if (override !== undefined) return Math.max(0, override)
    const onDemand = onDemandNetByMember.get(memberId)?.excess.get(date)
    if (onDemand !== undefined) return Math.max(0, onDemand)
    return Math.max(0, justifiedExcessByMemberDate?.get(memberId)?.get(date) ?? 0)
  }

  /**
   * Ventanas INTRA de bache del (miembro, día): prop de la vista (rama scoped)
   * > on-demand (fail-open del bulk). Ver `intraBacheWindows` en las props:
   * existen para que el descuento del header recorra también los intra, cuyos
   * `seconds` son el remanente `net − M` y NO el span de la fila.
   */
  function intraBacheWindowsForDay(memberId: string, date: string): readonly TaskGapDetail[] | undefined {
    const onDemand = onDemandNetByMember.get(memberId)?.intra.get(date)
    if (onDemand) return onDemand
    return intraBacheWindows?.get(memberId)?.get(date)
  }

  type MemberStatSummary = {
    counts: Record<SheetResult, number>
    avgElapsed: number
    fastest: number
    slowest: number
    timeCount: number
    totalGap: number
    maxGap: number
    avgGap: number
    gapCount: number
    coverageStart: string | null
    coverageEnd: string | null
  }

  // Aggregated stats for the expanded member across the whole period.
  // Gap count/seconds follow the NEW pause model when the server sent
  // `pauseTotals` (scoped + unscoped `/tasks/[id]` vía bulk) or the on-demand
  // net arrived (SOLO fail-open cuando el bulk falló, al expandir): excess +
  // bache, micros below tolerance excluded. Without either (bulk falló y aún
  // sin on-demand), the legacy bache-only stat/detail fallback applies.
  const expandedMemberStats = useMemo<MemberStatSummary | null>(() => {
    if (!expandedMemberId) return null
    const days = memberDays.get(expandedMemberId) ?? []
    const propByDate = pauseTotals?.get(expandedMemberId)
    const onDemandByDate = onDemandNetByMember.get(expandedMemberId)?.totals
    const useCounted = propByDate !== undefined || onDemandByDate !== undefined
    const counts = emptyCounts()
    let avgSum = 0
    let timeCount = 0
    let fastest = Infinity
    let slowest = 0
    let totalGap = 0
    let maxGap = 0
    let gapCount = 0
    let covStart: string | null = null
    let covEnd: string | null = null
    for (const day of days) {
      for (const result of RESULT_ORDER) counts[result] += day.counts[result]
      const dayElapsed = elapsed.get(expandedMemberId)?.get(day.date)
      if (dayElapsed && dayElapsed.rowsWithElapsed > 0) {
        avgSum += dayElapsed.avgElapsedSeconds
        timeCount += 1
        if (dayElapsed.minElapsedSeconds < fastest) fastest = dayElapsed.minElapsedSeconds
        if (dayElapsed.maxElapsedSeconds > slowest) slowest = dayElapsed.maxElapsedSeconds
      }
      const dayGap = gaps.get(expandedMemberId)?.get(day.date)
      if (useCounted) {
        const counted = propByDate?.get(day.date) ?? onDemandByDate?.get(day.date)
        if (counted) {
          totalGap += counted.seconds
          gapCount += counted.count
        }
      } else {
        // Conteo neto como el overview (cubiertos y 100 %-flex afuera): cuando
        // hay detalle servido manda el detalle (con marcas); sin detalle, el
        // stat. El total en segundos sigue siendo el del stat (neto de flex).
        const dayDetails = gapDetails.get(expandedMemberId)?.get(day.date) ?? []
        if (dayGap && dayGap.gapCount && dayGap.gapCount > 0) {
          totalGap += dayGap.totalGapSeconds ?? 0
          gapCount += dayDetails.length > 0 ? countPendingGapDetails(dayDetails) : dayGap.gapCount
        }
      }
      if (dayGap) {
        if ((dayGap.maxGapSeconds ?? 0) > maxGap) maxGap = dayGap.maxGapSeconds ?? 0
        if (dayGap.coverageStart && (!covStart || dayGap.coverageStart < covStart)) covStart = dayGap.coverageStart
        if (dayGap.coverageEnd && (!covEnd || dayGap.coverageEnd > covEnd)) covEnd = dayGap.coverageEnd
      }
    }
    return {
      counts,
      avgElapsed: timeCount > 0 ? Math.round(avgSum / timeCount) : 0,
      fastest: fastest === Infinity ? 0 : fastest,
      slowest,
      timeCount,
      totalGap,
      maxGap,
      avgGap: gapCount > 0 ? Math.round(totalGap / gapCount) : 0,
      gapCount,
      coverageStart: covStart,
      coverageEnd: covEnd,
    }
  }, [expandedMemberId, memberDays, elapsed, gaps, gapDetails, pauseTotals, onDemandNetByMember])

  // -- Cierre del diálogo de planilla (fix R5) --------------------------------
  // El modal de justificación de planilla recibía SOLO los buckets del server:
  // el término "fuera de período" que el header cuenta (y sus cortitos) no
  // llegaba a ningún lado. Con los gaps YA cargados del miembro/día
  // (`gapDetails`, 0 queries) se arma el mismo audit que el diálogo de miembro
  // y se calcula el cierre con la MISMA fórmula del header
  // (`pendingTaskDayLibres`), así el total del modal == header por construcción.
  const sheetDialog = (() => {
    if (!justifyTarget) return null
    const { memberId, date } = justifyTarget
    const dayGaps = gapDetails.get(memberId)?.get(date) ?? []
    const audit = groupSheetGapsByExcessBucket(dayGaps, date, task.maxGapToleranceSeconds)
    const outside = collectOutsidePeriodGaps(audit)
    const counted = countedFor(memberId, date)
    const memberJustified = memberId === expandedMemberId ? justifiedMinutes : EMPTY_JUSTIFIED_MINUTES
    const justifiedBacheSeconds = counted
      ? justifiedBacheSecondsOf(
          // INTER + INTRA: `counted.bacheSeconds` cuenta las dos, así que el
          // descuento tiene que recorrer las dos o el cierre del diálogo no
          // cuadra con el chip (auditoría 2026-09-30).
          [
            ...dayGaps.map((gap) => ({
              seconds: gap.seconds,
              covered: (gap.coveredBy?.length ?? 0) > 0,
              justifiedMinutes: memberJustified.get(justifiedGapViewKey(date, gap.from, gap.to)) ?? 0,
            })),
            ...(intraBacheWindowsForDay(memberId, date) ?? []).map((gap) => ({
              seconds: gap.seconds,
              covered: (gap.coveredBy?.length ?? 0) > 0,
              justifiedMinutes: memberJustified.get(justifiedGapViewKey(date, gap.from, gap.to)) ?? 0,
              alreadyNetted: true,
            })),
          ],
          task.maxGapToleranceSeconds,
        )
      : 0
    const pending = counted
      ? pendingTaskDayLibres(counted, justifiedBacheSeconds, justifiedExcessFor(memberId, date))
      : null
    return {
      audit,
      outside,
      reconcile: pending
        ? {
            pendingBacheSeconds: pending.pendingBacheSeconds,
            pendingExcessSeconds: pending.pendingExcessSeconds,
            justifiedBacheSeconds: pending.justifiedBacheSeconds,
            justifiedExcessSeconds: pending.justifiedExcessSeconds,
            offPeriodSeconds: Math.max(0, counted?.offPeriodSeconds ?? 0),
          }
        : undefined,
    }
  })()

  // -- Goal form (shared component; task is fixed to this task) ---------------
  return (
    <>
    <div className="space-y-6">
      {/* ===== Filtro por célula (client-side, instantáneo) — oculto en Shipping (vista unificada) ===== */}
      {!shipping && !embedded && showCelulaFilter && celulas.length > 1 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-sm font-medium text-muted-foreground">Célula:</span>
          {readOnly ? (
            <button
              type="button"
              onClick={() => setCelulaFilter("all")}
              className={cn(
                "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
                celulaFilter === "all"
                  ? "bg-foreground text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
              )}
            >
              Todas
            </button>
          ) : null}
          {celulas.map((c) => (
            <button
              key={c}
              type="button"
              onClick={() => setCelulaFilter(c === "—" ? "all" : c)}
              className={cn(
                "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
                celulaFilter === c
                  ? "bg-foreground text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
              )}
            >
              {c === "—" ? "Sin célula" : c}
            </button>
          ))}
        </div>
      ) : null}

      {/* ===== Header ===== */}
      <AppleCard>
        {embedded ? (
          <AppleCardHeader>
            <div className="min-w-0">
              <AppleCardTitle>{task.title}</AppleCardTitle>
              {subtitle ? <AppleCardDescription>{subtitle}</AppleCardDescription> : null}
            </div>
            <a
              href={task.sheetUrl ?? "#"}
              target="_blank"
              rel="noreferrer"
              className="inline-flex shrink-0 items-center gap-1 text-sm font-medium text-primary underline underline-offset-4"
            >
              Ver planilla <ExternalLinkIcon className="size-3" aria-hidden />
            </a>
          </AppleCardHeader>
        ) : (
          <AppleCardHeader>
            <div className="min-w-0">
              <AppleCardTitle>{task.title}</AppleCardTitle>
              <AppleCardDescription>
                {subtitle ? <span className="block">{subtitle}</span> : null}
                {task.description ? <span className="block">{task.description}</span> : null}
                <span className="mt-1 inline-flex items-center gap-1.5">
                  <RefreshCwIcon className="size-3.5" aria-hidden />
                  {liveLastSyncedAt
                    ? `Última sincronización ${new Date(liveLastSyncedAt).toLocaleString("es-AR", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" })}`
                    : "Sin sincronizar"}
                  {" · "}
                  <a
                    href={task.sheetUrl ?? "#"}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4"
                  >
                    Ver planilla <ExternalLinkIcon className="size-3" aria-hidden />
                  </a>
                </span>
              </AppleCardDescription>
            </div>
            {!readOnly && !task.archivedAt ? (
              <Button type="button" variant="outline" onClick={syncNow} disabled={isSyncing}>
                {isSyncing ? (
                  <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                ) : (
                  <RefreshCwIcon className="size-4" aria-hidden />
                )}
                Sincronizar ahora
              </Button>
            ) : null}
          </AppleCardHeader>
        )}

        {!embedded && task.lastSyncError ? (
          <Alert variant="destructive">
            <TriangleAlertIcon className="size-4" aria-hidden />
            <AlertTitle>Error de sincronización</AlertTitle>
            <AlertDescription>{task.lastSyncError}</AlertDescription>
          </Alert>
        ) : null}

        {embedded ? (
          <div className="space-y-2">
            <p className="text-sm text-muted-foreground">
              <span className="text-xl font-semibold tabular-nums text-foreground">{periodTotal}</span>{" "}
              tareas done · {periodLabel}
            </p>
          </div>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div role="tablist" aria-label="Período" className="flex w-fit gap-1 rounded-full bg-muted/40 p-1">
              {PERIOD_TABS.map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={period === tab.id}
                  onClick={() => setPeriod(tab.id)}
                  className={cn(
                    "rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                    period === tab.id && "bg-background text-foreground shadow-sm",
                  )}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            <p className="text-sm text-muted-foreground">
              <span className="text-xl font-semibold tabular-nums text-foreground">{periodTotal}</span>{" "}
              tareas done · {periodLabel}
            </p>
          </div>
        )}

        {!embedded && period === "custom" ? (
          <div className="flex flex-wrap items-end gap-3 border-t border-foreground/5 pt-3">
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="custom-range-start">Desde</Label>
              <Input
                id="custom-range-start"
                type="date"
                value={customStart}
                onChange={(event) => setCustomStart(event.target.value)}
                className="w-40"
              />
            </div>
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="custom-range-end">Hasta</Label>
              <Input
                id="custom-range-end"
                type="date"
                value={customEnd}
                onChange={(event) => setCustomEnd(event.target.value)}
                className="w-40"
              />
            </div>
          </div>
        ) : null}
      </AppleCard>

      {/* ===== Time summary ===== */}
      {elapsedSummary ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle className="flex items-center gap-2">
                <TimerIcon className="size-4" aria-hidden />
                Resumen de tiempo
              </AppleCardTitle>
              <AppleCardDescription>
                Basado en {elapsedSummary.totalDays} día(s) con datos de tiempo.
              </AppleCardDescription>
            </div>
          </AppleCardHeader>
          <div className="grid grid-cols-1 gap-4 text-center sm:grid-cols-3">
            <div className="rounded-xl bg-muted/40 p-3">
              <GaugeIcon className="mx-auto size-4 text-muted-foreground" aria-hidden />
              <p className="mt-1 text-xs text-muted-foreground">Promedio</p>
              <p className="text-lg font-semibold tabular-nums text-foreground">{formatElapsed(elapsedSummary.avg)}</p>
            </div>
            <div className="rounded-xl bg-green-500/10 p-3">
              <ClockIcon className="mx-auto size-4 text-green-600 dark:text-green-400" aria-hidden />
              <p className="mt-1 text-xs text-muted-foreground">Más rápido</p>
              <p className="text-lg font-semibold tabular-nums text-foreground">{formatElapsed(elapsedSummary.fastest)}</p>
            </div>
            <div className="rounded-xl bg-red-500/10 p-3">
              <ClockIcon className="mx-auto size-4 text-red-600 dark:text-red-400" aria-hidden />
              <p className="mt-1 text-xs text-muted-foreground">Más lento</p>
              <p className="text-lg font-semibold tabular-nums text-foreground">{formatElapsed(elapsedSummary.slowest)}</p>
            </div>
          </div>
        </AppleCard>
      ) : null}

      {/* ===== Per-member (with accordion) ===== */}
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Por miembro</AppleCardTitle>
            <AppleCardDescription>
              {shipping
                ? `Tareas done en ${periodLabel.toLowerCase()}.`
                : `Tareas done y desglose por resultado en ${periodLabel.toLowerCase()}.`}
            </AppleCardDescription>
          </div>
          {!shipping && !embedded && celulas.length > 1 ? (
            <Select value={celulaFilter} onValueChange={(value) => setCelulaFilter(value ?? "all")}>
              <SelectTrigger className="w-44" aria-label="Filtrar por célula">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Todas las células</SelectItem>
                {celulas.map((celula) => (
                  <SelectItem key={celula} value={celula}>
                    {celula === "—" ? "Sin célula" : celula}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}
        </AppleCardHeader>

        {visibleMembers.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            {effectiveCelulaFilter === "all"
              ? "Esta tarea no tiene miembros vinculados a la planilla."
              : "Ningún miembro de esta célula está vinculado a la planilla."}
          </p>
        ) : (
          <ul className="divide-y divide-foreground/5">
            {orderedMembers.map((member, index) => {
              const totals = memberTotals.get(member.memberId) ?? emptyCounts()
              const isExpanded = expandedMemberId === member.memberId
              const days = isExpanded ? (memberDays.get(member.memberId) ?? []) : []
              const memberStats = isExpanded ? expandedMemberStats : null
              // Días del período con datos de tiempo (cobertura): la línea de
              // tiempo se muestra siempre que haya timestamps — con baches
              // (details) o sin ellos (trabajo continuo). gapDetails puede
              // estar vacío si todos los gaps son < 2 min.
              const gapDays = isExpanded
                ? days.filter((day) => {
                    const stat = gaps.get(member.memberId)?.get(day.date)
                    return !!stat && !!stat.coverageStart && !!stat.coverageEnd
                  })
                : []

              // Member total gap for the header indicator: NETO de entrada desde
              // la carga (`pendingTaskDayLibres` por día: baches pendientes +
              // exceso pendiente + fuera de período). Con `pauseTotals` (scoped
              // + unscoped `/tasks/[id]` vía bulk de rango en la page) el número
              // es neto; sin `pauseTotals` (SOLO si la lectura falló, fail-open)
              // el stat bache-only legacy.
              const memberCounted = pauseTotals?.get(member.memberId)
              let memberTotalGap = 0
              let memberCovSpan = 0
              let memberPendingGap = 0
              // Exceso justificado del miembro en el rango (misma fórmula que el
              // header del día): suma apilada por día capeada al exceso neto de
              // ese día vía `pendingTaskDayLibres` (nunca resta de más; sin
              // `pauseTotals` no hay término exceso y no resta nada).
              let memberJustifiedExcess = 0
              if (memberCounted) {
                const justifiedByDate = justifiedExcessByMemberDate?.get(member.memberId)
                for (const [date, counted] of memberCounted) {
                  if (date < range.startDate || date > range.endDate) continue
                  const stacked = justifiedByDate?.get(date) ?? 0
                  const pending = pendingTaskDayLibres(counted, 0, stacked)
                  memberTotalGap += counted.seconds
                  memberPendingGap += pending.pendingLibresSeconds
                  memberJustifiedExcess += pending.justifiedTotalSeconds
                }
              }
              const memberGapByDate = gaps.get(member.memberId)
              if (memberGapByDate) {
                for (const [date, stat] of memberGapByDate) {
                  if (date < range.startDate || date > range.endDate) continue
                  if (!memberCounted && stat.gapCount && stat.gapCount > 0) {
                    memberTotalGap += stat.totalGapSeconds ?? 0
                  }
                  if (stat.coverageStart && stat.coverageEnd) {
                    const cs = secondsOfDay(stat.coverageStart)
                    const ce = secondsOfDay(stat.coverageEnd)
                    memberCovSpan += Math.max(0, ce - cs)
                  }
                }
              }
              // Fail-open legacy: sin contados (SOLO si la lectura falló) el
              // pendiente es el bruto bache-only — nunca como estado normal.
              if (!memberCounted) memberPendingGap = memberTotalGap
              const memberGapPct = memberCovSpan > 0 ? (memberPendingGap / memberCovSpan) * 100 : 0
              const memberGapSeverity = memberGapPct > 25 ? "descanso-largo" : memberGapPct > 10 ? "descanso" : null

              return (
                <li key={member.memberId}>
                  {/* Member summary row — clickable */}
                  <button
                    type="button"
                    onClick={() => setExpandedMemberId(isExpanded ? null : member.memberId)}
                    aria-expanded={isExpanded}
                    className="flex w-full flex-wrap items-center gap-x-4 gap-y-2 px-2 py-3 text-left transition-colors hover:bg-muted/30 sm:px-3"
                  >
                    <MemberAvatar name={member.memberName} index={index} picture={member.picture} />
                    <div className="min-w-0 flex-1 basis-40">
                      <p className="truncate text-sm font-semibold text-foreground">{member.memberName}</p>
                      <p className="truncate text-xs text-muted-foreground">{member.sheetUser}</p>
                    </div>
                    <p className="text-2xl font-semibold tabular-nums text-foreground" aria-label={`${totals.done} tareas done`}>
                      {totals.done}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {/* Shipping: sin badges por resultado (no hay resultados) */}
                      {!shipping
                        ? RESULT_ORDER.slice(1).map((result) => (
                            <span key={result} className={cn("rounded-full px-2 py-0.5 text-xs font-medium tabular-nums", RESULT_META[result].className)}>
                              {RESULT_META[result].label} {totals[result]}
                            </span>
                          ))
                        : null}
                    </div>
                    {memberPendingGap > 0 ? (
                      <span
                        title={
                          memberJustifiedExcess > 0
                            ? `Pendiente neto de exceso justificado (${formatBacheMinutes(memberJustifiedExcess)} justificados)`
                            : undefined
                        }
                        className={cn(
                          "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium tabular-nums",
                          memberGapSeverity === "descanso-largo"
                            ? "bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-300"
                            : memberGapSeverity === "descanso"
                              ? "bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                              : "bg-muted/40 text-muted-foreground",
                        )}
                      >
                        <PauseIcon className="size-3" aria-hidden />
                        {formatHours(memberPendingGap)}
                      </span>
                    ) : null}
                    <ChevronDownIcon
                      className={cn("size-4 shrink-0 text-muted-foreground transition-transform", isExpanded && "rotate-180")}
                      aria-hidden
                    />
                  </button>

                  {/* Expanded detail — general stats for the member in this period */}
                  {isExpanded && memberStats ? (
                    <div className="overflow-hidden px-2 pb-4 sm:px-3">
                      {/* Compact summary chips */}
                      <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-4">
                        <div className="rounded-xl bg-muted/40 p-3">
                          <p className="text-xs text-muted-foreground">Tareas done</p>
                          <p className="text-lg font-semibold tabular-nums text-foreground">{memberStats.counts.done}</p>
                        </div>
                        {/* Shipping: sin desglose por resultado */}
                        {!shipping ? (
                        <div className="rounded-xl bg-muted/40 p-3">
                          <p className="text-xs text-muted-foreground">Desglose</p>
                          <div className="mt-1 flex flex-wrap gap-1">
                            {RESULT_ORDER.slice(1)
                              .filter((result) => (memberStats.counts[result] ?? 0) > 0)
                              .map((result) => (
                                <span
                                  key={result}
                                  className={cn("rounded-full px-1.5 py-0.5 text-[10px] font-medium tabular-nums", RESULT_META[result].className)}
                                >
                                  {RESULT_META[result].label} {memberStats.counts[result]}
                                </span>
                              ))}
                          </div>
                        </div>
                        ) : null}
                        {memberStats.timeCount > 0 ? (
                          <>
                            <div className="rounded-xl bg-muted/40 p-3">
                              <p className="text-xs text-muted-foreground">Tiempo promedio</p>
                              <p className="text-lg font-semibold tabular-nums text-foreground">{formatElapsed(memberStats.avgElapsed)}</p>
                            </div>
                            <div className="rounded-xl bg-muted/40 p-3">
                              <p className="text-xs text-muted-foreground">Más rápido / más lento</p>
                              <p className="text-sm font-semibold tabular-nums text-foreground">
                                {formatElapsed(memberStats.fastest)} / {formatElapsed(memberStats.slowest)}
                              </p>
                            </div>
                          </>
                        ) : null}
                        {memberStats.gapCount > 0 ? (
                          <>
                            <div className="rounded-xl bg-muted/40 p-3">
                              <p className="text-xs text-muted-foreground">Tiempo libre total</p>
                              <p className="text-lg font-semibold tabular-nums text-foreground">{formatHours(memberStats.totalGap)}</p>
                            </div>
                            <div className="rounded-xl bg-muted/40 p-3">
                              <p className="text-xs text-muted-foreground">Gap promedio / más largo</p>
                              <p className="text-sm font-semibold tabular-nums text-foreground">
                                {formatElapsed(memberStats.avgGap)} / {formatElapsed(memberStats.maxGap)}
                              </p>
                            </div>
                            <div className="rounded-xl bg-muted/40 p-3">
                              <p className="text-xs text-muted-foreground">Cobertura</p>
                              <p className="text-sm font-semibold tabular-nums text-foreground">
                                {memberStats.coverageStart && memberStats.coverageEnd
                                  ? `${formatTimeOnly(memberStats.coverageStart)} → ${formatTimeOnly(memberStats.coverageEnd)}`
                                  : "—"}
                              </p>
                            </div>
                          </>
                        ) : null}
                      </div>

                      {/* Pausas del día — timeline completa + intensidad + cards detalle */}
                      {gapDays.length > 0 ? (
                        <div className="mt-4 space-y-4">
                          <div className="flex items-center gap-2 text-[10px] text-muted-foreground">
                            <span className="inline-flex items-center gap-1">
                              <span className="size-2 rounded-full bg-green-500/70" /> Trabajo
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="size-2 rounded-full bg-amber-500/70" /> Descanso
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="size-2 rounded-full bg-red-500/70" /> Descanso largo
                            </span>
                            <span className="inline-flex items-center gap-1">
                              <span className="size-2 rounded-full bg-blue-500/70" /> Justificado
                            </span>
                          </div>
                          {gapDays.map((day) => {
                            const stat = gaps.get(member.memberId)?.get(day.date)
                            const details = gapDetails.get(member.memberId)?.get(day.date) ?? []
                            const windows = windowsByDay.get(`${member.memberId}|${day.date}`) ?? []
                            const windowsLoaded = windowsByDay.has(`${member.memberId}|${day.date}`)
                            const covStart = secondsOfDay(stat?.coverageStart ?? "")
                            const covEnd = secondsOfDay(stat?.coverageEnd ?? "")
                            const span = covEnd - covStart
                            // Conteo con el modelo NUEVO de pausas: prop `pauseTotals`
                            // (scoped + unscoped `/tasks/[id]` vía bulk) u
                            // on-demand SOLO fail-open (bulk falló, fetch chico
                            // al expandir); micros bajo tolerancia y cubiertos
                            // afuera. Sin ambos (bulk falló y aún sin on-demand),
                            // el fallback legacy bache-only (detalle o stat).
                            const counted = countedFor(member.memberId, day.date)
                            const pauseCount = counted
                              ? counted.count
                              : details.length > 0
                                ? countPendingGapDetails(details)
                                : (stat?.gapCount ?? 0)
                            const libresSeconds = counted ? counted.seconds : (stat?.totalGapSeconds ?? 0)
                            const excessCount = counted?.excessCount ?? 0
                            const bacheCount = counted?.bacheCount ?? pauseCount
                            // "Libres" NETO de justificados (regla exacta
                            // 2026-09-24, punto 5 + cierre del residual de
                            // `/tasks/[id]` 2026-09-25): el pintado azul ya carga
                            // los minutos justificados por ventana del miembro
                            // expandido (`justifiedMinutes`, 0 queries nuevas)
                            // y el header resta esos segundos del término
                            // baches; el exceso justificado por período llega
                            // por prop (`justifiedExcessByMemberDate`, UNA
                            // lectura acotada al rango en el server, anclaje
                            // propio 083) y resta del término exceso neto —
                            // igual que el neto canónico del reporte agregado
                            // (`summarizeBacheTotals`) y que `MemberTimeline`
                            // (vía `stats.justifiedExcessSeconds`). Fuera de
                            // período: no justificable, queda íntegro.
                            const justifiedBacheSeconds = counted
                              ? justifiedBacheSecondsOf(
                                  // INTER + INTRA (auditoría 2026-09-30): el
                                  // término `counted.bacheSeconds` cuenta las
                                  // dos, así que el descuento recorre las dos.
                                  // `details` es solo la extracción inter.
                                  [
                                    ...details.map((gap) => ({
                                      seconds: gap.seconds,
                                      covered: (gap.coveredBy?.length ?? 0) > 0,
                                      justifiedMinutes:
                                        justifiedMinutes.get(justifiedGapViewKey(day.date, gap.from, gap.to)) ?? 0,
                                    })),
                                    ...(intraBacheWindowsForDay(member.memberId, day.date) ?? []).map((gap) => ({
                                      seconds: gap.seconds,
                                      covered: (gap.coveredBy?.length ?? 0) > 0,
                                      justifiedMinutes:
                                        justifiedMinutes.get(justifiedGapViewKey(day.date, gap.from, gap.to)) ?? 0,
                                      alreadyNetted: true,
                                    })),
                                  ],
                                  task.maxGapToleranceSeconds,
                                )
                              : 0
                            const justifiedExcessForDay = counted ? justifiedExcessFor(member.memberId, day.date) : 0
                            const pending = counted
                              ? pendingTaskDayLibres(counted, justifiedBacheSeconds, justifiedExcessForDay)
                              : null
                            const pendingLibresSeconds = pending ? pending.pendingLibresSeconds : libresSeconds
                            const justifiedTotalSeconds = pending?.justifiedTotalSeconds ?? 0
                            // Desglose de "libres" en SEGUNDO NIVEL (2026-09-24,
                            // header legible, paridad con `MemberTimeline`):
                            // primera lectura corta ("X libres · N pausas"),
                            // mismos términos desde el mismo `SheetPauseTotals`
                            // (baches + exceso neto + fuera de período, NUNCA
                            // tolerancia) en el tooltip del hover — sin él, el
                            // copy legacy intacto.
                            const libresParts = counted ? libresBreakdownParts(counted) : []
                            const libresTitle =
                              libresParts.length > 0
                                ? `Desglose: ${libresParts.join(" + ")} (ver cortitos: el aporte es el tramo completo)`
                                : "Sin pausas contadas"
                            const pendingParts = pending && counted
                              ? libresBreakdownParts({
                                  bacheSeconds: pending.pendingBacheSeconds,
                                  excessNetSeconds: pending.pendingExcessSeconds,
                                  offPeriodSeconds: counted.offPeriodSeconds,
                                })
                              : []
                            const pendingTitle =
                              pendingParts.length > 0
                                ? `Desglose pendiente: ${pendingParts.join(" + ")} (ver cortitos: el aporte es el tramo completo)`
                                : "Sin pausas pendientes"
                            // Intensity: precalculada en el server (viene con el
                            // payload) — no depende del fetch de ventanas.
                            const intensityPct = intensity.get(member.memberId)?.get(day.date) ?? 0
                            const intensityLevel = getIntensityLevel(intensityPct)
                            // Build full timeline (requiere las ventanas traídas
                            // bajo demanda; mientras llegan se muestra "Cargando").
                            const segments =
                              windowsLoaded && span > 0
                                ? buildTimeline(windows, details, covStart, covEnd, task.maxGapToleranceSeconds)
                                : []
                            // Sort details chronologically for the card list
                            const sortedDetails = [...details].sort((a, b) => a.from.localeCompare(b.from))
                            return (
                              <div key={day.date} className="rounded-xl bg-muted/20 p-3">
                                {/* Day header */}
                                <div className="flex flex-wrap items-baseline justify-between gap-2">
                                  <p className="text-sm font-semibold text-foreground">{formatShortDate(day.date)}</p>
                                  <div className="flex flex-wrap items-center gap-2">
                                    <span
                                      className={cn(
                                        "inline-flex items-center gap-0.5 rounded-full px-2 py-0.5 text-[11px] font-medium tabular-nums",
                                        INTENSITY_META[intensityLevel].bg,
                                        INTENSITY_META[intensityLevel].text,
                                      )}
                                    >
                                      <TrendingUpIcon className="size-3" aria-hidden />
                                      {intensityPct}% activo
                                    </span>
                                    <span className="text-xs tabular-nums text-muted-foreground" title={justifiedTotalSeconds > 0 ? pendingTitle : libresTitle}>
                                      {justifiedTotalSeconds > 0
                                        ? `${formatBacheMinutes(pendingLibresSeconds)} pendientes · ${formatBacheMinutes(justifiedTotalSeconds)} justificados · ${pauseCount} pausa${pauseCount === 1 ? "" : "s"} (${excessCount} exceso${excessCount === 1 ? "" : "s"} · ${bacheCount} bache${bacheCount === 1 ? "" : "s"})`
                                        : `${formatBacheMinutes(libresSeconds)} libres · ${pauseCount} pausa${pauseCount === 1 ? "" : "s"} (${excessCount} exceso${excessCount === 1 ? "" : "s"} · ${bacheCount} bache${bacheCount === 1 ? "" : "s"})`}
                                    </span>
                                  </div>
                                </div>

                                {/* Full timeline bar: work (green) + gaps (amber/red).
                                    Tooltip custom (estado React): cada segmento ocupa los 24px
                                    de alto (hover cómodo) y al pasar el mouse muestra su data
                                    centrada arriba — no depende del tooltip nativo del browser.
                                    Las ventanas llegan bajo demanda: mientras tanto, un loader. */}
                                {!windowsLoaded ? (
                                  <p className="mt-2 inline-flex items-center gap-1.5 text-xs text-muted-foreground">
                                    <Loader2Icon
                                      className={
                                        windowsLoading
                                          ? "size-3 motion-safe:animate-spin motion-reduce:animate-none"
                                          : "size-3 opacity-0"
                                      }
                                      aria-hidden
                                    />
                                    Cargando timeline…
                                  </p>
                                ) : segments.length > 0 ? (
                                  <>
                                    <div className="relative mt-2 h-6 w-full">
                                      {/* Tooltip flotante (hover del segmento activo) */}
                                      {timelineTip ? (
                                        <span
                                          className="pointer-events-none absolute -top-7 z-20 -translate-x-1/2 rounded-md bg-foreground px-2 py-1 text-[10px] font-medium whitespace-nowrap text-background shadow-md"
                                          style={{ left: `${Math.min(97, Math.max(3, timelineTip.leftPct))}%` }}
                                          role="tooltip"
                                        >
                                          {timelineTip.text}
                                        </span>
                                      ) : null}

                                      {segments
                                        .filter((s) => s.type === "work")
                                        .map((s, i) => (
                                          <span
                                            key={`work-${i}`}
                                            className="absolute inset-y-0"
                                            style={{ left: `${s.left}%`, width: `${s.width}%` }}
                                            onMouseEnter={() =>
                                              setTimelineTip({ text: s.tooltip ?? "", leftPct: s.left + s.width / 2 })
                                            }
                                            onMouseLeave={() => setTimelineTip(null)}
                                          >
                                            <span className="absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full bg-green-500/60 dark:bg-green-400/60" />
                                          </span>
                                        ))}
                                      {segments
                                        .filter((s) => s.type === "gap")
                                        .map((s, i) => {
                                          const gapKey = s.gap ? `${s.gap.from}|${s.gap.to}` : null
                                          // Pintado azul por ratio (spec baches-partial-justify
                                          // 2026-09-21): el ancho azul es justificado/neto y el
                                          // resto conserva el color de severidad (sin tercer
                                          // color sólido — el azul sigue siendo "justificado").
                                          const justifiedMin = s.gap
                                            ? (justifiedMinutes.get(justifiedGapViewKey(day.date, s.gap.from, s.gap.to)) ?? 0)
                                            : 0
                                          const netMin = s.gap ? Math.round(s.gap.seconds / 60) : 0
                                          const paintState = s.gap ? gapPaintState(justifiedMin, netMin) : "none"
                                          const justified = paintState === "full"
                                          const justifiedPct = s.gap ? gapSplitPct(justifiedMin, netMin) : 0
                                          const justifiedLabel =
                                            paintState === "partial"
                                              ? ` · ${justifiedMin}/${netMin} justificados`
                                              : justified
                                                ? " · Justificado"
                                                : ""
                                          // Cambio de iniciativa: el tramo está cubierto por trabajo
                                          // en otra tarea/iniciativa → gris neutro, nunca ámbar/rojo.
                                          const coveredNames = s.coveredBy ?? []
                                          const covered = coveredNames.length > 0
                                          return (
                                            <span
                                              key={`gap-${i}`}
                                              className="absolute inset-y-0"
                                              style={{ left: `${s.left}%`, width: `${s.width}%` }}
                                              onMouseEnter={() => {
                                                if (gapKey) setHighlightedGap(gapKey)
                                                setTimelineTip({
                                                  text: s.gap
                                                    ? covered
                                                      ? `${formatTimeHM(s.gap.from)} → ${formatTimeHM(s.gap.to)} · Cambio de iniciativa · ${coveredNames.join(", ")}`
                                                      : `${formatTimeHM(s.gap.from)} → ${formatTimeHM(s.gap.to)} · ${formatElapsed(s.gap.seconds)}${justifiedLabel}`
                                                    : "",
                                                  leftPct: s.left + s.width / 2,
                                                })
                                              }}
                                              onMouseLeave={() => {
                                                setHighlightedGap(null)
                                                setTimelineTip(null)
                                              }}
                                              onClick={() => {
                                                if (!gapKey) return
                                                document
                                                  .getElementById(`gap-card-${gapKey}`)
                                                  ?.scrollIntoView({ behavior: "smooth", block: "center" })
                                              }}
                                            >
                                              <span
                                                className={cn(
                                                  "absolute top-1/2 h-3 w-full -translate-y-1/2 rounded-full",
                                                  covered
                                                    ? COVERED_BAR_COLOR
                                                    : paintState === "none"
                                                      ? GAP_SEVERITY[s.severity ?? "micro"].barColor
                                                      : JUSTIFIED_BAR_COLOR,
                                                )}
                                              />
                                              {!covered && paintState === "partial" ? (
                                                <span
                                                  className={cn(
                                                    "absolute top-1/2 h-3 -translate-y-1/2 rounded-r-full",
                                                    GAP_SEVERITY[s.severity ?? "micro"].barColor,
                                                  )}
                                                  style={{ left: `${justifiedPct}%`, width: `${100 - justifiedPct}%` }}
                                                />
                                              ) : null}
                                            </span>
                                          )
                                        })}
                                    </div>
                                    <div className="mt-1 flex justify-between text-[10px] tabular-nums text-muted-foreground">
                                      <span>{formatTimeHM(stat!.coverageStart!)}</span>
                                      <span>{formatTimeHM(stat!.coverageEnd!)}</span>
                                    </div>
                                  </>
                                ) : stat?.coverageStart && stat?.coverageEnd && span > 0 ? (
                                  <div className="relative mt-2 h-3 w-full overflow-hidden rounded-full bg-green-500/40 dark:bg-green-400/40" />
                                ) : null}

                                {/* Individual gap cards — chronological order, all gaps.
                                    Sincronizadas con la barra: hover/click en la barra resalta
                                    y hace scroll a la card (key "from|to"). */}
                                <div className="mt-3 space-y-1.5">
                                  {sortedDetails.map((gap) => {
                                    const severity = getGapSeverity(gap.seconds)
                                    const meta = GAP_SEVERITY[severity]
                                    const gapKey = `${gap.from}|${gap.to}`
                                    const highlighted = highlightedGap === gapKey
                                    // Split por ratio (spec baches-partial-justify 2026-09-21):
                                    // full → card azul + badge; parcial → severidad + chip
                                    // "20/50" azul (sin tercer color sólido).
                                    const cardJustifiedMin =
                                      justifiedMinutes.get(justifiedGapViewKey(day.date, gap.from, gap.to)) ?? 0
                                    const cardNetMin = Math.round(gap.seconds / 60)
                                    const cardPaintState = gapPaintState(cardJustifiedMin, cardNetMin)
                                    const justified = cardPaintState === "full"
                                    // Cambio de iniciativa (2026-09-16): el tramo tiene trabajo
                                    // en otra tarea/iniciativa → gris neutro y sin severidad.
                                    const coveredNames = gap.coveredBy ?? []
                                    const covered = coveredNames.length > 0
                                    return (
                                      <div
                                        key={`${gap.from}-${gap.to}`}
                                        id={`gap-card-${gapKey}`}
                                        onMouseEnter={() => setHighlightedGap(gapKey)}
                                        onMouseLeave={() => setHighlightedGap(null)}
                                        className={cn(
                                          "flex items-center gap-3 rounded-lg px-3 py-2 transition-all",
                                          covered
                                            ? "bg-muted/60"
                                            : justified
                                              ? "border border-blue-500/20 bg-blue-500/10"
                                              : meta.bg,
                                          highlighted && "ring-2 ring-foreground/40",
                                        )}
                                      >
                                        <ArrowLeftRightIcon
                                          className="size-3.5 shrink-0 text-muted-foreground"
                                          aria-hidden
                                        />
                                        <span className="text-sm font-medium tabular-nums text-foreground">
                                          {formatTimeHM(gap.from)} → {formatTimeHM(gap.to)}
                                        </span>
                                        <span className="ml-auto text-sm font-semibold tabular-nums text-muted-foreground">
                                          {formatElapsed(gap.seconds)}
                                        </span>
                                        {covered ? (
                                          <>
                                            <span className="rounded-full bg-muted px-2 py-0.5 text-[10px] font-medium text-muted-foreground">
                                              Cambio de iniciativa
                                            </span>
                                            <span className="max-w-56 truncate text-[10px] text-muted-foreground">
                                              trabajó en {coveredNames.join(", ")}
                                            </span>
                                          </>
                                        ) : (
                                          <>
                                            <span className={cn("rounded-full px-2 py-0.5 text-[10px] font-medium", meta.bg, meta.text)}>
                                              {meta.label}
                                            </span>
                                            {justified ? (
                                              <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
                                                Justificado
                                              </span>
                                            ) : cardPaintState === "partial" ? (
                                              <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium tabular-nums text-blue-600 dark:text-blue-400">
                                                {cardJustifiedMin}/{cardNetMin} justificados
                                              </span>
                                            ) : null}
                                          </>
                                        )}
                                        {!readOnly &&
                                        (viewerCelula == null || (member.celula ?? null) === viewerCelula) ? (
                                          <button
                                            type="button"
                                            onClick={() =>
                                              setJustifyTarget({
                                                memberId: member.memberId,
                                                memberName: member.memberName,
                                                date: day.date,
                                              })
                                            }
                                            className="shrink-0 rounded-full border border-foreground/15 px-2.5 py-1 text-[11px] font-medium text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
                                          >
                                            Justificar
                                          </button>
                                        ) : null}
                                      </div>
                                    )
                                  })}
                                </div>
                              </div>
                            )
                          })}
                        </div>
                      ) : null}

                      {/* Per-day breakdown */}
                      <div className="mt-4">
                        <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Desglose por día</p>
                        {days.length === 0 ? (
                          <p className="py-4 text-center text-sm text-muted-foreground">Sin registros en este período.</p>
                        ) : (
                          <div className="mt-2 overflow-x-auto">
                            {/* Columnas dinámicas: solo resultados con data (tag_dataset no
                                usa not_found → la columna no aparece; M6 sí la usa). */}
                            {(() => {
                              const totals: Partial<Record<SheetResult, number>> = {}
                              for (const day of days) {
                                for (const result of RESULT_ORDER) {
                                  if (result === "done") continue
                                  totals[result] = (totals[result] ?? 0) + (day.counts[result] ?? 0)
                                }
                              }
                              const visibleResults = RESULT_ORDER.filter(
                                (r) => r !== "done" && (totals[r] ?? 0) > 0,
                              )
                              return (
                                <table className="w-full text-xs">
                              <thead>
                                <tr className="border-b border-foreground/10 text-left text-muted-foreground">
                                  <th className="pb-1.5 pr-3 font-medium">Fecha</th>
                                  <th className="pb-1.5 pr-3 font-medium">Done</th>
                                  {visibleResults.map((r) => (
                                    <th key={r} className="pb-1.5 pr-3 font-medium">
                                      {RESULT_META[r].label}
                                    </th>
                                  ))}
                                  <th className="pb-1.5 pr-3 font-medium">Promedio</th>
                                  <th className="pb-1.5 pr-3 font-medium">T. libre</th>
                                  <th className="pb-1.5 font-medium">Intensidad</th>
                                </tr>
                              </thead>
                              <tbody className="divide-y divide-foreground/5">
                                {days.map((day) => {
                                  const dayElapsed = elapsed.get(member.memberId)?.get(day.date)
                                  const dayGap = gaps.get(member.memberId)?.get(day.date)
                                  // Intensidad precalculada en el server por (miembro, día):
                                  // llega con el payload, sin ventanas en el cliente.
                                  const dayIntensity = dayGap ? (intensity.get(member.memberId)?.get(day.date) ?? null) : null
                                  const dayIntensityLevel = dayIntensity !== null ? getIntensityLevel(dayIntensity) : null
                                  return (
                                    <tr key={day.date} className="text-foreground">
                                      <td className="py-1.5 pr-3 whitespace-nowrap tabular-nums text-muted-foreground">{formatDate(day.date)}</td>
                                      <td className="py-1.5 pr-3 tabular-nums font-semibold">{day.counts.done}</td>
                                      {visibleResults.map((r) => (
                                        <td key={r} className="py-1.5 pr-3 tabular-nums">
                                          {day.counts[r] ?? 0}
                                        </td>
                                      ))}
                                      <td className="py-1.5 pr-3 tabular-nums">
                                        {dayElapsed && dayElapsed.rowsWithElapsed > 0 ? formatElapsed(dayElapsed.avgElapsedSeconds) : "—"}
                                      </td>
                                      <td className="py-1.5 pr-3 tabular-nums">
                                        {dayGap ? formatElapsed(dayGap.totalGapSeconds ?? 0) : "—"}
                                      </td>
                                      <td className="py-1.5 tabular-nums">
                                        {dayIntensity !== null ? (
                                          <span
                                            className={cn(
                                              "inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium",
                                              INTENSITY_META[dayIntensityLevel!].bg,
                                              INTENSITY_META[dayIntensityLevel!].text,
                                            )}
                                          >
                                            <span className={cn("size-1.5 rounded-full", INTENSITY_META[dayIntensityLevel!].barColor)} />
                                            {dayIntensity}%
                                          </span>
                                        ) : (
                                          "—"
                                        )}
                                      </td>
                                    </tr>
                                  )
                                })}
                              </tbody>
                            </table>
                              )
                            })()}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        )}
      </AppleCard>

      {/* ===== Per-day (only when period is not daily — avoids duplication) ===== */}
      {((embedded && range.startDate !== range.endDate) || (!embedded && period !== "daily")) && rows.length > 0 ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Por día</AppleCardTitle>
              <AppleCardDescription>El detalle diario dentro del período.</AppleCardDescription>
            </div>
          </AppleCardHeader>
          <ul className="divide-y divide-foreground/5">
            {rows.map((row) => {
              const member = visibleMembers.find((m) => m.memberId === row.memberId)
              const dayElapsed = hasElapsedInPeriod ? elapsed.get(row.memberId)?.get(row.date) : undefined
              return (
                <li key={`${row.date}-${row.memberId}`} className="flex flex-wrap items-center gap-x-4 gap-y-2 px-2 py-3 sm:px-3">
                  <span className="w-24 shrink-0 text-sm tabular-nums text-muted-foreground">{formatDate(row.date)}</span>
                  <div className="min-w-0 flex-1 basis-32">
                    <p className="truncate text-sm font-medium text-foreground">
                      {member?.memberName ?? "Miembro eliminado"}
                    </p>
                  </div>
                  <p className="text-lg font-semibold tabular-nums text-foreground">{row.counts.done}</p>
                  {hasElapsedInPeriod ? (
                    <p className="w-28 shrink-0 text-right text-sm tabular-nums text-muted-foreground">
                      {dayElapsed && dayElapsed.rowsWithElapsed > 0 ? (
                        <span className="inline-flex items-center gap-1" title={`${dayElapsed.rowsWithElapsed} filas con tiempo · promedio ${dayElapsed.avgElapsedSeconds}s`}>
                          <TimerIcon className="size-3" aria-hidden />
                          {formatElapsed(dayElapsed.avgElapsedSeconds)}
                        </span>
                      ) : (
                        <span className="text-muted-foreground/40">—</span>
                      )}
                    </p>
                  ) : null}
                  {/* Shipping: sin chips por resultado (quedan done + tiempo) */}
                  {!shipping ? (
                  <div className="flex flex-wrap gap-1.5">
                    {RESULT_ORDER.slice(1).map((result) => (
                      <span key={result} className={cn("rounded-full px-2 py-0.5 text-xs font-medium tabular-nums", RESULT_META[result].className)}>
                        {row.counts[result]}
                      </span>
                    ))}
                  </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </AppleCard>
      ) : null}

      {/* ===== Objetivos (embedded) — ocultos en /seguimiento (single-view): el padre manda. ===== */}
      {!embedded ? (
      <section aria-labelledby="task-goals-heading" className="space-y-4">
        <div>
          <h2 id="task-goals-heading" className="text-base font-semibold tracking-tight text-foreground">
            Objetivos
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Metas sobre las tareas importadas — el progreso se actualiza con cada sincronización.
          </p>
        </div>

        {/* New goal form (shared, task fijada a esta tarea) — oculto en la vista PM */}
        {!readOnly ? (
          <TaskGoalForm tasks={[task]} defaultTaskId={task.id} collapsible title="Nuevo objetivo" />
        ) : null}

        {/* Goals list (agrupada por período, acciones de archivo incluidas) */}
        <TaskGoalList views={goalViews} showTaskHeader={false} readOnly={readOnly} />
      </section>
      ) : null}

      {/* ===== Historial de objetivos (archivados con período fijo) — oculto en /seguimiento. ===== */}
      {!embedded ? (
      <section aria-labelledby="task-goal-history-heading" className="space-y-4">
        <button
          type="button"
          onClick={() => setShowHistory(!showHistory)}
          aria-expanded={showHistory}
          className="flex w-full items-center justify-between gap-2 text-left"
        >
          <div>
            <h2 id="task-goal-history-heading" className="text-base font-semibold tracking-tight text-foreground">
              Historial de objetivos
            </h2>
            <p className="mt-1 text-sm text-muted-foreground">
              Los objetivos diarios se archivan solos cada mañana a las 8, con su día fijado.
            </p>
          </div>
          <ChevronDownIcon
            className={cn("size-4 shrink-0 text-muted-foreground transition-transform", showHistory && "rotate-180")}
            aria-hidden
          />
        </button>

        {showHistory ? (
          archivedGoalViews.length === 0 ? (
            <AppleCard>
              <p className="py-6 text-center text-sm text-muted-foreground">
                Todavía no hay historial — los objetivos diarios se archivan solos cada mañana a las 8.
              </p>
            </AppleCard>
          ) : (
            <div className="space-y-3">
              {archivedGoalViews.map((view) => (
                <AppleCard key={view.goal.id}>
                  <AppleCardHeader>
                    <div className="min-w-0">
                      <AppleCardTitle>{view.goal.name}</AppleCardTitle>
                      <AppleCardDescription>
                        {view.goal.startDate === view.goal.endDate
                          ? formatDate(view.goal.startDate ?? view.goal.endDate ?? "")
                          : `${formatDate(view.goal.startDate ?? "")} → ${formatDate(view.goal.endDate ?? "")}`}
                        {" · "}meta {view.goal.target} por usuario
                      </AppleCardDescription>
                    </div>
                    <Badge variant="outline" className="bg-muted text-muted-foreground">
                      Archivado
                    </Badge>
                  </AppleCardHeader>

                  {view.rows.length === 0 ? (
                    <p className="text-sm text-muted-foreground">
                      No había miembros mapeados a la planilla en ese período.
                    </p>
                  ) : (
                    <ul className="divide-y divide-foreground/5">
                      {view.rows.map((row) => {
                        const done = row.done >= row.target
                        return (
                          <li key={row.memberId} className="flex flex-wrap items-center gap-3 py-3">
                            <div className="min-w-0 flex-1 basis-40">
                              <p className="truncate text-sm font-medium text-foreground">{row.memberName}</p>
                            </div>
                            <div className="flex min-w-32 flex-1 items-center gap-2">
                              <Progress value={row.progressPct} className="flex-1" />
                              <span className="w-10 text-right text-xs font-medium tabular-nums text-muted-foreground">
                                {row.progressPct}%
                              </span>
                            </div>
                            <span
                              className={cn(
                                "w-24 rounded-full px-2 py-0.5 text-center text-xs font-semibold tabular-nums",
                                done
                                  ? "bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300"
                                  : "bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-300",
                              )}
                            >
                              {row.done} de {row.target}
                            </span>
                          </li>
                        )
                      })}
                    </ul>
                  )}
                </AppleCard>
              ))}
            </div>
          )
        ) : null}
      </section>
      ) : null}
    </div>
    <BachePersonDialog
      open={justifyTarget !== null}
      onOpenChange={(open) => {
        if (!open) {
          // Refresh liviano del pintado azul del día (crear/anular) — sin
          // refetch pesado de ventanas.
          const target = justifyTarget
          setJustifyTarget(null)
          if (target) void refreshJustifiedDay(target.memberId, target.date)
        }
      }}
      personName={justifyTarget?.memberName ?? ""}
      initiativeTitle={task.title}
      taskId={task.id}
      memberId={justifyTarget?.memberId ?? ""}
      desde={justifyTarget?.date ?? ""}
      hasta={justifyTarget?.date ?? ""}
      auditByBucket={sheetDialog?.audit}
      outsidePeriod={sheetDialog?.outside}
      reconcile={sheetDialog?.reconcile}
    />
    </>
  )
}
