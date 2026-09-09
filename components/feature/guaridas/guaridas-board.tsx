"use client"

/**
 * /guaridas — weekend guard board (aggregated view, no celula pills).
 *
 * Structure (server-first + client island for the board):
 *  - Toolbar: aggregated-view label + presence + rescan/save actions.
 *    No celula pills — every supervisor/PM sees all celulas at once.
 *    ?celula= survives only as a hidden deep-link override (writes,
 *    channel form, realtime slug); it renders no UI.
 *  - LEFT "Armado" lineup (protagonist, ~60-65%): synchronized row
 *    grid (one position = Saturday cell + Sunday cell side by side, same
 *    height, real gap between cells, no vertical divider, no outer card).
 *    Day headers are plain text ("Sábado" / "Domingo" + date + n/quota),
 *    never bordered wrappers. Same person both days shares the
 *    SAME row (both cells filled). No helper copy. Sheet density: 20 rows
 *    by default (max(quota,20)), compact min-h-9 rows, page-natural scroll.
 *    Row count = max(len Sab, len Dom, quotas, 20) and grows on demand; empty
 *    cells render "Sin asignar" floating drop zones. Occupied cells are
 *    floating sortable chips (drag handle, full name only, history dot,
 *    ⋮ history menu) with subtle shadow and elevated bg, no card border.
 *    Supervisor/both-days/Sab/Dom data stays internal for grouping/DnD
 *    but renders no visible badge or initials avatar.
 *  - RIGHT "Candidatos" pool panel (35-40%, full width): total
 *    counter, name search, and an aligned Sábado | Domingo grid (same
 *    row-sync idea as the lineup, columns minmax(0,1fr) with min-w-0 cells
 *    + truncate so long names + ⋮ never break the row, gap-3 between
 *    columns, gap-1 between rows, no dividers, no outer card).
 *    Same person both days shares the SAME pool row (both cells filled);
 *    empty cells render "–" floating. Supervisors are integrated into the
 *    grid (choice none => own row with both cells), draggable, with no
 *    visible badge. No backend schema change (save ensures people rows
 *    for supervisor personIds).
 *    Pool chips are draggable from any cell into the lineup; unlinked
 *    (s:) chips stay locked. Page-natural scroll, no internal scroll.
 *  - Lineup + pool are two independent columns at full width: outer grid is
 *    grid-cols-1 on mobile (stacked) and
 *    lg:grid-cols-[minmax(0,1.6fr)_minmax(0,1fr)] with gap-6 and
 *    items-start, no shared forced height. No internal scroll anywhere.
 *    No Card wrappers. The
 *    bottom "Configuración" section stays collapsed and compact (lower
 *    hierarchy): debounced quota inputs, manual add, unlinked link UI,
 *    poll-dates fix, per-celula channel list + channel form.
  *  - DnD flow: pool chip -> Sab/Dom cell of any row only on valid days
  *    (day availability: saturday-only never drops on Sunday and vice versa;
  *    both/supervisor preload fit both days); cell -> cell (day/row change),
  *    reorder within the same day (swap), cell -> pool to unassign.
  *    Unlinked (s:) chips cannot be dragged — they must be linked first.
 *    Overflow beyond quota is never capped (rows grow, quota badge marks full).
 *  - History: every pool/lineup chip has a ⋮ menu with "Ver historial"
 *    (on-demand fetch via getGuardHistoryAction, last 10 assignments)
 *    plus a green presence dot (worked last weekend).
  *  - Realtime (sala única en la VPS, ver use-guaridas-realtime): cursors +
  *    presencia + drafts en vivo con fusión por celda (el remoto se aplica
  *    de inmediato salvo arrastre propio o conflicto real celda-vs-celda).
  *    A Vercel solo viaja la carga inicial (RSC + borrador persistido),
  *    realtime-config/auth y Guardar. Cero polling. Las asignaciones reales
  *    solo llegan a Turso con Guardar; el borrador vive aparte en
  *    weekend_drafts (debounce 3s) para sobrevivir a la recarga con la
  *    insignia "Borrador de X sin guardar".
 *  - Copy rule: user-facing strings in neutral/professional Spanish;
 *    identifiers and comments stay in English.
 */
import { useEffect, useMemo, useRef, useState, useTransition } from "react"
import { createPortal } from "react-dom"
import { useRouter } from "next/navigation"
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  type DragEndEvent,
  type DragOverEvent,
  type DragStartEvent,
} from "@dnd-kit/core"
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable"
import { toast } from "sonner"
import {
  ChevronDownIcon,
  EllipsisVertical,
  GripVertical,
  HistoryIcon,
  ImageDownIcon,
  RefreshCwIcon,
  SaveIcon,
  Search,
  ShieldCheck,
  UserPlusIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { NativeSelect, NativeSelectOption } from "@/components/ui/native-select"
import { cn } from "@/lib/utils"
import {
  rescanGuaridasAction,
  linkSlackPersonAction,
  setQuotaAction,
  saveGuaridasAction,
  editPollDatesAction,
  setWeekendChannelAction,
  addGuaridasCandidateAction,
  removeGuaridasCandidateAction,
  getGuardHistoryAction,
  saveWeekendDraftAction,
  clearWeekendDraftAction,
} from "@/lib/actions/guaridas"
import { useGuardenRealtime, realtimeColorForId, realtimeDisplayName, type GuardDraft } from "./use-guaridas-realtime"

export type GuaridasCandidate = {
  /** Resolved personId, or null (unlinked). */
  personId: string | null
  displayName: string
  slackUserId: string
  choice: "both" | "saturday" | "sunday" | "none" | "conflict"
  conflict: boolean
  workedLastWeekend: boolean
  /** System supervisor (users.role = supervisor) — always preloaded in pool. */
  isSupervisor?: boolean
}

export type GuaridasCell = { celula: string; channelId: string }

/** Borrador persistido en Turso (tabla weekend_drafts): sobrevive a la
 *  recarga. Payload con el armado + quién/cuándo lo dejó sin guardar. */
export type WeekendDraftSnapshot = {
  sabKeys: string[]
  domKeys: string[]
  onDutyKeys: string[]
  rows: LineupRow[]
  updatedBy: string
  updatedByName: string
  updatedAt: string
  version: number
}

export type GuaridasBoardProps = {
  celulas: GuaridasCell[]
  selectedCelula: string
  /** Poll of the selected celula (null = no scanned poll). */
  poll: {
    id: string
    saturdayDate: string | null
    sundayDate: string | null
    scannedAt: string
  } | null
  candidates: GuaridasCandidate[]
  quotas: { saturday: number; sunday: number }
  initialAssignments: { saturday: string[]; sunday: string[] }
  /** Supervisores de guardia por día (claves p:personId) — migración 060. */
  initialOnDuty: { saturday: string[]; sunday: string[] }
  linkTargets: Array<{ personId: string; displayName: string; celula: string | null }>
  viewer: { id: string; name: string }
  scanSummary: string | null
  /** Effective weekend dates (poll, ?sab/?dom or next Saturday). */
  dates: { saturday: string; sunday: string }
  /** true = scanned Slack poll; false = manual mode. */
  hasPoll: boolean
  /** Manually added personIds (shows a remove control). */
  manualPersonIds: string[]
  /** Aggregated view: owning celula per manual personId (remove targets it). */
  manualCelulaByPerson?: Record<string, string>
  /** Borrador persistido más nuevo (si hay): se ofrece con insignia. */
  initialDraft?: WeekendDraftSnapshot | null
}

const MANUAL_CHOICES = [
  { value: "both", label: "Ambos días" },
  { value: "saturday", label: "Solo sábado" },
  { value: "sunday", label: "Solo domingo" },
  { value: "none", label: "Ninguno (reserva)" },
] as const

const DROP_POOL = "drop:pool"

/** Firma exacta del armado (orden incluido): evita re-broadcastear ecos. */
function draftSig(rows: LineupRow[], onDuty: Set<string>): string {
  return JSON.stringify({ rows, duty: [...onDuty].sort() })
}

/** Firma por conjuntos (sin orden): decide si el servidor trae contenido nuevo. */
function draftSetSig(rows: LineupRow[], onDuty: Set<string>): string {
  const sab = rows.flatMap((row) => (row.sab ? [row.sab] : [])).sort()
  const dom = rows.flatMap((row) => (row.dom ? [row.dom] : [])).sort()
  return JSON.stringify({ sab, dom, duty: [...onDuty].sort() })
}

/** Claves cuya posición cambió entre dos armados (fantasma de arrastre ajeno). */
function diffLineupKeys(prev: LineupRow[], next: LineupRow[]): Set<string> {
  const positions = (rows: LineupRow[]): Map<string, string> => {
    const map = new Map<string, string>()
    rows.forEach((row, index) => {
      if (row.sab) map.set(row.sab, `${map.get(row.sab) ?? ""}sab:${index};`)
      if (row.dom) map.set(row.dom, `${map.get(row.dom) ?? ""}dom:${index};`)
    })
    return map
  }
  const prevPos = positions(prev)
  const nextPos = positions(next)
  const changed = new Set<string>()
  for (const [key, pos] of nextPos) {
    if (prevPos.get(key) !== pos) changed.add(key)
  }
  for (const [key, pos] of prevPos) {
    if (nextPos.get(key) !== pos) changed.add(key)
  }
  return changed
}

/** Storage key for a candidate: linked (p:) or unlinked Slack (s:). */
function keyForCandidate(candidate: GuaridasCandidate): string {
  return candidate.personId ? `p:${candidate.personId}` : `s:${candidate.slackUserId}`
}

function isLinkedKey(key: string): boolean {
  return key.startsWith("p:")
}

function formatDayHeading(iso: string): { weekday: string; dateLabel: string } {
  const parsed = new Date(`${iso}T12:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return { weekday: iso, dateLabel: "" }
  return {
    weekday: new Intl.DateTimeFormat("es", { weekday: "long", timeZone: "UTC" }).format(parsed),
    dateLabel: new Intl.DateTimeFormat("es", { month: "short", day: "numeric", timeZone: "UTC" }).format(parsed),
  }
}

function formatExportFull(iso: string): string {
  const parsed = new Date(`${iso}T12:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return iso
  const raw = new Intl.DateTimeFormat("es", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed)
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

function capitalizeEs(value: string): string {
  if (!value) return value
  return value.charAt(0).toUpperCase() + value.slice(1)
}

/* Drag ids: pool chips are `pool:<key>` (suffix `#sab`/`#dom` when the same
   person renders in both pool columns so ids stay unique),
   assigned cells are `slot:<YYYY-MM-DD>:<key>`, empty cells are
   `cell:<YYYY-MM-DD>:<index>`, column footers are `drop:<date>`,
   pool return is `drop:pool`. */
function poolDragId(key: string, cell?: "sab" | "dom"): string {
  return cell ? `pool:${key}#${cell}` : `pool:${key}`
}

function slotDragId(date: string, key: string): string {
  return `slot:${date}:${key}`
}

function columnDropId(date: string): string {
  return `drop:${date}`
}

function cellDropId(date: string, index: number): string {
  return `cell:${date}:${index}`
}

type ParsedActive = { kind: "pool"; key: string } | { kind: "slot"; date: string; key: string }

function parseDragId(id: string): ParsedActive | null {
  if (id.startsWith("pool:")) {
    const remainder = id.slice(5).split("#")[0]
    if (!remainder) return null
    return { kind: "pool", key: remainder }
  }
  if (id.startsWith("slot:")) {
    const rest = id.slice(5)
    const date = rest.slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || rest[10] !== ":") return null
    return { kind: "slot", date, key: rest.slice(11) }
  }
  return null
}

type ParsedOver =
  | { kind: "pool" }
  | { kind: "column"; date: string }
  | { kind: "cell"; date: string; index: number }
  | { kind: "slot"; date: string; key: string }

function parseOverId(id: string): ParsedOver | null {
  if (id === DROP_POOL) return { kind: "pool" }
  if (id.startsWith("cell:")) {
    const rest = id.slice(5)
    const date = rest.slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || rest[10] !== ":") return null
    const index = Number(rest.slice(11))
    if (!Number.isInteger(index) || index < 0) return null
    return { kind: "cell", date, index }
  }
  if (id.startsWith("drop:")) {
    const date = id.slice(5)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null
    return { kind: "column", date }
  }
  const slot = parseDragId(id)
  if (slot?.kind === "slot") return { kind: "slot", date: slot.date, key: slot.key }
  return null
}

export type LineupRow = { sab: string | null; dom: string | null }

export type PoolRow = { sab: GuaridasCandidate | null; dom: GuaridasCandidate | null }

/** Pool presence: which columns a candidate belongs to. Supervisors with
 *  choice none/conflict render in both columns (always available). */
function poolPresence(candidate: GuaridasCandidate): { sab: boolean; dom: boolean } {
  if (candidate.choice === "both") return { sab: true, dom: true }
  if (candidate.choice === "saturday") return { sab: true, dom: false }
  if (candidate.choice === "sunday") return { sab: false, dom: true }
  if (candidate.isSupervisor) return { sab: true, dom: true }
  return { sab: false, dom: false }
}

/** Valid drop days for a real choice: saturday -> [sab], sunday -> [dom],
 *  both -> [sab, dom], none/conflict + supervisor -> [sab, dom] (preloaded),
 *  none/conflict without supervisor (Otros) -> [] (stays blocked). */
function validDaysForCandidate(
  candidate: GuaridasCandidate | undefined,
  saturdayDate: string,
  sundayDate: string,
): string[] {
  if (!candidate || candidate.personId === null) return []
  if (candidate.choice === "saturday") return [saturdayDate]
  if (candidate.choice === "sunday") return [sundayDate]
  if (candidate.choice === "both") return [saturdayDate, sundayDate]
  if (candidate.isSupervisor) return [saturdayDate, sundayDate]
  return []
}

/** Neutral Spanish message when the target day is not allowed. */
function availabilityMessage(validDays: string[], saturdayDate: string, sundayDate: string): string {
  if (validDays.length === 1 && validDays[0] === saturdayDate) return "Solo anotado en sábado"
  if (validDays.length === 1 && validDays[0] === sundayDate) return "Solo anotado en domingo"
  return "Solo anotado sábado/domingo"
}

function formatHistoryDate(iso: string): string {
  const parsed = new Date(`${iso}T12:00:00Z`)
  if (Number.isNaN(parsed.getTime())) return iso
  return new Intl.DateTimeFormat("es", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed)
}

/** ⋮ menu with on-demand guard history (last assignments).
 *  The trigger is a real button isolated from drag (listeners live only on
 *  the grip handle; here we only stopPropagation, never preventDefault, so
 *  the click always reaches setOpen). Content renders in a portal with fixed
 *  positioning because pool/lineup chips use overflow-hidden (floating
 *  style) and panel scroll containers would clip an absolute menu. */
function CandidateHistoryMenu({ personId, displayName }: { personId: string | null; displayName: string }) {
  const [open, setOpen] = useState(false)
  const [loading, setLoading] = useState(false)
  const [dates, setDates] = useState<string[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null)
  const triggerRef = useRef<HTMLButtonElement | null>(null)
  function placePanel() {
    const rect = triggerRef.current?.getBoundingClientRect()
    if (!rect) return
    const width = 256
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))
    setPos({ top: rect.bottom + 4, left })
  }
  useEffect(() => {
    if (!open) return
    placePanel()
    function handleReposition() {
      placePanel()
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false)
    }
    window.addEventListener("scroll", handleReposition, true)
    window.addEventListener("resize", handleReposition)
    window.addEventListener("keydown", handleKey)
    return () => {
      window.removeEventListener("scroll", handleReposition, true)
      window.removeEventListener("resize", handleReposition)
      window.removeEventListener("keydown", handleKey)
    }
  }, [open])
  if (!personId) return null
  async function handleShowHistory() {
    if (loading || (dates !== null && error === null)) return
    setLoading(true)
    setError(null)
    try {
      const result = await getGuardHistoryAction(personId as string, 10)
      if (result.ok) setDates(result.dates ?? [])
      else setError(result.error ?? "No se pudo cargar el historial")
    } catch {
      setError("No se pudo cargar el historial")
    } finally {
      setLoading(false)
    }
  }
  return (
    <span
      className="relative shrink-0"
      data-no-dnd="true"
      onPointerDown={(event) => event.stopPropagation()}
      onTouchStart={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => event.stopPropagation()}
    >
      <button
        ref={triggerRef}
        type="button"
        draggable={false}
        data-no-dnd="true"
        aria-label={`Opciones de ${displayName}`}
        aria-expanded={open}
        aria-haspopup="menu"
        title={`Opciones de ${displayName}`}
        onPointerDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          if (!open) placePanel()
          setOpen((value) => !value)
        }}
        className="flex size-7 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground"
      >
        <EllipsisVertical aria-hidden className="size-4" />
      </button>
      {open && typeof document !== "undefined"
        ? createPortal(
            <>
              <button
                type="button"
                aria-hidden
                tabIndex={-1}
                onClick={() => setOpen(false)}
                className="fixed inset-0 z-40 cursor-default bg-transparent"
              />
              <span
                role="menu"
                aria-label={`Historial de ${displayName}`}
                data-no-dnd="true"
                onPointerDown={(event) => event.stopPropagation()}
                onTouchStart={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={(event) => event.stopPropagation()}
                style={pos ? { top: pos.top, left: pos.left } : { top: 0, left: 0, visibility: "hidden" }}
                className="fixed z-50 flex w-64 flex-col gap-1 rounded-lg border border-foreground/10 bg-popover p-2 text-left shadow-lg"
              >
                <span className="truncate px-1 text-xs font-semibold text-foreground">{displayName}</span>
                {dates === null ? (
                  <span className="flex flex-col gap-1">
                    <button
                      type="button"
                      role="menuitem"
                      disabled={loading}
                      draggable={false}
                      data-no-dnd="true"
                      onPointerDown={(event) => event.stopPropagation()}
                      onTouchStart={(event) => event.stopPropagation()}
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation()
                        void handleShowHistory()
                      }}
                      className="flex items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-60"
                    >
                      <HistoryIcon aria-hidden className="size-3.5" />
                      {loading ? "Cargando historial…" : error ? "Reintentar historial" : "Ver historial"}
                    </button>
                    {error ? <span className="px-1 text-xs text-destructive">{error}</span> : null}
                    <button
                      type="button"
                      draggable={false}
                      data-no-dnd="true"
                      onPointerDown={(event) => event.stopPropagation()}
                      onTouchStart={(event) => event.stopPropagation()}
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation()
                        setOpen(false)
                      }}
                      className="rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      Cerrar
                    </button>
                  </span>
                ) : (
                  <span className="flex flex-col gap-1">
                    <span className="px-1 text-[11px] font-medium text-muted-foreground">
                      Últimas guardias · {dates.length === 0 ? "sin registros" : `${dates.length}`}
                    </span>
                    {dates.length === 0 ? (
                      <span className="px-1 text-xs text-muted-foreground">Sin guardias previas registradas.</span>
                    ) : (
                      <ul className="flex max-h-44 flex-col gap-0.5 overflow-auto">
                        {dates.map((date) => (
                          <li
                            key={date}
                            className="rounded px-1 py-0.5 text-xs text-foreground tabular-nums"
                          >
                            {formatHistoryDate(date)}
                            <span className="ml-1 font-mono text-[10px] text-muted-foreground">{date}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    <button
                      type="button"
                      draggable={false}
                      data-no-dnd="true"
                      onPointerDown={(event) => event.stopPropagation()}
                      onTouchStart={(event) => event.stopPropagation()}
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation()
                        setOpen(false)
                      }}
                      className="rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      Cerrar
                    </button>
                  </span>
                )}
              </span>
            </>,
            document.body,
          )
        : null}
    </span>
  )
}

function buildInitialRows(sab: string[], dom: string[], quotaSab: number, quotaDom: number): LineupRow[] {
  const domSet = new Set(dom)
  const bothInSabOrder = sab.filter((key) => domSet.has(key))
  const bothSet = new Set(bothInSabOrder)
  const sabOnly = sab.filter((key) => !bothSet.has(key))
  const domOnly = dom.filter((key) => !bothSet.has(key))
  // Both first so same person shares rows 0..k; tail pairs solo Sab/Dom by index.
  const rows: LineupRow[] = []
  for (const key of bothInSabOrder) rows.push({ sab: key, dom: key })
  const tail = Math.max(sabOnly.length, domOnly.length)
  for (let i = 0; i < tail; i++) {
    rows.push({ sab: sabOnly[i] ?? null, dom: domOnly[i] ?? null })
  }
  const minRows = Math.max(quotaSab, quotaDom, 20, rows.length)
  while (rows.length < minRows) rows.push({ sab: null, dom: null })
  // Spare empty row so pool always has a visible drop target per day.
  const hasEmptySab = rows.some((row) => row.sab === null)
  const hasEmptyDom = rows.some((row) => row.dom === null)
  if (!hasEmptySab || !hasEmptyDom) rows.push({ sab: null, dom: null })
  return rows
}

/** Draggable pool chip. Drag starts ONLY from the grip handle so the ⋮
 *  history menu never initiates a drag (see CandidateHistoryMenu isolation).
 *  Visual: full name only (no initials avatar, no Supervisor/Ambos/Sáb/Dom
 *  badges). Grouping data stays in props for DnD but renders nothing. */
function PoolChip({
  dragId,
  name,
  personId,
  workedLastWeekend,
  locked,
}: {
  dragId: string
  name: string
  personId: string | null
  workedLastWeekend: boolean
  locked: boolean
  bothDays?: boolean
  isSupervisor?: boolean
  assignedSat?: boolean
  assignedSun?: boolean
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({ id: dragId, disabled: locked })
  return (
    <div
      ref={setNodeRef}
      title={locked ? "Vinculá a esta persona antes de asignar" : name}
      aria-disabled={locked}
      className={cn(
        "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border-0 bg-background px-4 py-2 text-[15px] leading-5 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_20px_-10px_rgb(0_0_0/0.18)] transition-colors",
        locked ? "cursor-not-allowed opacity-55" : "hover:bg-muted/50",
        isDragging && "opacity-40",
      )}
    >
      <button
        type="button"
        aria-label={`Arrastrar a ${name}`}
        title={locked ? "Vinculá a esta persona antes de asignar" : `Arrastrar a ${name}`}
        disabled={locked}
        {...(locked ? {} : attributes)}
        {...(locked ? {} : listeners)}
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded",
          locked ? "cursor-not-allowed text-muted-foreground/40" : "cursor-grab touch-none text-muted-foreground/70 hover:text-foreground active:cursor-grabbing",
        )}
      >
        <GripVertical aria-hidden className="size-4" />
      </button>
      <span className="min-w-0 flex-1 break-words whitespace-normal line-clamp-2 leading-tight">{name}</span>
      <span
        aria-label={workedLastWeekend ? "Trabajó el fin de semana pasado" : "No trabajó el fin de semana pasado"}
        title={workedLastWeekend ? "Trabajó el fin de semana pasado" : "No trabajó el fin de semana pasado"}
        className={cn(
          "size-2 shrink-0 rounded-full",
          workedLastWeekend ? "bg-emerald-500 dark:bg-emerald-400" : "bg-muted-foreground/30",
        )}
      />
      <CandidateHistoryMenu personId={personId} displayName={name} />
      {locked ? (
        <span className="shrink-0 text-[10px] font-medium text-muted-foreground">Falta vincular</span>
      ) : null}
    </div>
  )
}

/** Cursor remoto con suavizado propio (rAF + lerp): fluido aunque la red
 *  llegue con throttle 50ms o jitter de slow-3G. La red solo fija el
 *  objetivo; cada frame se interpola ~0.25 hacia él y en gaps >150ms se
 *  extrapola el último vector para no congelar. Tras 4s sin señal el hook
 *  marca `fading` y acá se hace fade-out (nunca corte seco).
 *  Minimalista: flecha pequeña slate-800 con borde blanco + pastilla
 *  zinc-900/80 con acento sutil por usuario (nada de arcoíris).
 *  El ghost de arrastre ajeno vive DENTRO del cursor (hijo absoluto con
 *  offset 12,16): hereda la posición suavizada por rAF vía mutación directa
 *  del DOM, sin re-renders de React ni transición CSS que pelee con el rAF.
 *  El payload `client-dragging` (~80ms) solo aporta datos (nombre/validez);
 *  la POSICIÓN visual sale siempre del cursor suavizado del par. */
function SmoothRemoteCursor({
  xPct,
  yPct,
  name,
  accent,
  updatedAt,
  fading,
  ghostName,
  ghostInvalid,
}: {
  xPct: number
  yPct: number
  name: string
  accent: string
  updatedAt: number
  fading: boolean
  /** Nombre del candidato arrastrado por este par (ghost anclado al cursor). */
  ghostName?: string | null
  /** El ghost cae en día no permitido (borde fiel en rojo). */
  ghostInvalid?: boolean
}) {
  const nodeRef = useRef<HTMLSpanElement | null>(null)
  const targetRef = useRef({ x: xPct, y: yPct })
  const posRef = useRef({ x: xPct, y: yPct })
  const velRef = useRef({ x: 0, y: 0 })
  const lastSeenRef = useRef(updatedAt)
  const prevPropRef = useRef({ x: xPct, y: yPct, t: 0 })

  useEffect(() => {
    const now = performance.now()
    const prev = prevPropRef.current
    if (prev.t !== 0) {
      const dt = Math.max(1, now - prev.t)
      const rawVx = (xPct - prev.x) / dt
      const rawVy = (yPct - prev.y) / dt
      const speed = Math.hypot(rawVx, rawVy)
      const scale = speed > 0.6 ? 0.6 / speed : 1
      velRef.current = { x: rawVx * scale, y: rawVy * scale }
    }
    targetRef.current = { x: xPct, y: yPct }
    prevPropRef.current = { x: xPct, y: yPct, t: now }
    lastSeenRef.current = updatedAt
  }, [xPct, yPct, updatedAt])

  useEffect(() => {
    let raf = 0
    let last = performance.now()
    const tick = (now: number) => {
      const dtMs = Math.min(64, Math.max(1, now - last))
      last = now
      const pos = posRef.current
      const target = targetRef.current
      // Lerp ~0.25 por frame a 60fps, independiente del frame-rate.
      const factor = 1 - Math.pow(1 - 0.25, dtMs / 16.7)
      pos.x += (target.x - pos.x) * factor
      pos.y += (target.y - pos.y) * factor
      // Gap de red: se extrapola el último vector (con decaimiento) para
      // no congelar; al volver la señal el lerp reconverge solo.
      // Clamp al tablero: nunca se escapa de la pantalla.
      const gap = Date.now() - lastSeenRef.current
      if (gap > 150 && gap < 4000) {
        pos.x = Math.max(-5, Math.min(105, pos.x + velRef.current.x * dtMs * 0.6))
        pos.y = Math.max(-5, Math.min(105, pos.y + velRef.current.y * dtMs * 0.6))
        velRef.current.x *= 0.98
        velRef.current.y *= 0.98
      }
      const node = nodeRef.current
      if (node) {
        node.style.left = `${pos.x}%`
        node.style.top = `${pos.y}%`
      }
      raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [])

  return (
    <span
      ref={nodeRef}
      aria-hidden
      className={cn(
        "pointer-events-none absolute z-30 transition-opacity duration-300",
        fading && "opacity-0",
      )}
      style={{ left: `${xPct}%`, top: `${yPct}%` }}
    >
      <svg width="14" height="14" viewBox="0 0 18 18" className="-translate-x-px -translate-y-px drop-shadow-sm">
        <path
          d="M2 1.5 2 13.2 5.8 10.1 8 14.5 10.2 13.4 8 9.1 12 9.1Z"
          fill="#1e293b"
          stroke="#fff"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <span className="mt-0.5 ml-3 inline-flex max-w-28 items-center gap-1 rounded-md bg-zinc-900/80 px-1.5 py-0.5 text-[11px] font-medium text-white shadow">
        <span aria-hidden className="size-1.5 shrink-0 rounded-full" style={{ backgroundColor: accent }} />
        <span className="truncate">{name}</span>
      </span>
      {ghostName ? (
        <span className="absolute top-4 left-3 block max-w-56">
          <span
            className={cn(
              "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border bg-background px-4 py-2 text-[15px] leading-5 text-foreground shadow-md dark:border-zinc-800",
              ghostInvalid === true ? "border-destructive/60 text-destructive" : "border-zinc-200",
            )}
          >
            <span className="min-w-0 flex-1 truncate">{ghostName}</span>
          </span>
        </span>
      ) : null}
    </span>
  )
}

/** Occupied lineup cell — sortable across days/rows.
 *  Visual: full name only (no initials avatar, no Ambos/Supervisor badges).
 *  Supervisors marked "de guardia" render with a light-blue background
 *  (migration 060) + a shield toggle. Grouping data stays in props for DnD
 *  but renders nothing. */
function AssignedRow({
  id,
  personKey,
  name,
  workedLastWeekend,
  isSupervisor,
  isOnDuty,
  onToggleOnDuty,
  onRemove,
  pulsing,
  remoteOver,
  remoteInvalid,
}: {
  id: string
  personKey: string
  name: string
  workedLastWeekend: boolean
  bothDays?: boolean
  isSupervisor?: boolean
  isOnDuty?: boolean
  onToggleOnDuty?: () => void
  onRemove: () => void
  /** Resaltado breve del fantasma de arrastre ajeno (pulso esmeralda 1s). */
  pulsing?: boolean
  /** El par tiene su ghost sobre esta celda (espejo de arrastre ajeno). */
  remoteOver?: boolean
  /** El ghost remoto cae en día no permitido (espejo inválido). */
  remoteInvalid?: boolean
}) {
  const locked = !isLinkedKey(personKey)
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id,
    disabled: locked,
  })
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
        transition,
      }}
      className={cn(
        "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border-0 bg-background px-4 py-2 text-[15px] leading-5 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_20px_-10px_rgb(0_0_0/0.18)]",
        isOnDuty && "bg-sky-100 hover:bg-sky-200/70 dark:bg-sky-950/50",
        locked ? "opacity-55" : !isOnDuty && "hover:bg-muted/50",
        isDragging && "z-10 opacity-90 shadow-md",
        pulsing && "animate-pulse ring-2 ring-emerald-400/80",
        remoteOver && !remoteInvalid && "ring-2 ring-zinc-400/70",
        remoteOver && remoteInvalid && "ring-2 ring-destructive/70",
      )}
    >
      <button
        type="button"
        aria-label={`Arrastrar a ${name}`}
        title={locked ? "Vinculá a esta persona antes de mover" : `Arrastrar a ${name}`}
        disabled={locked}
        {...attributes}
        {...listeners}
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded",
          locked ? "cursor-not-allowed text-muted-foreground/40" : "cursor-grab touch-none text-muted-foreground/70 hover:text-foreground active:cursor-grabbing",
        )}
      >
        <GripVertical aria-hidden className="size-4" />
      </button>
      <span className="min-w-0 flex-1 truncate" title={name}>{name}</span>
      {isSupervisor && onToggleOnDuty ? (
        <button
          type="button"
          draggable={false}
          data-no-dnd="true"
          onPointerDown={(event) => event.stopPropagation()}
          onTouchStart={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => event.stopPropagation()}
          onClick={(event) => {
            event.stopPropagation()
            onToggleOnDuty()
          }}
          aria-pressed={isOnDuty === true}
          aria-label={isOnDuty ? `Quitar de guardia a ${name}` : `Marcar de guardia a ${name}`}
          title={isOnDuty ? `De guardia — clic para quitar (${name})` : `Marcar de guardia (${name})`}
          className={cn(
            "flex size-7 shrink-0 items-center justify-center rounded",
            isOnDuty
              ? "text-sky-700 hover:bg-sky-200 dark:text-sky-300"
              : "text-muted-foreground/70 hover:bg-muted hover:text-foreground",
          )}
        >
          <ShieldCheck aria-hidden className="size-4" />
        </button>
      ) : null}
      <span
        aria-label={workedLastWeekend ? "Trabajó el fin de semana pasado" : "No trabajó el fin de semana pasado"}
        title={workedLastWeekend ? "Trabajó el fin de semana pasado" : "No trabajó el fin de semana pasado"}
        className={cn(
          "size-2 shrink-0 rounded-full",
          workedLastWeekend ? "bg-emerald-500 dark:bg-emerald-400" : "bg-muted-foreground/30",
        )}
      />
      <CandidateHistoryMenu
        personId={isLinkedKey(personKey) ? personKey.slice(2) : null}
        displayName={name}
      />
      <button
        type="button"
        draggable={false}
        data-no-dnd="true"
        onPointerDown={(event) => event.stopPropagation()}
        onTouchStart={(event) => event.stopPropagation()}
        onMouseDown={(event) => event.stopPropagation()}
        onKeyDown={(event) => event.stopPropagation()}
        onClick={(event) => {
          event.stopPropagation()
          onRemove()
        }}
        aria-label={`Quitar a ${name}`}
        title={`Quitar a ${name}`}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-sm text-muted-foreground hover:bg-muted hover:text-destructive"
      >
        ×
      </button>
    </div>
  )
}

/** Empty lineup cell — droppable target for pool chips and assigned cells.
 *  Invalid days never show a valid highlight: hovering them renders a muted
 *  invalid state and the drop bounces in onDragEnd. */
function EmptyCell({
  dropId,
  highlight,
  invalid,
  remoteOver,
  remoteInvalid,
}: {
  dropId: string
  highlight: boolean
  /** Día no permitido para el arrastre actual (sin highlight válido). */
  invalid?: boolean
  /** El par tiene su ghost sobre esta celda (espejo de arrastre ajeno). */
  remoteOver?: boolean
  /** El ghost remoto cae en día no permitido. */
  remoteInvalid?: boolean
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dropId })
  const showValid = highlight || (isOver && !invalid)
  const showLocalInvalid = isOver && invalid === true
  const showRemoteInvalid = remoteOver === true && remoteInvalid === true
  const showRemote = remoteOver === true && !showRemoteInvalid
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border-0 bg-muted/40 px-4 py-2 text-sm shadow-[0_1px_2px_rgb(0_0_0/0.05),0_8px_20px_-12px_rgb(0_0_0/0.15)] transition-colors",
        showValid
          ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
          : showLocalInvalid || showRemoteInvalid
            ? "bg-destructive/10 text-destructive ring-1 ring-destructive/40"
            : showRemote
              ? "bg-zinc-500/10 text-foreground ring-1 ring-zinc-400/60"
              : "text-muted-foreground",
      )}
    >
      <GripVertical aria-hidden className="size-4 shrink-0 opacity-40" />
      <span className="min-w-0 flex-1 truncate font-medium">
        {showValid ? "Soltá acá" : showLocalInvalid || showRemoteInvalid ? "No disponible" : "Sin asignar"}
      </span>
    </div>
  )
}

/** Synchronized weekend grid: one row = Saturday cell + Sunday cell, same
 * height, real gap, no vertical divider, no outer card. Same person both
 * days shares the row. Headers are plain text. */
function WeekendGrid({
  saturdayDate,
  sundayDate,
  saturdayWeekday,
  saturdayLabel,
  sundayWeekday,
  sundayLabel,
  rows,
  quotaSab,
  quotaDom,
  candidatesById,
  highlightSab,
  highlightDom,
  onRemoveCell,
  isOnDuty,
  onToggleOnDuty,
  pulseKeys,
  remoteOverId,
  remoteOverInvalid,
}: {
  saturdayDate: string
  sundayDate: string
  saturdayWeekday: string
  saturdayLabel: string
  sundayWeekday: string
  sundayLabel: string
  rows: LineupRow[]
  quotaSab: number
  quotaDom: number
  candidatesById: Map<string, GuaridasCandidate>
  highlightSab: "idle" | "valid" | "invalid"
  highlightDom: "idle" | "valid" | "invalid"
  onRemoveCell: (date: string, key: string) => void
  isOnDuty: (date: string, key: string) => boolean
  onToggleOnDuty: (date: string, key: string) => void
  /** Claves con pulso del fantasma de arrastre ajeno (se limpia en 1s). */
  pulseKeys?: Set<string>
  /** Id del droppable donde el par tiene su ghost (espejo de arrastre ajeno). */
  remoteOverId?: string | null
  /** El ghost remoto cae en día no permitido (espejo inválido). */
  remoteOverInvalid?: boolean
}) {
  const sabCount = rows.filter((row) => row.sab !== null).length
  const domCount = rows.filter((row) => row.dom !== null).length
  const sabFull = sabCount >= quotaSab
  const domFull = domCount >= quotaDom
  const sabActive = highlightSab !== "idle"
  const domActive = highlightDom !== "idle"
  const sabSortable = useMemo(
    () => rows.flatMap((row) => (row.sab ? [slotDragId(saturdayDate, row.sab)] : [])),
    [rows, saturdayDate],
  )
  const domSortable = useMemo(
    () => rows.flatMap((row) => (row.dom ? [slotDragId(sundayDate, row.dom)] : [])),
    [rows, sundayDate],
  )
  const allSortable = useMemo(() => [...sabSortable, ...domSortable], [sabSortable, domSortable])
  const { setNodeRef: setSabFooterRef, isOver: isSabFooterOver } = useDroppable({ id: columnDropId(saturdayDate) })
  const { setNodeRef: setDomFooterRef, isOver: isDomFooterOver } = useDroppable({ id: columnDropId(sundayDate) })
  function cellName(key: string): string {
    const candidate = candidatesById.get(key)
    if (candidate) return candidate.displayName
    return key.startsWith("p:") ? key.slice(2) : key.slice(2)
  }
  function renderCell(date: string, key: string | null, rowIndex: number, highlight: "idle" | "valid" | "invalid") {
    if (key) {
      const candidate = candidatesById.get(key)
      const slotId = slotDragId(date, key)
      const isRemoteOver = remoteOverId === slotId
      return (
        <AssignedRow
          id={slotId}
          personKey={key}
          name={cellName(key)}
          workedLastWeekend={candidate?.workedLastWeekend ?? false}
          bothDays={candidate?.choice === "both"}
          isSupervisor={candidate?.isSupervisor ?? false}
          isOnDuty={isOnDuty(date, key)}
          onToggleOnDuty={() => onToggleOnDuty(date, key)}
          onRemove={() => onRemoveCell(date, key)}
          pulsing={pulseKeys?.has(key) === true}
          remoteOver={isRemoteOver}
          remoteInvalid={isRemoteOver && remoteOverInvalid === true}
        />
      )
    }
    const cellId = cellDropId(date, rowIndex)
    const isCellRemoteOver = remoteOverId === cellId
    return (
      <EmptyCell
        dropId={cellId}
        highlight={highlight === "valid"}
        invalid={highlight === "invalid"}
        remoteOver={isCellRemoteOver}
        remoteInvalid={isCellRemoteOver && remoteOverInvalid === true}
      />
    )
  }
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-3">
      <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 px-1">
        <div
          className={cn(
            "flex min-w-0 items-baseline justify-between gap-2 transition-opacity",
            sabActive && highlightSab === "invalid" && "opacity-60",
          )}
        >
          <p className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight text-foreground capitalize">
            {saturdayWeekday} <span className="font-normal text-muted-foreground tabular-nums">· {saturdayLabel}</span>
          </p>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {sabCount}/{quotaSab}
          </span>
        </div>
        <div
          className={cn(
            "flex min-w-0 items-baseline justify-between gap-2 transition-opacity",
            domActive && highlightDom === "invalid" && "opacity-60",
          )}
        >
          <p className="min-w-0 flex-1 truncate text-sm font-semibold tracking-tight text-foreground capitalize">
            {sundayWeekday} <span className="font-normal text-muted-foreground tabular-nums">· {sundayLabel}</span>
          </p>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {domCount}/{quotaDom}
          </span>
        </div>
      </div>
      <SortableContext items={allSortable} strategy={verticalListSortingStrategy}>
          <div className="flex flex-1 flex-col gap-2">
            {rows.map((row, index) => (
              <div
                key={`lineup-row-${index}`}
                className="grid min-h-11 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4"
              >
                <div className="flex min-w-0 flex-col justify-center">
                  {renderCell(saturdayDate, row.sab, index, highlightSab)}
                </div>
                <div className="flex min-w-0 flex-col justify-center">
                  {renderCell(sundayDate, row.dom, index, highlightDom)}
                </div>
              </div>
            ))}
            <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 px-1">
              <div
                ref={setSabFooterRef}
                className={cn(
                  "py-1 text-center text-[11px] transition-colors",
                  isSabFooterOver && highlightSab !== "invalid"
                    ? "font-medium text-emerald-700 dark:text-emerald-300"
                    : isSabFooterOver && highlightSab === "invalid"
                      ? "font-medium text-destructive"
                      : remoteOverId === columnDropId(saturdayDate) && remoteOverInvalid === true
                        ? "font-medium text-destructive"
                        : remoteOverId === columnDropId(saturdayDate)
                          ? "font-medium text-zinc-500 dark:text-zinc-400"
                          : "text-muted-foreground",
                )}
              >
                {isSabFooterOver && highlightSab === "invalid"
                  ? "No disponible"
                  : isSabFooterOver
                    ? "Soltá para agregar fila"
                    : remoteOverId === columnDropId(saturdayDate) && remoteOverInvalid === true
                      ? "No disponible (remoto)"
                      : remoteOverId === columnDropId(saturdayDate)
                        ? "Soltará acá (remoto)"
                        : sabFull
                          ? "Cupo completo · se conserva el exceso"
                          : "Arrastrá acá para agregar fila"}
              </div>
              <div
                ref={setDomFooterRef}
                className={cn(
                  "py-1 text-center text-[11px] transition-colors",
                  isDomFooterOver && highlightDom !== "invalid"
                    ? "font-medium text-emerald-700 dark:text-emerald-300"
                    : isDomFooterOver && highlightDom === "invalid"
                      ? "font-medium text-destructive"
                      : remoteOverId === columnDropId(sundayDate) && remoteOverInvalid === true
                        ? "font-medium text-destructive"
                        : remoteOverId === columnDropId(sundayDate)
                          ? "font-medium text-zinc-500 dark:text-zinc-400"
                          : "text-muted-foreground",
                )}
              >
                {isDomFooterOver && highlightDom === "invalid"
                  ? "No disponible"
                  : isDomFooterOver
                    ? "Soltá para agregar fila"
                    : remoteOverId === columnDropId(sundayDate) && remoteOverInvalid === true
                      ? "No disponible (remoto)"
                      : remoteOverId === columnDropId(sundayDate)
                        ? "Soltará acá (remoto)"
                        : domFull
                          ? "Cupo completo · se conserva el exceso"
                          : "Arrastrá acá para agregar fila"}
              </div>
            </div>
          </div>
      </SortableContext>
    </div>
  )
}

/** Right-side pool panel: search + aligned Sábado | Domingo grid + return drop zone.
 *  Same person both days shares the SAME row (both cells filled); empty cells
 *  render "–" floating. Supervisors are integrated into the grid, draggable,
 *  with no visible badge. Headers are plain text, no outer card. */
function PoolPanel({
  query,
  onQueryChange,
  poolRows,
  sabCount,
  domCount,
  otherGroup,
  highlightReturn,
  remoteOverReturn,
}: {
  query: string
  onQueryChange: (value: string) => void
  poolRows: PoolRow[]
  sabCount: number
  domCount: number
  otherGroup: GuaridasCandidate[]
  highlightReturn: boolean
  /** El par tiene su ghost sobre la zona de retorno (espejo de arrastre ajeno). */
  remoteOverReturn?: boolean
}) {
  const { setNodeRef, isOver } = useDroppable({ id: DROP_POOL })
  function renderPoolCell(candidate: GuaridasCandidate | null, cell: "sab" | "dom") {
    if (!candidate) {
      return (
        <div
          aria-hidden
          className="flex min-h-9 min-w-0 items-center justify-center overflow-hidden rounded-lg border-0 bg-muted/40 text-sm text-muted-foreground/60 shadow-[0_1px_2px_rgb(0_0_0/0.05),0_8px_20px_-12px_rgb(0_0_0/0.15)]"
        >
          –
        </div>
      )
    }
    const key = keyForCandidate(candidate)
    return (
      <PoolChip
        dragId={poolDragId(key, cell)}
        name={candidate.displayName}
        personId={candidate.personId}
        workedLastWeekend={candidate.workedLastWeekend}
        locked={candidate.personId === null}
      />
    )
  }
  return (
    <div ref={setNodeRef} className="flex min-w-0 flex-col gap-3">
      <div className="mb-1 flex min-w-0 items-center justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">Candidatos</p>
        {highlightReturn ? (
          <Badge variant={isOver ? "default" : "outline"} className="shrink-0">
            {isOver ? "Soltá para quitar" : "Arrastrá acá para quitar"}
          </Badge>
        ) : remoteOverReturn ? (
          <Badge variant="outline" className="shrink-0">
            Soltará acá (remoto)
          </Badge>
        ) : null}
      </div>
      <div className="relative">
        <Search aria-hidden className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
        <Input
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Buscar candidato…"
          aria-label="Buscar candidatos por nombre"
          className="h-8 pl-8"
        />
      </div>
      <div className="flex min-w-0 flex-col gap-2">
        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 px-1">
          <div className="flex min-w-0 items-baseline justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">Sábado</p>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{sabCount}</span>
          </div>
          <div className="flex min-w-0 items-baseline justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">Domingo</p>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">{domCount}</span>
          </div>
        </div>
        {poolRows.length === 0 ? (
          <p className="px-1 py-4 text-center text-xs text-muted-foreground">
            Sin candidatos para mostrar.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {poolRows.map((row, index) => (
              <li
                key={`pool-row-${row.sab?.slackUserId ?? "empty"}-${row.dom?.slackUserId ?? "empty"}-${index}`}
                className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4"
              >
                <div className="flex min-w-0 flex-col justify-center">
                  {renderPoolCell(row.sab, "sab")}
                </div>
                <div className="flex min-w-0 flex-col justify-center">
                  {renderPoolCell(row.dom, "dom")}
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {otherGroup.length > 0 || query.trim() !== "" ? (
        <section aria-label="Otros">
          <p className="mb-2 flex items-baseline justify-between text-xs font-semibold text-foreground">
            <span>Otros</span>
            <span className="font-normal text-muted-foreground tabular-nums">{otherGroup.length}</span>
          </p>
          {otherGroup.length === 0 ? (
            <p className="px-1 py-2 text-xs text-muted-foreground">
              Ningún otro candidato coincide.
            </p>
          ) : (
            <ul className="flex flex-col gap-2">
              {otherGroup.map((candidate) => (
                <li
                  key={candidate.slackUserId}
                  className="flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border-0 bg-background px-4 py-2 text-[15px] leading-5 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_20px_-10px_rgb(0_0_0/0.18)]"
                >
                  <span className="min-w-0 flex-1 break-words whitespace-normal line-clamp-2 leading-tight" title={candidate.displayName}>{candidate.displayName}</span>
                  <span
                    aria-label={candidate.workedLastWeekend ? "Trabajó el fin de semana pasado" : "No trabajó el fin de semana pasado"}
                    title={candidate.workedLastWeekend ? "Trabajó el fin de semana pasado" : "No trabajó el fin de semana pasado"}
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      candidate.workedLastWeekend ? "bg-emerald-500 dark:bg-emerald-400" : "bg-muted-foreground/30",
                    )}
                  />
                  <CandidateHistoryMenu personId={candidate.personId} displayName={candidate.displayName} />
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  )
}

/** Static placeholder rendered on the server and before hydration completes.
 *  Contains zero dnd-kit hooks (no DndContext/useDraggable/useDroppable), so
 *  the server HTML never includes generated announcer ids like
 *  DndDescribedBy-2 vs DndDescribedBy-3. The interactive board mounts only
 *  after `mounted` becomes true on the client. Layout mirrors the board grid
 *  (floating rows, no cards) to avoid layout shift. */
function BoardDndFallback({ lineupRows, poolRows }: { lineupRows: number; poolRows: number }) {
  const lineupCount = Math.max(12, Math.min(lineupRows, 20))
  const poolCount = Math.max(4, Math.min(poolRows, 12))
  return (
    <div
      className="grid w-full max-w-none grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)]"
      aria-busy="true"
      aria-label="Cargando tablero"
    >
      <section aria-label="Armado" className="flex min-w-0 flex-col">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight text-foreground">Armado</h2>
        </div>
        <div className="flex flex-1 flex-col gap-2">
          {Array.from({ length: lineupCount }).map((_, index) => (
            <div key={`lineup-skeleton-${index}`} className="grid min-h-11 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4">
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
            </div>
          ))}
          <p className="px-1 py-2 text-center text-xs text-muted-foreground">Cargando tablero…</p>
        </div>
      </section>
      <aside aria-label="Candidatos" className="flex min-w-0 flex-col">
        <p className="truncate text-sm font-semibold text-foreground">Candidatos</p>
        <div className="flex flex-col gap-2">
          {Array.from({ length: poolCount }).map((_, index) => (
            <div key={`pool-skeleton-${index}`} className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4">
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
            </div>
          ))}
        </div>
      </aside>
    </div>
  )
}

export function GuaridasBoard(props: GuaridasBoardProps) {
  const router = useRouter()
  const { poll, candidates, viewer } = props
  const [pending, startTransition] = useTransition()
  const [quotaSab, setQuotaSab] = useState(props.quotas.saturday)
  const [quotaDom, setQuotaDom] = useState(props.quotas.sunday)
  const [rows, setRows] = useState<LineupRow[]>(() =>
    buildInitialRows(props.initialAssignments.saturday, props.initialAssignments.sunday, props.quotas.saturday, props.quotas.sunday),
  )
  const [dirty, setDirty] = useState(false)
  const [activeId, setActiveId] = useState<string | null>(null)
  const [poolQuery, setPoolQuery] = useState("")
  const [mounted, setMounted] = useState(false)
  const [exporting, setExporting] = useState(false)
  useEffect(() => {
    // Client-only DnD gate: avoids dnd-kit announcer id mismatch (SSR vs client).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true)
  }, [])
  const boardRef = useRef<HTMLDivElement | null>(null)
  const exportRef = useRef<HTMLDivElement | null>(null)
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  )
  const [manualChoice, setManualChoice] = useState("both")
  const [manualPersonId, setManualPersonId] = useState("")
  const [manualQuery, setManualQuery] = useState("")
  const [manualOpen, setManualOpen] = useState(false)

  const saturdayDate = props.dates.saturday
  const sundayDate = props.dates.sunday
  const saturdayHeading = formatDayHeading(saturdayDate)
  const sundayHeading = formatDayHeading(sundayDate)
  /** Supervisores de guardia por celda (`fecha|clave`) — migración 060.
   *  Vive en estado local para celdas aún sin guardar; el Guardar lo persiste
   *  (delete + insert con el flag) y el toggle lo persiste de inmediato
   *  cuando la fila ya existe. */
  const [onDutyKeys, setOnDutyKeys] = useState<Set<string>>(
    () =>
      new Set([
        ...(props.initialOnDuty?.saturday ?? []).map((key) => `${saturdayDate}|${key}`),
        ...(props.initialOnDuty?.sunday ?? []).map((key) => `${sundayDate}|${key}`),
      ]),
  )

  // Sala única en la VPS: selectedCelula queda solo para carga inicial
  // agregada (alta de candidatos, form de canal); no fragmenta el canal.
  const realtime = useGuardenRealtime({
    currentUserId: viewer.id,
    currentUserName: viewer.name,
    containerRef: boardRef,
  })

  const isDragging = activeId !== null
  /** Conflicto real celda-vs-celda: el remoto tocó las mismas personas que
   *  yo edité desde el baseline. Solo acá se muestra el banner "Aplicar";
   *  el resto se fusiona solo por celdas (vivo sin interrupciones). */
  const [pendingRemote, setPendingRemote] = useState<GuardDraft | null>(null)
  const [pendingMeta, setPendingMeta] = useState<{
    conflicts: string[]
    applied: number
    total: number
    version: number
  } | null>(null)
  /** Aviso transitorio "X de Y celdas aplicadas de [Nombre]". */
  const [mergeNotice, setMergeNotice] = useState<{
    applied: number
    total: number
    actorName: string
  } | null>(null)
  /** Baseline confirmado (último Guardar): el dirty booleano sigue para el
   *  botón, pero el vivo compara por celdas tocadas desde acá. */
  const baselineRef = useRef<{
    sab: Set<string>
    dom: Set<string>
    duty: Set<string>
  } | null>(null)
  /** Versión remota más alta ya aplicada/fusionada (avance monotónico). */
  const appliedVersionRef = useRef(0)
  /** Borrador persistido (Turso) ofrecido al montar con insignia. */
  const [initialDraftBanner, setInitialDraftBanner] = useState<WeekendDraftSnapshot | null>(
    () => props.initialDraft ?? null,
  )
  /** Borrador descartado localmente (no se vuelve a ofrecer en la sesión). */
  const dismissedDraftAtRef = useRef<string | null>(null)
  const draftPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastPersistedSigRef = useRef<string | null>(null)
  useEffect(() => {
    return () => {
      if (draftPersistTimerRef.current) clearTimeout(draftPersistTimerRef.current)
    }
  }, [])
  /** Pulso breve del fantasma de arrastre ajeno (claves que cambiaron). */
  const [pulseKeys, setPulseKeys] = useState<Set<string>>(new Set())
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => {
    return () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
    }
  }, [])
  /** Enciende el pulso esmeralda 1s sobre las celdas que movió el par. */
  function flashRemoteCells(changed: Set<string>) {
    if (changed.size === 0) return
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current)
    setPulseKeys(changed)
    pulseTimerRef.current = setTimeout(() => {
      pulseTimerRef.current = null
      setPulseKeys(new Set())
    }, 1000)
  }
  const applyingRemoteRef = useRef(false)
  const lastSentSigRef = useRef<string | null>(null)
  const lastAppliedSigRef = useRef<string | null>(null)
  const didInitDraftRef = useRef(false)

  const candidatesById = useMemo(() => {
    const map = new Map<string, GuaridasCandidate>()
    for (const candidate of candidates) {
      map.set(keyForCandidate(candidate), candidate)
    }
    return map
  }, [candidates])

  function onDutyId(date: string, key: string): string {
    return `${date}|${key}`
  }

  function isCellOnDuty(date: string, key: string): boolean {
    return onDutyKeys.has(onDutyId(date, key))
  }

  function isSupervisorKey(key: string): boolean {
    return candidatesById.get(key)?.isSupervisor === true
  }

  /** Toggle "de guardia" en una celda asignada — solo supervisores
   *  vinculados. Local hasta Guardar (cero escrituras automáticas): el
   *  Guardar lo persiste y el draft en vivo lo muestra al resto. */
  function handleToggleOnDuty(date: string, key: string) {
    const candidate = candidatesById.get(key)
    if (!candidate?.isSupervisor || !isLinkedKey(key)) {
      toast.error("Solo los supervisores se marcan de guardia")
      return
    }
    const id = onDutyId(date, key)
    const next = !onDutyKeys.has(id)
    setOnDutyKeys((current) => {
      const copy = new Set(current)
      if (next) copy.add(id)
      else copy.delete(id)
      return copy
    })
    setDirty(true)
  }

  const sabKeys = useMemo(
    () => rows.flatMap((row) => (row.sab ? [row.sab] : [])),
    [rows],
  )
  const domKeys = useMemo(
    () => rows.flatMap((row) => (row.dom ? [row.dom] : [])),
    [rows],
  )

  /** Día permitido según la encuesta real (day-guard compartido). */
  function isAllowedKey(key: string | null, date: string): boolean {
    if (key === null) return true
    const candidate = candidatesById.get(key)
    // Clave desconocida: sin datos para validar, se conserva.
    if (!candidate) return true
    return validDaysForCandidate(candidate, saturdayDate, sundayDate).includes(date)
  }

  /** Conjuntos remotos limpios (day-guard aplicado). */
  function cleanRemoteSets(draft: GuardDraft): {
    sab: Set<string>
    dom: Set<string>
    duty: Set<string>
  } {
    const sab = new Set(
      (Array.isArray(draft.sabKeys) ? draft.sabKeys : []).filter(
        (key): key is string => typeof key === "string" && isAllowedKey(key, saturdayDate),
      ),
    )
    const dom = new Set(
      (Array.isArray(draft.domKeys) ? draft.domKeys : []).filter(
        (key): key is string => typeof key === "string" && isAllowedKey(key, sundayDate),
      ),
    )
    const duty = new Set(
      (Array.isArray(draft.onDutyKeys) ? draft.onDutyKeys : []).filter(
        (key): key is string => typeof key === "string",
      ),
    )
    return { sab, dom, duty }
  }

  /** Baseline confirmado (último Guardar). Vive en ref para no re-renderizar;
   *  se actualiza con las props incluso con ediciones propias (el vivo
   *  compara contra el Guardar, no contra el boolean dirty). */
  function getBaseline(): { sab: Set<string>; dom: Set<string>; duty: Set<string> } {
    const current = baselineRef.current
    if (current) return current
    return {
      sab: new Set(props.initialAssignments.saturday),
      dom: new Set(props.initialAssignments.sunday),
      duty: new Set([
        ...(props.initialOnDuty?.saturday ?? []).map((key) => onDutyId(saturdayDate, key)),
        ...(props.initialOnDuty?.sunday ?? []).map((key) => onDutyId(sundayDate, key)),
      ]),
    }
  }

  /** Personas tocadas por un diff de conjuntos (para el banner de conflicto).
   *  Duty viene como `fecha|clave`: se recorta a la clave de persona. */
  function touchedPersons(args: {
    baseSab: Set<string>
    baseDom: Set<string>
    baseDuty: Set<string>
    nextSab: Set<string>
    nextDom: Set<string>
    nextDuty: Set<string>
  }): Set<string> {
    const out = new Set<string>()
    const collect = (base: Set<string>, next: Set<string>, isDuty: boolean) => {
      for (const key of next) {
        if (!base.has(key)) out.add(isDuty ? (key.split("|")[1] ?? key) : key)
      }
      for (const key of base) {
        if (!next.has(key)) out.add(isDuty ? (key.split("|")[1] ?? key) : key)
      }
    }
    collect(args.baseSab, args.nextSab, false)
    collect(args.baseDom, args.nextDom, false)
    collect(args.baseDuty, args.nextDuty, true)
    return out
  }

  /** Fusión por celda: aplica celdas remotas que el local no tocó desde el
   *  baseline y conserva las locales tocadas. Devuelve conteo aplicado/total
   *  y las personas en conflicto real (tocadas por ambos lados). */
  function mergeRemoteSets(args: {
    base: { sab: Set<string>; dom: Set<string>; duty: Set<string> }
    localSab: Set<string>
    localDom: Set<string>
    localDuty: Set<string>
    remoteSab: Set<string>
    remoteDom: Set<string>
    remoteDuty: Set<string>
  }): {
    mergedSab: Set<string>
    mergedDom: Set<string>
    mergedDuty: Set<string>
    applied: number
    total: number
    conflicts: string[]
  } {
    const { base, localSab, localDom, localDuty, remoteSab, remoteDom, remoteDuty } = args
    const localAddedSab = new Set([...localSab].filter((key) => !base.sab.has(key)))
    const localRemovedSab = new Set([...base.sab].filter((key) => !localSab.has(key)))
    const localAddedDom = new Set([...localDom].filter((key) => !base.dom.has(key)))
    const localRemovedDom = new Set([...base.dom].filter((key) => !localDom.has(key)))
    const localAddedDuty = new Set([...localDuty].filter((key) => !base.duty.has(key)))
    const localRemovedDuty = new Set([...base.duty].filter((key) => !localDuty.has(key)))
    const mergedSab = new Set(remoteSab)
    for (const key of localRemovedSab) mergedSab.delete(key)
    for (const key of localAddedSab) mergedSab.add(key)
    const mergedDom = new Set(remoteDom)
    for (const key of localRemovedDom) mergedDom.delete(key)
    for (const key of localAddedDom) mergedDom.add(key)
    const mergedDuty = new Set(remoteDuty)
    for (const key of localRemovedDuty) mergedDuty.delete(key)
    for (const key of localAddedDuty) mergedDuty.add(key)
    // Cambios remotos vs baseline: cuántos sobreviven en el fusionado.
    const remoteChanges: Array<{ present: boolean; key: string; day: "sab" | "dom" | "duty" }> = []
    for (const key of remoteSab) {
      if (!base.sab.has(key)) remoteChanges.push({ present: true, key, day: "sab" })
    }
    for (const key of base.sab) {
      if (!remoteSab.has(key)) remoteChanges.push({ present: false, key, day: "sab" })
    }
    for (const key of remoteDom) {
      if (!base.dom.has(key)) remoteChanges.push({ present: true, key, day: "dom" })
    }
    for (const key of base.dom) {
      if (!remoteDom.has(key)) remoteChanges.push({ present: false, key, day: "dom" })
    }
    for (const key of remoteDuty) {
      if (!base.duty.has(key)) remoteChanges.push({ present: true, key, day: "duty" })
    }
    for (const key of base.duty) {
      if (!remoteDuty.has(key)) remoteChanges.push({ present: false, key, day: "duty" })
    }
    let applied = 0
    for (const change of remoteChanges) {
      const merged = change.day === "sab" ? mergedSab : change.day === "dom" ? mergedDom : mergedDuty
      if (change.present ? merged.has(change.key) : !merged.has(change.key)) applied += 1
    }
    const localTouched = touchedPersons({
      baseSab: base.sab,
      baseDom: base.dom,
      baseDuty: base.duty,
      nextSab: localSab,
      nextDom: localDom,
      nextDuty: localDuty,
    })
    const remoteTouched = touchedPersons({
      baseSab: base.sab,
      baseDom: base.dom,
      baseDuty: base.duty,
      nextSab: remoteSab,
      nextDom: remoteDom,
      nextDuty: remoteDuty,
    })
    const conflicts = [...localTouched].filter((key) => remoteTouched.has(key)).sort()
    return {
      mergedSab,
      mergedDom,
      mergedDuty,
      applied,
      total: remoteChanges.length,
      conflicts,
    }
  }

  /** Aplica un draft remoto sin marcar dirty (no son ediciones propias)
   *  y sin re-broadcastear (guard anti-eco por firma). Resalta 1s las
   *  celdas que movió el par (fantasma de arrastre ajeno).
   *  Defensa de disponibilidad: ignora movimientos que violen el día
   *  anotado (solo sábado no entra en domingo y viceversa). */
  function applyDraft(draft: GuardDraft) {
    const cleanRows = (Array.isArray(draft.rows) ? draft.rows : []).map((row) => {
      const sab = typeof row?.sab === "string" ? row.sab : null
      const dom = typeof row?.dom === "string" ? row.dom : null
      return {
        sab: sab !== null && !isAllowedKey(sab, saturdayDate) ? null : sab,
        dom: dom !== null && !isAllowedKey(dom, sundayDate) ? null : dom,
      }
    })
    const nextDuty = new Set(
      (Array.isArray(draft.onDutyKeys) ? draft.onDutyKeys : []).filter(
        (key): key is string => typeof key === "string",
      ),
    )
    const nextRows =
      cleanRows.length > 0
        ? normalizeRows(cleanRows)
        : buildInitialRows(
            [...cleanRemoteSets(draft).sab],
            [...cleanRemoteSets(draft).dom],
            quotaSab,
            quotaDom,
          )
    flashRemoteCells(diffLineupKeys(rows, nextRows))
    applyingRemoteRef.current = true
    lastAppliedSigRef.current = draftSig(nextRows, nextDuty)
    appliedVersionRef.current = Math.max(appliedVersionRef.current, Number(draft.version) || 0)
    setRows(nextRows)
    setOnDutyKeys(nextDuty)
  }

  /** Aplica el fusionado por celdas (preserva day-guard y orden
   *  determinista): el vivo se ve sin pisar ediciones propias. */
  function applyMerged(args: {
    mergedSab: string[]
    mergedDom: string[]
    mergedDuty: Set<string>
    version: number
  }) {
    const allowedSab = args.mergedSab.filter((key) => isAllowedKey(key, saturdayDate)).sort()
    const allowedDom = args.mergedDom.filter((key) => isAllowedKey(key, sundayDate)).sort()
    const nextRows = buildInitialRows(allowedSab, allowedDom, quotaSab, quotaDom)
    flashRemoteCells(diffLineupKeys(rows, nextRows))
    applyingRemoteRef.current = true
    lastAppliedSigRef.current = draftSig(nextRows, args.mergedDuty)
    appliedVersionRef.current = Math.max(appliedVersionRef.current, Number(args.version) || 0)
    setRows(nextRows)
    setOnDutyKeys(new Set(args.mergedDuty))
  }

  function applyPendingRemote() {
    if (!pendingRemote) return
    // Forzar remoto: pisa el fusionado con el estado del par (el usuario lo
    // pidió desde el banner de conflicto real).
    applyDraft(pendingRemote)
    setPendingRemote(null)
    setPendingMeta(null)
    realtime.clearRemoteDraft()
  }

  /** Borrador persistido: lo aplica como fusión local (day-guard incluido)
   *  sin marcar como propio más allá del dirty ya existente. */
  function applyInitialDraft() {
    if (!initialDraftBanner) return
    const snapshot = initialDraftBanner
    const cleanRows = (Array.isArray(snapshot.rows) ? snapshot.rows : []).map((row) => {
      const sab = typeof row?.sab === "string" ? row.sab : null
      const dom = typeof row?.dom === "string" ? row.dom : null
      return {
        sab: sab !== null && !isAllowedKey(sab, saturdayDate) ? null : sab,
        dom: dom !== null && !isAllowedKey(dom, sundayDate) ? null : dom,
      }
    })
    const nextDuty = new Set(
      (Array.isArray(snapshot.onDutyKeys) ? snapshot.onDutyKeys : []).filter(
        (key): key is string => typeof key === "string",
      ),
    )
    const nextRows =
      cleanRows.length > 0
        ? normalizeRows(cleanRows)
        : buildInitialRows(
            (snapshot.sabKeys ?? []).filter((key) => isAllowedKey(key, saturdayDate)),
            (snapshot.domKeys ?? []).filter((key) => isAllowedKey(key, sundayDate)),
            quotaSab,
            quotaDom,
          )
    flashRemoteCells(diffLineupKeys(rows, nextRows))
    applyingRemoteRef.current = true
    lastAppliedSigRef.current = draftSig(nextRows, nextDuty)
    setRows(nextRows)
    setOnDutyKeys(nextDuty)
    setDirty(true)
    setInitialDraftBanner(null)
  }

  function dismissInitialDraft() {
    // Solo oculta en esta sesión: el borrador ajeno sigue en Turso para su
    // autor (no se borra lo de otro super). El próximo Guardar lo limpia.
    if (initialDraftBanner) dismissedDraftAtRef.current = initialDraftBanner.updatedAt
    setInitialDraftBanner(null)
  }

  // Edición local en vivo → draft efímero a la VPS (debounce 200ms en el
  // hook) + borrador persistido en Turso (debounce largo 3s, solo tabla
  // weekend_drafts: las asignaciones reales siguen solo con Guardar).
  // Incluye si sigo arrastrando para el fantasma ajeno ("X está moviendo…").
  useEffect(() => {
    const sig = draftSig(rows, onDutyKeys)
    if (!didInitDraftRef.current) {
      didInitDraftRef.current = true
      lastSentSigRef.current = sig
      lastPersistedSigRef.current = sig
      return
    }
    if (realtime.status !== "live") return
    if (applyingRemoteRef.current) {
      applyingRemoteRef.current = false
      return
    }
    if (sig === lastSentSigRef.current || sig === lastAppliedSigRef.current) return
    lastSentSigRef.current = sig
    lastAppliedSigRef.current = null
    realtime.broadcastDraft(sabKeys, domKeys, [...onDutyKeys], rows, isDragging)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, onDutyKeys, realtime.status, realtime.broadcastDraft])

  // Respaldo en Turso del borrador (sobrevive a la recarga): debounce 3s
  // sobre ediciones propias. No revalida ni refresca; al montar se ofrece
  // con "Borrador de X sin guardar". Se limpia con el Guardar.
  useEffect(() => {
    if (!dirty || isDragging) return
    const sig = draftSig(rows, onDutyKeys)
    if (sig === lastPersistedSigRef.current) return
    if (draftPersistTimerRef.current) clearTimeout(draftPersistTimerRef.current)
    draftPersistTimerRef.current = setTimeout(() => {
      draftPersistTimerRef.current = null
      lastPersistedSigRef.current = sig
      void (async () => {
        try {
          await saveWeekendDraftAction({
            weekendKey: `${saturdayDate}|${sundayDate}`,
            saturdayDate,
            sundayDate,
            sabKeys,
            domKeys,
            onDutyKeys: [...onDutyKeys],
            rows,
          })
        } catch {
          // Sin tabla/red el vivo efímero sigue funcionando.
        }
      })()
    }, 3000)
    return () => {
      if (draftPersistTimerRef.current) clearTimeout(draftPersistTimerRef.current)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rows, onDutyKeys, dirty, isDragging, saturdayDate, sundayDate])

  // Draft remoto con fusión por celda + avance monotónico:
  // - Anti-eco: ignora el propio actor (nunca vuelve como remoto).
  // - Versión: solo avanza (remote.version > aplicada y > pendiente).
  // - Arrastrando yo: encola para no romper el DnD activo.
  // - Limpio vs baseline: aplica directo ("Editando X en vivo").
  // - Con ediciones propias: fusiona (aplica lo no tocado, conserva lo
  //   local) y solo muestra banner ante conflicto real celda-vs-celda.
  const incomingDraft = realtime.remoteDraft
  useEffect(() => {
    if (!incomingDraft || realtime.status !== "live") return
    // Anti-eco: el propio broadcast nunca vuelve como remoto ni marca dirty.
    if (incomingDraft.actor === viewer.id) {
      realtime.clearRemoteDraft()
      return
    }
    const version = Number(incomingDraft.version) || 0
    if (version <= appliedVersionRef.current) {
      realtime.clearRemoteDraft()
      return
    }
    if (pendingRemote && version <= Number(pendingRemote.version || 0)) {
      realtime.clearRemoteDraft()
      return
    }
    if (isDragging) {
      // Sincroniza el socket externo (VPS) con el estado: encola sin pisar
      // el arrastre activo; al soltar converge solo.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setPendingRemote(incomingDraft)
      setPendingMeta(null)
      realtime.clearRemoteDraft()
      return
    }
    const base = getBaseline()
    const localSab = new Set(sabKeys)
    const localDom = new Set(domKeys)
    const localDuty = new Set(onDutyKeys)
    const localTouched = touchedPersons({
      baseSab: base.sab,
      baseDom: base.dom,
      baseDuty: base.duty,
      nextSab: localSab,
      nextDom: localDom,
      nextDuty: localDuty,
    })
    if (localTouched.size === 0) {
      applyDraft(incomingDraft)
      setPendingRemote(null)
      setPendingMeta(null)
      realtime.clearRemoteDraft()
      return
    }
    const remote = cleanRemoteSets(incomingDraft)
    const merged = mergeRemoteSets({
      base,
      localSab,
      localDom,
      localDuty,
      remoteSab: remote.sab,
      remoteDom: remote.dom,
      remoteDuty: remote.duty,
    })
    applyMerged({
      mergedSab: [...merged.mergedSab],
      mergedDom: [...merged.mergedDom],
      mergedDuty: merged.mergedDuty,
      version,
    })
    setMergeNotice({
      applied: merged.applied,
      total: merged.total,
      actorName: incomingDraft.actorName,
    })
    if (merged.conflicts.length > 0) {
      // Conflicto real: se fusionó lo no tocado; el banner ofrece forzar.
      setPendingRemote(incomingDraft)
      setPendingMeta({
        conflicts: merged.conflicts,
        applied: merged.applied,
        total: merged.total,
        version,
      })
    } else {
      setPendingRemote((current) =>
        current && version <= Number(current.version || 0) ? current : null,
      )
      setPendingMeta(null)
    }
    realtime.clearRemoteDraft()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingDraft, realtime.status, isDragging, sabKeys, domKeys, onDutyKeys])

  // Terminó el drag: el pendiente de arrastre converge solo con fusión
  // (nunca pisa ediciones propias: si hay toques locales, fusiona).
  useEffect(() => {
    if (isDragging || !pendingRemote || pendingMeta) return
    const base = getBaseline()
    const localSab = new Set(sabKeys)
    const localDom = new Set(domKeys)
    const localDuty = new Set(onDutyKeys)
    const localTouched = touchedPersons({
      baseSab: base.sab,
      baseDom: base.dom,
      baseDuty: base.duty,
      nextSab: localSab,
      nextDom: localDom,
      nextDuty: localDuty,
    })
    if (localTouched.size === 0) {
      // Sincroniza el socket externo (VPS) con el estado al soltar.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      applyDraft(pendingRemote)
      setPendingRemote(null)
      realtime.clearRemoteDraft()
      return
    }
    const remote = cleanRemoteSets(pendingRemote)
    const merged = mergeRemoteSets({
      base,
      localSab,
      localDom,
      localDuty,
      remoteSab: remote.sab,
      remoteDom: remote.dom,
      remoteDuty: remote.duty,
    })
    applyMerged({
      mergedSab: [...merged.mergedSab],
      mergedDom: [...merged.mergedDom],
      mergedDuty: merged.mergedDuty,
      version: Number(pendingRemote.version) || 0,
    })
    setMergeNotice({
      applied: merged.applied,
      total: merged.total,
      actorName: pendingRemote.actorName,
    })
    if (merged.conflicts.length > 0) {
      setPendingMeta({
        conflicts: merged.conflicts,
        applied: merged.applied,
        total: merged.total,
        version: Number(pendingRemote.version) || 0,
      })
    } else {
      setPendingRemote(null)
      setPendingMeta(null)
    }
    realtime.clearRemoteDraft()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isDragging, pendingRemote, pendingMeta, sabKeys, domKeys, onDutyKeys])

  // Baseline confirmado: sigue al último Guardar (props) incluso con
  // ediciones propias. El vivo compara celdas contra esto, no contra dirty.
  useEffect(() => {
    baselineRef.current = {
      sab: new Set(props.initialAssignments.saturday),
      dom: new Set(props.initialAssignments.sunday),
      duty: new Set([
        ...(props.initialOnDuty?.saturday ?? []).map((key) => onDutyId(saturdayDate, key)),
        ...(props.initialOnDuty?.sunday ?? []).map((key) => onDutyId(sundayDate, key)),
      ]),
    };
  }, [props.initialAssignments, props.initialOnDuty, saturdayDate, sundayDate]);

  // Aviso transitorio de fusión: se limpia solo (nunca banner permanente).
  useEffect(() => {
    if (!mergeNotice) return
    const timer = setTimeout(() => setMergeNotice(null), 6000)
    return () => clearTimeout(timer)
  }, [mergeNotice])

  // Otro supervisor guardó (ya persistido): avanza la versión monotónica,
  // limpia el pendiente si la base lo cubre, avisa y refresca una sola vez.
  // Todos convergen al Guardar: el borrador efímero se vuelve innecesario.
  const incomingSaved = realtime.remoteSaved
  useEffect(() => {
    if (!incomingSaved) return
    if (incomingSaved.by === viewer.id) {
      realtime.clearRemoteSaved()
      return
    }
    realtime.clearRemoteSaved()
    appliedVersionRef.current = Math.max(appliedVersionRef.current, Number(incomingSaved.version) || 0)
    // Sincroniza el aviso externo de Guardar con el estado local.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPendingRemote((current) =>
      current && current.version <= incomingSaved.version ? null : current,
    )
    setPendingMeta((current) =>
      current && current.version <= incomingSaved.version ? null : current,
    )
    setMergeNotice(null)
    toast.success(`${incomingSaved.byName} guardó el armado — tablero actualizado`)
    router.refresh()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingSaved])

  // Insignia del borrador persistido: sigue a las props salvo descarte local
  // en la sesión. Tras un Guardar ajeno el refresh trae null y se oculta.
  useEffect(() => {
    const snapshot = props.initialDraft ?? null
    if (!snapshot) {
      // Sincroniza la insignia externa (Turso) con el estado local.
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setInitialDraftBanner(null)
      return
    }
    if (dismissedDraftAtRef.current === snapshot.updatedAt) return
    setInitialDraftBanner((current) =>
      current && current.updatedAt === snapshot.updatedAt ? current : snapshot,
    )
  }, [props.initialDraft])

  // Converge con el servidor cuando estoy limpio por celdas (no por dirty
  // booleano): un cambio de cupo propio no bloquea el vivo de asignaciones.
  // Si otro guardó contenido distinto al mío, reconstruyo desde las props
  // frescas (sin pisar toques locales ni drags activos). Solo por conjuntos.
  useEffect(() => {
    if (isDragging) return
    const base = getBaseline()
    const localTouched = touchedPersons({
      baseSab: base.sab,
      baseDom: base.dom,
      baseDuty: base.duty,
      nextSab: new Set(sabKeys),
      nextDom: new Set(domKeys),
      nextDuty: new Set(onDutyKeys),
    })
    // Con toques locales de asignación no se pisa: el vivo ya fusionó.
    // Sin toques (solo cupo u otro ajuste no asignado) sí se converge.
    if (localTouched.size > 0) return
    const nextRows = buildInitialRows(
      props.initialAssignments.saturday,
      props.initialAssignments.sunday,
      props.quotas.saturday,
      props.quotas.sunday,
    )
    const nextDuty = new Set([
      ...props.initialOnDuty.saturday.map((key) => onDutyId(saturdayDate, key)),
      ...props.initialOnDuty.sunday.map((key) => onDutyId(sundayDate, key)),
    ])
    if (draftSetSig(nextRows, nextDuty) === draftSetSig(rows, onDutyKeys)) return
    applyingRemoteRef.current = true
    lastAppliedSigRef.current = draftSig(nextRows, nextDuty)
    // Sincroniza las props frescas del servidor (tras refresh) con el estado.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setRows(nextRows)
    setOnDutyKeys(nextDuty)
    setQuotaSab(props.quotas.saturday)
    setQuotaDom(props.quotas.sunday)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.initialAssignments, props.initialOnDuty, props.quotas, isDragging, sabKeys, domKeys, onDutyKeys])

  const unlinked = candidates.filter((candidate) => candidate.personId === null)
  const [linkChoice, setLinkChoice] = useState<Record<string, string>>({})

  const normalizedPoolQuery = poolQuery.trim().toLowerCase()
  function matchesPoolQuery(candidate: GuaridasCandidate): boolean {
    if (normalizedPoolQuery === "") return true
    return (
      candidate.displayName.toLowerCase().includes(normalizedPoolQuery) ||
      candidate.slackUserId.toLowerCase().includes(normalizedPoolQuery)
    )
  }
  const { poolRows, poolSabCount, poolDomCount, otherGroup } = useMemo(() => {
    const sabAssignedSet = new Set(sabKeys)
    const domAssignedSet = new Set(domKeys)
    const filtered = candidates.filter(matchesPoolQuery)
    const both: GuaridasCandidate[] = []
    const sabOnly: GuaridasCandidate[] = []
    const domOnly: GuaridasCandidate[] = []
    const others: GuaridasCandidate[] = []
    for (const candidate of filtered) {
      const presence = poolPresence(candidate)
      if (!presence.sab && !presence.dom) {
        others.push(candidate)
        continue
      }
      const key = keyForCandidate(candidate)
      const sabAvailable = presence.sab && !sabAssignedSet.has(key)
      const domAvailable = presence.dom && !domAssignedSet.has(key)
      if (sabAvailable && domAvailable) both.push(candidate)
      else if (sabAvailable) sabOnly.push(candidate)
      else if (domAvailable) domOnly.push(candidate)
      // Sin día disponible queda fuera del pool (ya asignado ese día).
    }
    const rows: PoolRow[] = []
    for (const candidate of both) rows.push({ sab: candidate, dom: candidate })
    const tail = Math.max(sabOnly.length, domOnly.length)
    for (let i = 0; i < tail; i++) {
      rows.push({ sab: sabOnly[i] ?? null, dom: domOnly[i] ?? null })
    }
    return {
      poolRows: rows,
      poolSabCount: both.length + sabOnly.length,
      poolDomCount: both.length + domOnly.length,
      otherGroup: others,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidates, normalizedPoolQuery, sabKeys, domKeys])

  const activeParsed = activeId ? parseDragId(activeId) : null
  const activeCandidate = activeParsed ? candidatesById.get(activeParsed.key) ?? null : null
  /** Días válidos según el día anotado real: pool y celda respetan la
   *  disponibilidad (sábado solo no entra en domingo y viceversa). */
  function validDaysForKey(key: string): string[] {
    return validDaysForCandidate(candidatesById.get(key), saturdayDate, sundayDate)
  }
  const activeValidDays: string[] = activeParsed ? validDaysForKey(activeParsed.key) : []
  const draggingAssigned = activeParsed?.kind === "slot"

  function cellOf(date: string, row: LineupRow): string | null {
    return date === saturdayDate ? row.sab : row.dom
  }

  function withCell(date: string, row: LineupRow, value: string | null): LineupRow {
    return date === saturdayDate ? { ...row, sab: value } : { ...row, dom: value }
  }

  function findRowForSlot(date: string, key: string): number {
    return rows.findIndex((row) => cellOf(date, row) === key)
  }

  function normalizeRows(next: LineupRow[]): LineupRow[] {
    const trimmed = [...next]
    const minRows = Math.max(quotaSab, quotaDom, 20)
    while (trimmed.length > minRows + 1) {
      const last = trimmed[trimmed.length - 1]
      const secondLast = trimmed[trimmed.length - 2]
      if (last.sab === null && last.dom === null && secondLast.sab === null && secondLast.dom === null) {
        trimmed.pop()
      } else {
        break
      }
    }
    while (trimmed.length < minRows) trimmed.push({ sab: null, dom: null })
    const hasEmptySab = trimmed.some((row) => row.sab === null)
    const hasEmptyDom = trimmed.some((row) => row.dom === null)
    if (!hasEmptySab || !hasEmptyDom) trimmed.push({ sab: null, dom: null })
    return trimmed
  }

  function removeFromAll(key: string) {
    setRows((current) =>
      normalizeRows(
        current.map((row) => ({
          sab: row.sab === key ? null : row.sab,
          dom: row.dom === key ? null : row.dom,
        })),
      ),
    )
  }

  function handleDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id))
    if (realtime.status !== "live") return
    realtime.setDragging(true)
    // Detalle inicial inmediato (leading): el ghost aparece con el nombre
    // del candidato en los pares sin esperar el primer over.
    realtime.broadcastDragMove(buildDragDetail(String(event.active.id), null))
  }

  function handleDragOver(event: DragOverEvent) {
    if (realtime.status !== "live") return
    const activeRaw = String(event.active.id)
    if (!parseDragId(activeRaw)) return
    const overRaw = event.over?.id ? String(event.over.id) : null
    realtime.broadcastDragMove(buildDragDetail(activeRaw, overRaw))
  }

  /** Detalle del arrastre local para el espejo remoto: qué candidato se
   *  mueve, desde dónde y sobre qué celda está (throttle ~80ms en el hook).
   *  Solo informativo para pares: nunca toca el DnD local. */
  function buildDragDetail(activeRaw: string, overRaw: string | null) {
    const active = parseDragId(activeRaw)
    const personKey = active?.kind === "pool" ? active.key : active?.kind === "slot" ? active.key : ""
    const personName = personKey ? (candidatesById.get(personKey)?.displayName ?? personKey) : null
    const from = active?.kind === "pool" ? "pool" : active?.kind === "slot" ? active.date : null
    const over = overRaw ? parseOverId(overRaw) : null
    return {
      personId: personKey || null,
      personName,
      from,
      overId: over ? overRaw : null,
      overKind: over
        ? over.kind === "cell"
          ? ("cell" as const)
          : over.kind === "column"
            ? ("column" as const)
            : over.kind === "slot"
              ? ("slot" as const)
              : ("pool" as const)
        : null,
      overDate:
        over?.kind === "cell" || over?.kind === "column" || over?.kind === "slot" ? over.date : null,
      overIndex: over?.kind === "cell" ? over.index : null,
    }
  }

  function handleDragCancel() {
    setActiveId(null)
    // setDragging(false) cancela el detalle throttled pendiente y avisa el
    // fin de inmediato: el ghost remoto desaparece sin rebotes.
    if (realtime.status === "live") realtime.setDragging(false)
  }

  function handleDragEnd(event: DragEndEvent) {
    const activeRaw = String(event.active.id)
    const overRaw = event.over?.id ? String(event.over.id) : null
    setActiveId(null)
    if (realtime.status === "live") {
      // El ghost remoto debe desaparecer al soltar: entra el pulso + draft
      // ya existente. setDragging(false) cancela el detalle throttled
      // pendiente y corta el espejo sin rebotes.
      realtime.setDragging(false)
    }
    if (!overRaw) return
    const active = parseDragId(activeRaw)
    if (!active) return
    const over = parseOverId(overRaw)
    if (!over) return
    const activeValid = validDaysForKey(active.key)
    function blocksDate(date: string): boolean {
      return !activeValid.includes(date)
    }
    function toastBlocked(): void {
      toast.error(availabilityMessage(activeValid, saturdayDate, sundayDate))
    }

    if (active.kind === "pool") {
      if (!isLinkedKey(active.key)) {
        toast.error("Vinculá a esta persona antes de asignar")
        return
      }
      if (over.kind === "pool") return
      if (over.kind === "column") {
        if (over.date !== saturdayDate && over.date !== sundayDate) return
        const already = rows.some((row) => cellOf(over.date, row) === active.key)
        if (already) return
        if (blocksDate(over.date)) {
          toastBlocked()
          return
        }
        setRows((current) => normalizeRows([...current, withCell(over.date, { sab: null, dom: null }, active.key)]))
        setDirty(true)
        return
      }
      if (over.kind === "cell") {
        if (over.date !== saturdayDate && over.date !== sundayDate) return
        if (over.index < 0 || over.index >= rows.length) return
        const already = rows.some((row) => cellOf(over.date, row) === active.key)
        if (already) return
        if (blocksDate(over.date)) {
          toastBlocked()
          return
        }
        const targetRow = rows[over.index]
        if (!targetRow) return
        if (cellOf(over.date, targetRow) !== null) return
        setRows((current) =>
          normalizeRows(current.map((row, index) => (index === over.index ? withCell(over.date, row, active.key) : row))),
        )
        setDirty(true)
        return
      }
      if (over.kind === "slot") {
        // Pool sobre celda ocupada: inserta una fila nueva antes para no desplazar la grilla.
        if (over.date !== saturdayDate && over.date !== sundayDate) return
        const already = rows.some((row) => cellOf(over.date, row) === active.key)
        if (already) return
        if (blocksDate(over.date)) {
          toastBlocked()
          return
        }
        const targetIndex = rows.findIndex((row) => cellOf(over.date, row) === over.key)
        if (targetIndex === -1) return
        setRows((current) => {
          const next = [...current]
          next.splice(targetIndex, 0, withCell(over.date, { sab: null, dom: null }, active.key))
          return normalizeRows(next)
        })
        setDirty(true)
        return
      }
      return
    }

    // Active is an assigned cell.
    if (over.kind === "pool") {
      removeFromAll(active.key)
      setDirty(true)
      return
    }
    const sourceIndex = findRowForSlot(active.date, active.key)
    if (sourceIndex === -1) return
    if (over.kind === "column") {
      if (over.date !== saturdayDate && over.date !== sundayDate) return
      if (over.date === active.date) {
        if (blocksDate(over.date)) {
          toastBlocked()
          return
        }
        // Soltado en el pie de la misma columna: mueve al final.
        setRows((current) => {
          const cleared = current.map((row, index) =>
            index === sourceIndex ? withCell(active.date, row, null) : row,
          )
          return normalizeRows([...cleared, withCell(over.date, { sab: null, dom: null }, active.key)])
        })
        setDirty(true)
        return
      }
      const duplicate = rows.some((row) => cellOf(over.date, row) === active.key)
      if (duplicate) {
        // Ya está en el día destino: solo libera la celda origen (parte el par).
        setRows((current) =>
          normalizeRows(current.map((row, index) => (index === sourceIndex ? withCell(active.date, row, null) : row))),
        )
        setDirty(true)
        return
      }
      if (blocksDate(over.date)) {
        toastBlocked()
        return
      }
      setRows((current) => {
        const cleared = current.map((row, index) =>
          index === sourceIndex ? withCell(active.date, row, null) : row,
        )
        return normalizeRows([...cleared, withCell(over.date, { sab: null, dom: null }, active.key)])
      })
      setDirty(true)
      return
    }
    if (over.kind === "cell") {
      if (over.date !== saturdayDate && over.date !== sundayDate) return
      if (over.index < 0 || over.index >= rows.length) return
      if (over.index === sourceIndex && over.date === active.date) return
      const targetRow = rows[over.index]
      if (!targetRow) return
      if (cellOf(over.date, targetRow) !== null) return
      if (over.date !== active.date) {
        const duplicate = rows.some((row) => cellOf(over.date, row) === active.key)
        if (duplicate) return
        if (blocksDate(over.date)) {
          toastBlocked()
          return
        }
      } else if (blocksDate(over.date)) {
        toastBlocked()
        return
      }
      setRows((current) =>
        normalizeRows(
          current.map((row, index) => {
            if (index === sourceIndex) return withCell(active.date, row, null)
            if (index === over.index) return withCell(over.date, row, active.key)
            return row
          }),
        ),
      )
      setDirty(true)
      return
    }
    if (over.kind === "slot") {
      if (over.date !== saturdayDate && over.date !== sundayDate) return
      if (over.key === active.key && over.date === active.date) return
      const targetIndex = rows.findIndex((row) => cellOf(over.date, row) === over.key)
      if (targetIndex === -1) return
      if (over.date === active.date) {
        if (blocksDate(over.date)) {
          toastBlocked()
          return
        }
        // Reorden dentro del mismo día: intercambia las dos celdas (mantiene la grilla alineada).
        setRows((current) =>
          normalizeRows(
            current.map((row, index) => {
              if (index === sourceIndex) return withCell(active.date, row, cellOf(over.date, current[targetIndex]))
              if (index === targetIndex) return withCell(over.date, row, active.key)
              return row
            }),
          ),
        )
        setDirty(true)
        return
      }
      if (blocksDate(over.date)) {
        toastBlocked()
        return
      }
      const overValid = validDaysForKey(over.key)
      if (!overValid.includes(active.date)) {
        toast.error(availabilityMessage(overValid, saturdayDate, sundayDate))
        return
      }
      // Cambio de día sobre celda ocupada: intercambia origen y destino.
      setRows((current) =>
        normalizeRows(
          current.map((row, index) => {
            if (index === sourceIndex) return withCell(active.date, row, over.key)
            if (index === targetIndex) return withCell(over.date, row, active.key)
            return row
          }),
        ),
      )
      setDirty(true)
      return
    }
  }

  function handleSave() {
    const linked = (keys: string[]) => keys.filter((key) => key.startsWith("p:")).map((key) => key.slice(2))
    const droppedUnlinked = [...sabKeys, ...domKeys].filter((key) => !key.startsWith("p:")).length
    const sabPersonIds = [...new Set(linked(sabKeys))]
    const domPersonIds = [...new Set(linked(domKeys))]
    // Solo se persiste el flag de celdas asignadas (lo demás queda fuera).
    const sabOnDuty = sabPersonIds.filter((personId) => onDutyKeys.has(onDutyId(saturdayDate, `p:${personId}`)))
    const domOnDuty = domPersonIds.filter((personId) => onDutyKeys.has(onDutyId(sundayDate, `p:${personId}`)))
    const payload: Array<{ date: string; personIds: string[]; onDutyPersonIds: string[] }> = []
    if (saturdayDate) payload.push({ date: saturdayDate, personIds: sabPersonIds, onDutyPersonIds: sabOnDuty })
    if (sundayDate) payload.push({ date: sundayDate, personIds: domPersonIds, onDutyPersonIds: domOnDuty })
    if (droppedUnlinked > 0) {
      toast.error("Hay personas sin vincular que no se pueden guardar — vinculalas primero")
    }
    startTransition(async () => {
      // Cupos locales junto con el Guardar: cero escrituras hasta acá.
      if (quotaSab !== props.quotas.saturday) {
        const quotaResult = await setQuotaAction(
          saturdayDate,
          Math.max(0, Math.min(30, Math.round(quotaSab) || 0)),
        )
        if (!quotaResult.ok) toast.error(quotaResult.error ?? "Cupo de sábado inválido")
      }
      if (quotaDom !== props.quotas.sunday) {
        const quotaResult = await setQuotaAction(
          sundayDate,
          Math.max(0, Math.min(30, Math.round(quotaDom) || 0)),
        )
        if (!quotaResult.ok) toast.error(quotaResult.error ?? "Cupo de domingo inválido")
      }
      const result = await saveGuaridasAction(payload)
      if (result.ok) {
        toast.success("Armado guardado")
        setDirty(false)
        // Recorta flags huérfanos (celdas quitadas) al estado guardado.
        const savedDuty = new Set([
          ...sabOnDuty.map((personId) => onDutyId(saturdayDate, `p:${personId}`)),
          ...domOnDuty.map((personId) => onDutyId(sundayDate, `p:${personId}`)),
        ])
        setOnDutyKeys(savedDuty)
        // El Guardar es el nuevo baseline: el vivo vuelve a comparar contra
        // esto y el pendiente de conflicto queda obsoleto.
        baselineRef.current = {
          sab: new Set(sabKeys),
          dom: new Set(domKeys),
          duty: savedDuty,
        }
        const savedVersion = realtime.notifySaved()
        appliedVersionRef.current = Math.max(appliedVersionRef.current, Number(savedVersion) || 0)
        setPendingRemote(null)
        setPendingMeta(null)
        setMergeNotice(null)
        setInitialDraftBanner(null)
        try {
          await clearWeekendDraftAction(`${saturdayDate}|${sundayDate}`)
        } catch {
          // Sin tabla de borradores el Guardar sigue válido.
        }
        router.refresh()
      } else {
        toast.error(result.error ?? "No se pudo guardar")
      }
    })
  }

  /** Cupo local hasta Guardar: actualiza al instante y marca dirty; el
   *  Guardar lo persiste junto con el armado (cero escrituras al tipear). */
  function handleQuotaChange(date: string, slots: number) {
    if (!Number.isFinite(slots)) return
    if (date === saturdayDate) setQuotaSab(slots)
    else setQuotaDom(slots)
    setDirty(true)
  }

  const normalizedManualQuery = manualQuery.trim().toLowerCase()
  const visibleManualTargets =
    normalizedManualQuery === ""
      ? props.linkTargets
      : props.linkTargets.filter(
          (target) =>
            target.displayName.toLowerCase().includes(normalizedManualQuery) ||
            (target.celula ?? "").toLowerCase().includes(normalizedManualQuery),
        )
  const selectedManualTarget = props.linkTargets.find((target) => target.personId === manualPersonId) ?? null

  function handleAddManual() {
    if (!manualPersonId) {
      toast.error("Elegí una persona primero")
      return
    }
    startTransition(async () => {
      const result = await addGuaridasCandidateAction(props.selectedCelula, manualPersonId, manualChoice)
      if (result.ok) toast.success("Candidato agregado")
      else toast.error(result.error ?? "No se pudo agregar")
      router.refresh()
    })
  }

  function handleRemoveManual(personId: string) {
    const celula = props.manualCelulaByPerson?.[personId] ?? props.selectedCelula
    startTransition(async () => {
      const result = await removeGuaridasCandidateAction(celula, personId)
      if (!result.ok) toast.error(result.error ?? "No se pudo quitar")
      router.refresh()
    })
  }

  function handleRescan() {
    startTransition(async () => {
      const result = await rescanGuaridasAction()
      if (result.ok) toast.success(`Re-escaneo listo — ${result.summary ?? ""}`)
      else toast.error(result.error ?? "No se pudo re-escanear")
      router.refresh()
    })
  }

  function handleLink(slackUserId: string) {
    const personId = linkChoice[slackUserId]
    if (!personId) {
      toast.error("Elegí con quién vincular")
      return
    }
    startTransition(async () => {
      const result = await linkSlackPersonAction(slackUserId, personId)
      if (result.ok) toast.success("Vinculado")
      else toast.error(result.error ?? "No se pudo vincular")
      router.refresh()
    })
  }

  function handlePollDates(pollSaturday: string, pollSunday: string) {
    if (!poll) return
    startTransition(async () => {
      const result = await editPollDatesAction(poll.id, pollSaturday || null, pollSunday || null)
      if (result.ok) toast.success("Fechas actualizadas")
      else toast.error(result.error ?? "No se pudo actualizar")
      router.refresh()
    })
  }

  function dayHighlight(date: string): "idle" | "valid" | "invalid" {
    if (!activeParsed) return "idle"
    return activeValidDays.includes(date) ? "valid" : "invalid"
  }

  /** El ghost remoto cae en día no permitido (espejo inválido). */
  const remoteOverInvalid = (() => {
    if (realtime.status !== "live") return false
    const drag = realtime.remoteDragging
    if (!drag?.personId || !drag.overDate) return false
    if (drag.overDate !== saturdayDate && drag.overDate !== sundayDate) return false
    const candidate = candidatesById.get(drag.personId)
    if (!candidate) return false
    return !validDaysForCandidate(candidate, saturdayDate, sundayDate).includes(drag.overDate)
  })()

  /** Exportación PNG compacta: listas por día con supervisores filtrados
   *  ANTES de numerar. Solo trabajadores asignados reales, en orden de
   *  armado, sin filas huecas por supervisores excluidos y sin relleno
   *  a 20. El supervisor de guardia va solo en la fila azul final. */
  const { exportSabNames, exportDomNames, exportRowCount } = useMemo(() => {
    const isSupervisor = (key: string): boolean => candidatesById.get(key)?.isSupervisor === true
    const sabFiltered: string[] = []
    const sabSeen = new Set<string>()
    for (const key of sabKeys) {
      if (isSupervisor(key)) continue
      if (sabSeen.has(key)) continue
      sabSeen.add(key)
      const candidate = candidatesById.get(key)
      sabFiltered.push(candidate ? candidate.displayName : key.slice(2))
    }
    const domFiltered: string[] = []
    const domSeen = new Set<string>()
    for (const key of domKeys) {
      if (isSupervisor(key)) continue
      if (domSeen.has(key)) continue
      domSeen.add(key)
      const candidate = candidatesById.get(key)
      domFiltered.push(candidate ? candidate.displayName : key.slice(2))
    }
    return {
      exportSabNames: sabFiltered,
      exportDomNames: domFiltered,
      exportRowCount: Math.max(sabFiltered.length, domFiltered.length),
    }
  }, [sabKeys, domKeys, candidatesById])

  /** Supervisores de guardia asignados ese día para el bloque final azul
   *  del PNG (después de las N filas compactas). Sin duplicados, en orden de armado. */
  function exportOnDutyNames(date: string, keys: string[]): string[] {
    const names: string[] = []
    for (const key of keys) {
      if (!isSupervisorKey(key)) continue
      if (!isCellOnDuty(date, key)) continue
      const candidate = candidatesById.get(key)
      names.push(candidate ? candidate.displayName : key.slice(2))
    }
    return [...new Set(names)]
  }

  const exportOnDutySab = exportOnDutyNames(saturdayDate, sabKeys)
  const exportOnDutyDom = exportOnDutyNames(sundayDate, domKeys)
  const exportOnDutySabLabel = exportOnDutySab.length > 0 ? exportOnDutySab.join(", ") : "—"
  const exportOnDutyDomLabel = exportOnDutyDom.length > 0 ? exportOnDutyDom.join(", ") : "—"
  const hasExportOnDuty = exportOnDutySab.length > 0 || exportOnDutyDom.length > 0

  const exportSaturdayFull = formatExportFull(saturdayDate)
  const exportSundayFull = formatExportFull(sundayDate)
  const exportSaturdayShort = `${capitalizeEs(saturdayHeading.weekday)} · ${saturdayHeading.dateLabel}`
  const exportSundayShort = `${capitalizeEs(sundayHeading.weekday)} · ${sundayHeading.dateLabel}`

  async function handleExportImage() {
    if (exporting) return
    const node = exportRef.current
    if (!node) {
      toast.error("No se pudo exportar la imagen. Intentá de nuevo.")
      return
    }
    setExporting(true)
    // El nodo vive fuera de la pantalla (left -10000px): algunos navegadores
    // lo podan y el PNG sale en blanco. Se trae a la vista tras el contenido
    // (z-index negativo, sin interceptar clics) solo durante la captura.
    const prev = {
      left: node.style.left,
      top: node.style.top,
      zIndex: node.style.zIndex,
      opacity: node.style.opacity,
      pointerEvents: node.style.pointerEvents,
    }
    try {
      node.style.left = "0px"
      node.style.top = "0px"
      node.style.zIndex = "-9999"
      node.style.opacity = "1"
      node.style.pointerEvents = "none"
      try {
        await document.fonts.ready
      } catch {
        // Sin fuentes listas igual se exporta con la de reserva del sistema.
      }
      const { toPng } = await import("html-to-image")
      const dataUrl = await toPng(node, {
        cacheBust: true,
        pixelRatio: 2,
        backgroundColor: "#ffffff",
      })
      const fileName = /^\d{4}-\d{2}-\d{2}$/.test(saturdayDate)
        ? `guardias-fin-semana-${saturdayDate}.png`
        : "guardias-fin-semana.png"
      const link = document.createElement("a")
      link.download = fileName
      link.href = dataUrl
      document.body.appendChild(link)
      link.click()
      document.body.removeChild(link)
      toast.success("Imagen exportada")
    } catch {
      toast.error("No se pudo exportar la imagen. Intentá de nuevo.")
    } finally {
      node.style.left = prev.left
      node.style.top = prev.top
      node.style.zIndex = prev.zIndex
      node.style.opacity = prev.opacity
      node.style.pointerEvents = prev.pointerEvents
      setExporting(false)
    }
  }

  return (
    <div className="flex w-full max-w-none flex-col gap-6">
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex items-center gap-2">
          <span
            title={
              realtime.status === "live"
                ? "En vivo — cursores, presencia y borrador compartido activos"
                : realtime.status === "basic"
                  ? "Modo básico — el tablero funciona, sin vivo"
                  : realtime.status === "disconnected"
                    ? (realtime.statusDetail ?? "Desconectado del servidor en vivo")
                    : "Conectando con el servidor en vivo…"
            }
            className={cn(
              "inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-xs font-medium",
              realtime.status === "live"
                ? "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                : realtime.status === "disconnected"
                  ? "bg-destructive/10 text-destructive"
                  : "bg-muted text-muted-foreground",
            )}
          >
            <span
              className={cn(
                "size-1.5 rounded-full",
                realtime.status === "live"
                  ? "bg-emerald-500"
                  : realtime.status === "disconnected"
                    ? "bg-destructive"
                    : realtime.status === "connecting"
                      ? "animate-pulse bg-muted-foreground/70"
                      : "bg-muted-foreground/50",
              )}
            />
            {realtime.status === "live"
              ? "En vivo"
              : realtime.status === "basic"
                ? "Básico"
                : realtime.status === "disconnected"
                  ? "Desconectado"
                  : "Conectando…"}
          </span>
          {realtime.status === "basic" || realtime.status === "disconnected" ? (
            <Button type="button" variant="ghost" size="sm" onClick={realtime.retry}>
              Reintentar
            </Button>
          ) : null}
          {realtime.status === "live" && realtime.members.length > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-foreground"
              title={`En este momento: ${(() => {
                const names = realtime.members.map((m) => realtimeDisplayName(m.name))
                return names.length > 8 ? `${names.slice(0, 8).join(", ")} +${names.length - 8} más` : names.join(", ")
              })()}`}
            >
              <span aria-hidden className="size-1.5 rounded-full bg-emerald-500" />
              <span className="font-medium tabular-nums">En vivo · {realtime.members.length}</span>
            </span>
          ) : null}
          <Button type="button" variant="outline" size="sm" onClick={handleRescan} disabled={pending}>
            <RefreshCwIcon className={cn("size-3.5", pending && "animate-spin")} aria-hidden />
            Re-escanear
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportImage}
            disabled={pending || exporting}
          >
            <ImageDownIcon className={cn("size-3.5", exporting && "animate-pulse")} aria-hidden />
            {exporting ? "Exportando…" : "Exportar imagen"}
          </Button>
          <Button type="button" size="sm" onClick={handleSave} disabled={pending || !dirty}>
            <SaveIcon className="size-3.5" aria-hidden />
            {pending ? "Guardando…" : "Guardar"}
          </Button>
        </div>
      </div>

      {props.scanSummary ? (
        <p className="text-xs text-muted-foreground">Último escaneo: {props.scanSummary}</p>
      ) : null}
      {dirty ? (
        <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
          Cambios sin guardar — guardá el armado para conservarlos. El borrador
          en vivo se pierde al recargar hasta que alguien guarde.
        </p>
      ) : null}
      {initialDraftBanner ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-foreground">
            Borrador de {realtimeDisplayName(initialDraftBanner.updatedByName)} sin guardar
            {initialDraftBanner.updatedAt ? ` · ${initialDraftBanner.updatedAt}` : ""}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={applyInitialDraft}>
            Ver borrador
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={dismissInitialDraft}>
            Descartar
          </Button>
        </div>
      ) : null}
      {mergeNotice ? (
        <p className="text-xs text-muted-foreground">
          {mergeNotice.applied} de {mergeNotice.total} celdas de{" "}
          {realtimeDisplayName(mergeNotice.actorName)} aplicadas — tus cambios se conservaron.
        </p>
      ) : null}
      {pendingRemote && pendingMeta ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-foreground">
            Hay cambios de {realtimeDisplayName(pendingRemote.actorName)} en las mismas celdas que
            editaste ({pendingMeta.applied} de {pendingMeta.total} aplicadas) — Aplicar pisa tus
            celdas en conflicto
          </span>
          <Button type="button" variant="outline" size="sm" onClick={applyPendingRemote}>
            Aplicar
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setPendingRemote(null)
              setPendingMeta(null)
              realtime.clearRemoteDraft()
            }}
          >
            Mantener las mías
          </Button>
        </div>
      ) : pendingRemote ? (
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="font-medium text-foreground">
            Hay cambios de {realtimeDisplayName(pendingRemote.actorName)} durante tu arrastre —
            Aplicar
          </span>
          <Button type="button" variant="outline" size="sm" onClick={applyPendingRemote}>
            Aplicar
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => {
              setPendingRemote(null)
              setPendingMeta(null)
              realtime.clearRemoteDraft()
            }}
          >
            Descartar
          </Button>
        </div>
      ) : realtime.remoteEditor ? (
        <p className="text-xs text-muted-foreground">
          Editando {realtimeDisplayName(realtime.remoteEditor.name)} en vivo
        </p>
      ) : null}

      <div ref={boardRef} onMouseMove={realtime.handleMouseMove} className="relative min-h-0">
        {/* Cursores vivos (solo en vivo): overlay absoluto sobre el tablero,
            coordenadas en % — sobrevive a full-bleed sin transform, resize y
            scroll de página. pointer-events-none: jamás roba el arrastre.
            Cada cursor suaviza con rAF propio (ver SmoothRemoteCursor).
            El ghost de arrastre ajeno viaja DENTRO del cursor del par que
            arrastra: misma posición suavizada por rAF, sin transición CSS
            (el suavizado ya lo da el cursor). El payload `client-dragging`
            (~80ms) solo aporta datos (nombre/validez); el highlight de la
            celda `over` sigue por overId. Sin cursor remoto aún (drag sin
            mover el mouse), fallback al aviso + highlight de over-cell. */}
        {realtime.status === "live"
          ? [...realtime.remoteCursors.entries()].map(([id, cursor]) => {
              const member = realtime.members.find((m) => m.id === id)
              const drag = realtime.remoteDragging
              const isDragPeer = drag?.id === id && Boolean(drag.personName)
              return (
                <SmoothRemoteCursor
                  key={id}
                  xPct={cursor.xPct}
                  yPct={cursor.yPct}
                  name={realtimeDisplayName(member?.name ?? cursor.name)}
                  accent={realtimeColorForId(id)}
                  updatedAt={cursor.updatedAt}
                  fading={cursor.fading}
                  ghostName={isDragPeer ? (drag?.personName ?? null) : null}
                  ghostInvalid={isDragPeer ? remoteOverInvalid : false}
                />
              )
            })
          : null}
        {/* Fallback sin cursor remoto (drag sin mover mouse o señal liviana):
            aviso flotante mínimo + highlight de over-cell ya existente.
            pointer-events-none: jamás roba el arrastre local. */}
        {realtime.status === "live" &&
        realtime.remoteDragging &&
        !(realtime.remoteDragging.personName && realtime.remoteCursors.has(realtime.remoteDragging.id))
          ? (() => {
              const drag = realtime.remoteDragging
              return (
                <span className="pointer-events-none absolute top-2 left-2 z-20 inline-flex max-w-72 items-center gap-1.5 rounded-full bg-background/95 px-2.5 py-1 text-xs text-foreground shadow-md ring-1 ring-foreground/10 backdrop-blur">
                  <span
                    aria-hidden
                    className="size-2 shrink-0 animate-pulse rounded-full"
                    style={{ backgroundColor: realtimeColorForId(drag.id) }}
                  />
                  <span className="truncate font-medium">
                    {realtimeDisplayName(drag.name)} está moviendo…
                  </span>
                </span>
              )
            })()
          : null}

        {/* Client-only DnD: the announcer ids generated by dnd-kit differ
            between SSR and the client (DndDescribedBy-2 vs 3). Rendering the
            interactive board only after mount keeps server HTML free of
            useDraggable/useDroppable attributes. Dates use fixed locale "es"
            + timeZone UTC with no Date.now/random in render. */}
        {mounted ? (
          <DndContext
            sensors={sensors}
            collisionDetection={closestCenter}
            onDragStart={handleDragStart}
            onDragOver={handleDragOver}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
          <div className="grid w-full max-w-none grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)]">
            {/* LEFT — armado en filas sincronizadas (protagonista ~60-65%, scroll de página natural, sin scroll interno) */}
            <section aria-label="Armado" className="flex min-w-0 flex-col">
              <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-base font-semibold tracking-tight text-foreground">Armado</h2>
                <div className="flex items-center gap-3 text-xs text-muted-foreground tabular-nums">
                  <span>
                    Sáb {sabKeys.length}/{quotaSab}
                  </span>
                  <span>
                    Dom {domKeys.length}/{quotaDom}
                  </span>
                </div>
              </div>
              {candidates.length === 0 ? (
                <p className="py-6 text-center text-sm text-muted-foreground">
                  {props.hasPoll
                    ? "Todavía nadie reaccionó."
                    : "Sin candidatos — agregalos manualmente en Configuración."}
                </p>
              ) : (
                <WeekendGrid
                  saturdayDate={saturdayDate}
                  sundayDate={sundayDate}
                  saturdayWeekday={saturdayHeading.weekday}
                  saturdayLabel={saturdayHeading.dateLabel}
                  sundayWeekday={sundayHeading.weekday}
                  sundayLabel={sundayHeading.dateLabel}
                  rows={rows}
                  quotaSab={quotaSab}
                  quotaDom={quotaDom}
                  candidatesById={candidatesById}
                  highlightSab={dayHighlight(saturdayDate)}
                  highlightDom={dayHighlight(sundayDate)}
                  isOnDuty={isCellOnDuty}
                  onToggleOnDuty={handleToggleOnDuty}
                  pulseKeys={pulseKeys}
                  remoteOverId={
                    realtime.status === "live" ? (realtime.remoteDragging?.overId ?? null) : null
                  }
                  remoteOverInvalid={remoteOverInvalid}
                  onRemoveCell={(date, key) => {
                    setRows((current) =>
                      normalizeRows(
                        current.map((row) => {
                          if (date === saturdayDate && row.sab === key) return { ...row, sab: null }
                          if (date === sundayDate && row.dom === key) return { ...row, dom: null }
                          return row
                        }),
                      ),
                    )
                    setDirty(true)
                  }}
                />
              )}
            </section>

            {/* RIGHT — pool de candidatos en grilla alineada Sáb | Dom (35-40%, scroll de página natural, sin scroll interno) */}
            <aside aria-label="Candidatos" className="flex min-w-0 flex-col">
              <PoolPanel
                query={poolQuery}
                onQueryChange={setPoolQuery}
                poolRows={poolRows}
                sabCount={poolSabCount}
                domCount={poolDomCount}
                otherGroup={otherGroup}
                highlightReturn={draggingAssigned}
                remoteOverReturn={
                  realtime.status === "live" && realtime.remoteDragging?.overId === DROP_POOL
                }
              />
            </aside>
          </div>

          <DragOverlay dropAnimation={null}>
            {activeCandidate ? (
              <div className="flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-zinc-200 bg-background px-4 py-2 text-[15px] leading-5 text-foreground shadow-md dark:border-zinc-800">
                <span className="min-w-0 flex-1 truncate">{activeCandidate.displayName}</span>
              </div>
            ) : null}
          </DragOverlay>
          </DndContext>
        ) : (
          <BoardDndFallback lineupRows={rows.length} poolRows={poolRows.length} />
        )}
      </div>

      {/* Configuración compacta y colapsada — jerarquía menor que el tablero. */}
      <details className="rounded-lg border border-foreground/10 px-3 py-2 text-sm">
        <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
          <span className="text-xs font-semibold text-foreground">
            Configuración{" "}
            <span className="font-normal text-muted-foreground">
              · Cupos, candidatos, vínculos y canales (secundario)
            </span>
          </span>
          <ChevronDownIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
        </summary>
        <div className="grid gap-4 pt-3 md:grid-cols-2">
          <div className="space-y-2">
            <p className="text-xs font-semibold text-foreground">Cupos del fin de semana</p>
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label htmlFor="guaridas-quota-sab" className="text-xs text-muted-foreground">
                  Sábado ({saturdayDate})
                </Label>
                <Input
                  id="guaridas-quota-sab"
                  type="number"
                  min={0}
                  max={30}
                  value={quotaSab}
                  onChange={(event) => handleQuotaChange(saturdayDate, Number(event.target.value))}
                  className="h-8 w-20 tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <Label htmlFor="guaridas-quota-dom" className="text-xs text-muted-foreground">
                  Domingo ({sundayDate})
                </Label>
                <Input
                  id="guaridas-quota-dom"
                  type="number"
                  min={0}
                  max={30}
                  value={quotaDom}
                  onChange={(event) => handleQuotaChange(sundayDate, Number(event.target.value))}
                  className="h-8 w-20 tabular-nums"
                />
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground">Se guarda con el botón Guardar.</p>
          </div>

          {/* Candidato manual — para findes sin Slack. Se agrega en la célula indicada. */}
          <div className="space-y-2">
            <p className="text-xs font-semibold text-foreground">
              Agregar candidato{" "}
              <span className="font-normal text-muted-foreground">· en {props.selectedCelula}</span>
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-40 flex-1 space-y-1">
                <Label className="text-xs text-muted-foreground">Persona</Label>
                {props.linkTargets.length === 0 ? (
                  <p className="text-xs text-muted-foreground">No hay miembros para vincular.</p>
                ) : (
                  <div className="relative">
                    <button
                      type="button"
                      aria-haspopup="listbox"
                      aria-expanded={manualOpen}
                      aria-label="Elegí una persona para agregar como candidato"
                      onClick={() => setManualOpen((value) => !value)}
                      disabled={pending}
                      className="flex h-8 w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs transition-colors outline-none hover:bg-muted/40 focus-visible:border-ring focus-visible:ring-ring/50 focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      <span className="truncate text-muted-foreground">
                        {selectedManualTarget ? (
                          <span className="text-foreground">{selectedManualTarget.displayName}</span>
                        ) : (
                          "Elegí una persona…"
                        )}
                      </span>
                      <ChevronDownIcon className="size-4 shrink-0 opacity-60" aria-hidden />
                    </button>
                    {manualOpen ? (
                      <>
                        <button
                          type="button"
                          aria-hidden
                          tabIndex={-1}
                          onClick={() => setManualOpen(false)}
                          className="fixed inset-0 z-10 cursor-default"
                        />
                        <div
                          role="listbox"
                          aria-label="Personas para agregar"
                          className="absolute z-20 mt-1 max-h-56 w-full overflow-auto rounded-xl border border-foreground/10 bg-popover p-1 shadow-lg"
                        >
                          <Input
                            autoFocus
                            type="search"
                            value={manualQuery}
                            onChange={(event) => setManualQuery(event.target.value)}
                            onKeyDown={(event) => {
                              if (event.key === "Escape") setManualOpen(false)
                            }}
                            placeholder="Buscar personas…"
                            aria-label="Buscar personas"
                            className="h-8"
                          />
                          {visibleManualTargets.length === 0 ? (
                            <p className="px-2 py-2 text-xs text-muted-foreground">Sin resultados</p>
                          ) : (
                            visibleManualTargets.map((target) => (
                              <button
                                key={target.personId}
                                type="button"
                                role="option"
                                aria-selected={target.personId === manualPersonId}
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  setManualPersonId(target.personId)
                                  setManualOpen(false)
                                }}
                                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
                              >
                                <span className="truncate">{target.displayName}</span>
                                {target.celula ? (
                                  <span className="shrink-0 text-[11px] text-muted-foreground">{target.celula}</span>
                                ) : null}
                              </button>
                            ))
                          )}
                        </div>
                      </>
                    ) : null}
                  </div>
                )}
              </div>
              <div className="space-y-1">
                <Label htmlFor="guaridas-manual-choice" className="text-xs text-muted-foreground">
                  Se postula a
                </Label>
                <NativeSelect
                  id="guaridas-manual-choice"
                  value={manualChoice}
                  onChange={(event) => setManualChoice(event.target.value)}
                  className="w-36"
                  disabled={pending}
                >
                  {MANUAL_CHOICES.map((option) => (
                    <NativeSelectOption key={option.value} value={option.value}>
                      {option.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </div>
              <Button type="button" size="sm" onClick={handleAddManual} disabled={pending || !manualPersonId}>
                <UserPlusIcon className="size-3.5" aria-hidden />
                Agregar
              </Button>
            </div>
            {props.manualPersonIds.length > 0 ? (
              <ul className="divide-y divide-foreground/5">
                {props.manualPersonIds.map((personId) => (
                  <li key={personId} className="flex items-center justify-between gap-2 py-1">
                    <span className="truncate text-xs text-foreground">
                      {candidatesById.get(`p:${personId}`)?.displayName ?? personId}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleRemoveManual(personId)}
                      disabled={pending}
                      aria-label="Quitar candidato manual"
                      className="rounded-full px-2 text-xs text-muted-foreground hover:text-destructive"
                    >
                      Quitar
                    </button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </div>

        {unlinked.length > 0 ? (
          <div className="mt-4 space-y-2 border-t border-foreground/5 pt-3">
            <p className="text-xs font-semibold text-foreground">Sin vincular: {unlinked.length}</p>
            <p className="text-[11px] text-muted-foreground">
              Reaccionaron pero no coinciden con nadie — vinculalos para sumarlos al armado. Las fichas
              bloqueadas no se pueden arrastrar hasta vincularlas.
            </p>
            <ul className="divide-y divide-foreground/5">
              {unlinked.map((candidate) => (
                <li key={candidate.slackUserId} className="flex items-center gap-2 py-1.5">
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-foreground">{candidate.displayName}</p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">{candidate.slackUserId}</p>
                  </div>
                  <NativeSelect
                    value={linkChoice[candidate.slackUserId] ?? ""}
                    onChange={(event) =>
                      setLinkChoice((current) => ({
                        ...current,
                        [candidate.slackUserId]: event.target.value,
                      }))
                    }
                    aria-label={`Vincular a ${candidate.displayName} con`}
                    className="min-w-32 flex-1"
                  >
                    <NativeSelectOption value="">Vincular con…</NativeSelectOption>
                    {props.linkTargets.map((target) => (
                      <NativeSelectOption key={target.personId} value={target.personId}>
                        {target.displayName}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    disabled={pending}
                    onClick={() => handleLink(candidate.slackUserId)}
                  >
                    Vincular
                  </Button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {poll && (!saturdayDate || !sundayDate) ? (
          <form
            className="mt-4 flex flex-wrap items-end gap-3 border-t border-foreground/5 pt-3"
            onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              handlePollDates(String(form.get("sab") ?? ""), String(form.get("dom") ?? ""))
            }}
          >
            <p className="w-full text-xs font-semibold text-foreground">Fechas de la encuesta</p>
            <p className="-mt-2 w-full text-[11px] text-muted-foreground">
              No se pudieron leer del texto — cargalas manualmente para habilitar el armado.
            </p>
            <div className="space-y-1">
              <Label htmlFor="guaridas-sab" className="text-xs text-muted-foreground">
                Sábado
              </Label>
              <Input type="date" id="guaridas-sab" name="sab" defaultValue={saturdayDate} className="h-8 w-40" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="guaridas-dom" className="text-xs text-muted-foreground">
                Domingo
              </Label>
              <Input type="date" id="guaridas-dom" name="dom" defaultValue={sundayDate} className="h-8 w-40" />
            </div>
            <Button type="submit" size="sm" disabled={pending}>
              Guardar fechas
            </Button>
          </form>
        ) : null}

        <div className="mt-4 border-t border-foreground/5 pt-3">
          <p className="text-xs font-semibold text-foreground">Canales de Slack por célula</p>
          <p className="text-[11px] text-muted-foreground">
            El re-escaneo cubre todos los canales configurados. El bot tiene que ser miembro de cada canal.
          </p>
          <ul className="mt-2 divide-y divide-foreground/5">
            {props.celulas.map((cell) => (
              <li key={cell.celula} className="flex items-center justify-between gap-2 py-1">
                <span className="truncate text-xs text-foreground">{cell.celula}</span>
                <span className="shrink-0 font-mono text-[11px] text-muted-foreground">
                  {cell.channelId || "sin canal"}
                </span>
              </li>
            ))}
          </ul>
          <form
            className="mt-2 flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault()
              const form = new FormData(event.currentTarget)
              const channelId = String(form.get("channelId") ?? "").trim()
              if (!channelId) {
                toast.error("Pegá el ID del canal (empieza con C)")
                return
              }
              startTransition(async () => {
                const result = await setWeekendChannelAction(props.selectedCelula, channelId)
                if (result.ok) toast.success("Canal guardado")
                else toast.error(result.error ?? "No se pudo guardar")
                router.refresh()
              })
            }}
          >
            <div className="min-w-0 flex-1 space-y-1">
              <Label htmlFor="guaridas-channel" className="text-xs text-muted-foreground">
                ID del canal · {props.selectedCelula}
              </Label>
              <Input
                id="guaridas-channel"
                name="channelId"
                defaultValue={props.celulas.find((cell) => cell.celula === props.selectedCelula)?.channelId ?? ""}
                placeholder="C0ABCDEF123"
                className="h-8 font-mono"
              />
            </div>
            <Button type="submit" size="sm" disabled={pending}>
              Guardar canal
            </Button>
          </form>
        </div>
      </details>

      {/* Hidden clean export table for PNG sharing (white background, no handles or buttons). Off-screen with inline styles only so html-to-image never parses oklch from Tailwind. */}
      <div
        ref={exportRef}
        aria-hidden="true"
        style={{
          position: "fixed",
          left: "-10000px",
          top: "0px",
          width: "900px",
          backgroundColor: "#ffffff",
          color: "#111111",
          padding: "32px",
          fontFamily: "system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif",
        }}
      >
        <div style={{ marginBottom: "8px", fontSize: "22px", fontWeight: 700, lineHeight: "28px", color: "#111111" }}>
          Guardias fin de semana
        </div>
        <div style={{ marginBottom: "16px", fontSize: "14px", lineHeight: "20px", color: "#4b5563" }}>
          {exportSaturdayFull} · {exportSundayFull}
        </div>
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "14px", lineHeight: "20px" }}>
          <thead>
            <tr>
              <th
                style={{
                  width: "48px",
                  textAlign: "left",
                  padding: "10px 12px",
                  backgroundColor: "#f3f4f6",
                  color: "#374151",
                  border: "1px solid #e5e7eb",
                  fontWeight: 600,
                }}
              >
                #
              </th>
              <th
                style={{
                  textAlign: "left",
                  padding: "10px 12px",
                  backgroundColor: "#f3f4f6",
                  color: "#111111",
                  border: "1px solid #e5e7eb",
                  fontWeight: 600,
                }}
              >
                Sábado · {saturdayHeading.dateLabel} ({saturdayDate})
              </th>
              <th
                style={{
                  textAlign: "left",
                  padding: "10px 12px",
                  backgroundColor: "#f3f4f6",
                  color: "#111111",
                  border: "1px solid #e5e7eb",
                  fontWeight: 600,
                }}
              >
                Domingo · {sundayHeading.dateLabel} ({sundayDate})
              </th>
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: exportRowCount }).map((_, index) => {
              const sabName = exportSabNames[index] ?? "—"
              const domName = exportDomNames[index] ?? "—"
              const striped = index % 2 === 1
              return (
                <tr key={`export-row-${index}`} style={{ backgroundColor: striped ? "#f9fafb" : "#ffffff" }}>
                  <td
                    style={{
                      padding: "9px 12px",
                      border: "1px solid #e5e7eb",
                      color: "#6b7280",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {index + 1}
                  </td>
                  <td
                    style={{
                      padding: "9px 12px",
                      border: "1px solid #e5e7eb",
                      color: sabName === "—" ? "#9ca3af" : "#111111",
                      wordBreak: "break-word",
                      whiteSpace: "normal",
                    }}
                  >
                    {sabName}
                  </td>
                  <td
                    style={{
                      padding: "9px 12px",
                      border: "1px solid #e5e7eb",
                      color: domName === "—" ? "#9ca3af" : "#111111",
                      wordBreak: "break-word",
                      whiteSpace: "normal",
                    }}
                  >
                    {domName}
                  </td>
                </tr>
              )
            })}
            {hasExportOnDuty ? (
              <tr style={{ backgroundColor: "#E0F2FE" }}>
                <td
                  style={{
                    padding: "9px 12px",
                    border: "1px solid #7dd3fc",
                    color: "#111111",
                    fontWeight: 700,
                    textAlign: "center",
                  }}
                >
                  Supervisor
                </td>
                <td
                  style={{
                    padding: "9px 12px",
                    border: "1px solid #7dd3fc",
                    color: "#111111",
                    fontWeight: 600,
                    wordBreak: "break-word",
                    whiteSpace: "normal",
                  }}
                >
                  {exportOnDutySabLabel}
                </td>
                <td
                  style={{
                    padding: "9px 12px",
                    border: "1px solid #7dd3fc",
                    color: "#111111",
                    fontWeight: 600,
                    wordBreak: "break-word",
                    whiteSpace: "normal",
                  }}
                >
                  {exportOnDutyDomLabel}
                </td>
              </tr>
            ) : null}
          </tbody>
        </table>
        <div style={{ marginTop: "12px", fontSize: "12px", lineHeight: "16px", color: "#6b7280" }}>
          {exportSaturdayShort} ({exportSabNames.length}) · {exportSundayShort} ({exportDomNames.length})
        </div>
      </div>

    </div>
  )
}
