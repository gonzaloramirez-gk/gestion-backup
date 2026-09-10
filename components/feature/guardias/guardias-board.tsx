"use client";

/**
 * /guardias — weekend guard board (aggregated view, no celula pills).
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
 *    poll-dates fix, per-celula channel editors (all celulas, no filter).
 *  - DnD flow: pool chip -> Sab/Dom cell of any row only on valid days
 *    (day availability: saturday-only never drops on Sunday and vice versa;
 *    both/supervisor preload fit both days); cell -> cell (day/row change),
 *    reorder within the same day (swap), cell -> pool to unassign.
 *    Unlinked (s:) chips cannot be dragged — they must be linked first.
 *    Overflow beyond quota is never capped (rows grow, quota badge marks full).
 *  - History: every pool/lineup chip has a ⋮ menu with "Ver historial"
 *    (on-demand fetch via getGuardHistoryAction, last 10 assignments)
 *    plus a green presence dot (worked last weekend).
 *  - Realtime (sala única en la VPS, ver use-guardias-realtime): cursors +
 *    presencia + ops granulares en vivo sobre una grilla global convergente
 *    (cada celda `sab:<índice>` / `dom:<índice>` + on-duty por persona/día
 *    con versión Lamport + actor; todos aplican el mismo log por LWW y ven
 *    lo mismo). Sin estados internos divergentes: sin filas propias vs
 *    ajenas, sin pendientes, sin Aplicar/Descartar. El conflicto en la misma
 *    celda es last-writer-wins con pulso + aviso efímero.
 *    A Vercel solo viaja la carga inicial (RSC + snapshot persistido),
 *    realtime-config/auth y Guardar. Cero polling. Las asignaciones reales
 *    solo llegan a Turso con Guardar; el borrador es un snapshot global en
 *    weekend_drafts (debounce 12s + flush al ocultar/cerrar) para sobrevivir a la recarga, con
 *    updated_by/at solo informativo.
 *  - Copy rule: user-facing strings in neutral/professional Spanish;
 *    identifiers and comments stay in English.
 */
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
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
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { toast } from "sonner";
import {
  CheckIcon,
  ChevronDownIcon,
  CopyIcon,
  EllipsisVertical,
  FileTextIcon,
  GripVertical,
  HistoryIcon,
  ImageDownIcon,
  RefreshCwIcon,
  SaveIcon,
  Search,
  ShieldCheck,
  UserPlusIcon,
} from "lucide-react";

import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  NativeSelect,
  NativeSelectOption,
} from "@/components/ui/native-select";
import { cn } from "@/lib/utils";
import {
  rescanGuardiasAction,
  linkSlackPersonAction,
  setQuotaAction,
  saveGuardiasAction,
  editPollDatesAction,
  setWeekendChannelAction,
  deleteWeekendChannelAction,
  addGuardiasCandidateAction,
  removeGuardiasCandidateAction,
  getGuardHistoryAction,
  saveWeekendDraftAction,
  clearWeekendDraftAction,
} from "@/lib/actions/guardias";
import {
  useGuardiasRealtime,
  realtimeColorForId,
  realtimeDisplayName,
  type SavedBaseline,
} from "./use-guardias-realtime";
import {
  cellsToRows,
  cellIdFor,
  compareVersion,
  dateForCellId,
  gridSig,
  packKeysToRows,
  parseCellId,
  snapshotDutyToMap,
  snapshotRowsToCells,
  type CellState,
  type CellVersion,
  type GuardOp,
  type LineupRow,
  type OnDutyState,
} from "./guardias-shared";

export type GuardiasCandidate = {
  /** Resolved personId, or null (unlinked). */
  personId: string | null;
  displayName: string;
  slackUserId: string;
  choice: "both" | "saturday" | "sunday" | "none" | "conflict";
  conflict: boolean;
  workedLastWeekend: boolean;
  /** System supervisor (users.role = supervisor) — always preloaded in pool. */
  isSupervisor?: boolean;
};

export type GuardiasCell = { celula: string; channelId: string };

/** Borrador persistido en Turso (tabla weekend_drafts): sobrevive a la
 *  recarga. Payload con el armado + quién/cuándo lo dejó sin guardar. */
export type WeekendDraftSnapshot = {
  sabKeys: string[];
  domKeys: string[];
  onDutyKeys: string[];
  rows: LineupRow[];
  updatedBy: string;
  updatedByName: string;
  updatedAt: string;
  version: number;
};

export type GuardiasBoardProps = {
  celulas: GuardiasCell[];
  selectedCelula: string;
  /** Poll of the selected celula (null = no scanned poll). */
  poll: {
    id: string;
    saturdayDate: string | null;
    sundayDate: string | null;
    scannedAt: string;
  } | null;
  candidates: GuardiasCandidate[];
  quotas: { saturday: number; sunday: number };
  initialAssignments: { saturday: string[]; sunday: string[] };
  /** Supervisores de guardia por día (claves p:personId) — migración 060. */
  initialOnDuty: { saturday: string[]; sunday: string[] };
  linkTargets: Array<{
    personId: string;
    displayName: string;
    celula: string | null;
  }>;
  viewer: { id: string; name: string };
  scanSummary: string | null;
  /** Hay un pedido de sync en curso en la VPS (el worker lo procesa). */
  syncPending?: boolean;
  /** Effective weekend dates (poll, ?sab/?dom or next Saturday). */
  dates: { saturday: string; sunday: string };
  /** true = scanned Slack poll; false = manual mode. */
  hasPoll: boolean;
  /** Manually added personIds (shows a remove control). */
  manualPersonIds: string[];
  /** Aggregated view: owning celula per manual personId (remove targets it). */
  manualCelulaByPerson?: Record<string, string>;
  /** Célula por persona (roster + manuales + supervisores). Solo ORDENA el
   *  pool por célula; no se muestra en la UI (sin badge). */
  celulaByPerson?: Record<string, string>;
  /** Email por persona (people.google_email / supervisor.username): lo usa la
   *  lista de texto para RRHH. personId ausente = "sin email". */
  emailByPerson?: Record<string, string>;
  /** Borrador persistido más nuevo (si hay): se ofrece con insignia. */
  initialDraft?: WeekendDraftSnapshot | null;
};

const MANUAL_CHOICES = [
  { value: "both", label: "Ambos días" },
  { value: "saturday", label: "Solo sábado" },
  { value: "sunday", label: "Solo domingo" },
] as const;

const DROP_POOL = "drop:pool";

/** Storage key for a candidate: linked (p:) or unlinked Slack (s:). */
function keyForCandidate(candidate: GuardiasCandidate): string {
  return candidate.personId
    ? `p:${candidate.personId}`
    : `s:${candidate.slackUserId}`;
}

function isLinkedKey(key: string): boolean {
  return key.startsWith("p:");
}

function formatDayHeading(iso: string): { weekday: string; dateLabel: string } {
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return { weekday: iso, dateLabel: "" };
  return {
    weekday: new Intl.DateTimeFormat("es", {
      weekday: "long",
      timeZone: "UTC",
    }).format(parsed),
    dateLabel: new Intl.DateTimeFormat("es", {
      month: "short",
      day: "numeric",
      timeZone: "UTC",
    }).format(parsed),
  };
}

function formatExportFull(iso: string): string {
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  const raw = new Intl.DateTimeFormat("es", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

function capitalizeEs(value: string): string {
  if (!value) return value;
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** Fecha del finde para la lista de RRHH: "Sábado 12 de septiembre" (sin año). */
function formatModalDate(iso: string): string {
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  const raw = new Intl.DateTimeFormat("es", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(parsed);
  return capitalizeEs(raw);
}

/** Hora corta HH:MM desde un ISO de Turso (solo informativo en UI).
 *  Nunca se muestra el ISO crudo: si no parsea, se omite la hora. */
function formatShortTime(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat("es", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(parsed);
  } catch {
    return null;
  }
}

/** Hora corta HH:MM para el pill "Guardado" local (tras Guardar). */
function formatSavedTime(date: Date): string {
  try {
    return new Intl.DateTimeFormat("es", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(date);
  } catch {
    return "";
  }
}

/* Drag ids: pool chips are `pool:<key>` (suffix `#sab`/`#dom` when the same
   person renders in both pool columns so ids stay unique),
   assigned cells are `slot:<YYYY-MM-DD>:<key>`, empty cells are
   `cell:<YYYY-MM-DD>:<index>`, column footers are `drop:<date>`,
   pool return is `drop:pool`. */
function poolDragId(key: string, cell?: "sab" | "dom"): string {
  return cell ? `pool:${key}#${cell}` : `pool:${key}`;
}

function slotDragId(date: string, key: string): string {
  return `slot:${date}:${key}`;
}

function columnDropId(date: string): string {
  return `drop:${date}`;
}

function cellDropId(date: string, index: number): string {
  return `cell:${date}:${index}`;
}

type ParsedActive =
  | { kind: "pool"; key: string }
  | { kind: "slot"; date: string; key: string };

function parseDragId(id: string): ParsedActive | null {
  if (id.startsWith("pool:")) {
    const remainder = id.slice(5).split("#")[0];
    if (!remainder) return null;
    return { kind: "pool", key: remainder };
  }
  if (id.startsWith("slot:")) {
    const rest = id.slice(5);
    const date = rest.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || rest[10] !== ":") return null;
    return { kind: "slot", date, key: rest.slice(11) };
  }
  return null;
}

type ParsedOver =
  | { kind: "pool" }
  | { kind: "column"; date: string }
  | { kind: "cell"; date: string; index: number }
  | { kind: "slot"; date: string; key: string };

function parseOverId(id: string): ParsedOver | null {
  if (id === DROP_POOL) return { kind: "pool" };
  if (id.startsWith("cell:")) {
    const rest = id.slice(5);
    const date = rest.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || rest[10] !== ":") return null;
    const index = Number(rest.slice(11));
    if (!Number.isInteger(index) || index < 0) return null;
    return { kind: "cell", date, index };
  }
  if (id.startsWith("drop:")) {
    const date = id.slice(5);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
    return { kind: "column", date };
  }
  const slot = parseDragId(id);
  if (slot?.kind === "slot")
    return { kind: "slot", date: slot.date, key: slot.key };
  return null;
}

export type PoolRow = {
  sab: GuardiasCandidate | null;
  dom: GuardiasCandidate | null;
};

/** Pool presence: which columns a candidate belongs to. Supervisors with
 *  choice none/conflict render in both columns (always available). */
function poolPresence(candidate: GuardiasCandidate): {
  sab: boolean;
  dom: boolean;
} {
  if (candidate.choice === "both") return { sab: true, dom: true };
  if (candidate.choice === "saturday") return { sab: true, dom: false };
  if (candidate.choice === "sunday") return { sab: false, dom: true };
  if (candidate.isSupervisor) return { sab: true, dom: true };
  return { sab: false, dom: false };
}

/** Valid drop days for a real choice: saturday -> [sab], sunday -> [dom],
 *  both -> [sab, dom], none/conflict + supervisor -> [sab, dom] (preloaded),
 *  none/conflict without supervisor (Otros) -> [] (stays blocked). */
function validDaysForCandidate(
  candidate: GuardiasCandidate | undefined,
  saturdayDate: string,
  sundayDate: string,
): string[] {
  if (!candidate || candidate.personId === null) return [];
  if (candidate.choice === "saturday") return [saturdayDate];
  if (candidate.choice === "sunday") return [sundayDate];
  if (candidate.choice === "both") return [saturdayDate, sundayDate];
  if (candidate.isSupervisor) return [saturdayDate, sundayDate];
  return [];
}

/** Neutral Spanish message when the target day is not allowed. */
function availabilityMessage(
  validDays: string[],
  saturdayDate: string,
  sundayDate: string,
): string {
  if (validDays.length === 1 && validDays[0] === saturdayDate)
    return "Solo anotado en sábado";
  if (validDays.length === 1 && validDays[0] === sundayDate)
    return "Solo anotado en domingo";
  return "Solo anotado sábado/domingo";
}

function formatHistoryDate(iso: string): string {
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  return new Intl.DateTimeFormat("es", {
    weekday: "short",
    day: "numeric",
    month: "short",
    year: "numeric",
    timeZone: "UTC",
  }).format(parsed);
}

/** ⋮ menu with on-demand guard history (last assignments).
 *  The trigger is a real button isolated from drag (listeners live only on
 *  the grip handle; here we only stopPropagation, never preventDefault, so
 *  the click always reaches setOpen). Content renders in a portal with fixed
 *  positioning because pool/lineup chips use overflow-hidden (floating
 *  style) and panel scroll containers would clip an absolute menu. */
function CandidateHistoryMenu({
  personId,
  displayName,
}: {
  personId: string | null;
  displayName: string;
}) {
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [dates, setDates] = useState<string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  function placePanel() {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = 256;
    const left = Math.max(
      8,
      Math.min(rect.right - width, window.innerWidth - width - 8),
    );
    setPos({ top: rect.bottom + 4, left });
  }
  useEffect(() => {
    if (!open) return;
    placePanel();
    function handleReposition() {
      placePanel();
    }
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    window.addEventListener("scroll", handleReposition, true);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("keydown", handleKey);
    return () => {
      window.removeEventListener("scroll", handleReposition, true);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("keydown", handleKey);
    };
  }, [open]);
  if (!personId) return null;
  async function handleShowHistory() {
    if (loading || (dates !== null && error === null)) return;
    setLoading(true);
    setError(null);
    try {
      const result = await getGuardHistoryAction(personId as string, 10);
      if (result.ok) setDates(result.dates ?? []);
      else setError(result.error ?? "No se pudo cargar el historial");
    } catch {
      setError("No se pudo cargar el historial");
    } finally {
      setLoading(false);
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
          event.stopPropagation();
          if (!open) placePanel();
          setOpen((value) => !value);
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
                style={
                  pos
                    ? { top: pos.top, left: pos.left }
                    : { top: 0, left: 0, visibility: "hidden" }
                }
                className="fixed z-50 flex w-64 flex-col gap-1 rounded-lg border border-foreground/10 bg-popover p-2 text-left shadow-lg"
              >
                <span className="truncate px-1 text-xs font-semibold text-foreground">
                  {displayName}
                </span>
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
                        event.stopPropagation();
                        void handleShowHistory();
                      }}
                      className="flex items-center gap-1.5 rounded-md px-1.5 py-1.5 text-left text-sm hover:bg-muted disabled:opacity-60"
                    >
                      <HistoryIcon aria-hidden className="size-3.5" />
                      {loading
                        ? "Cargando historial…"
                        : error
                          ? "Reintentar historial"
                          : "Ver historial"}
                    </button>
                    {error ? (
                      <span className="px-1 text-xs text-destructive">
                        {error}
                      </span>
                    ) : null}
                    <button
                      type="button"
                      draggable={false}
                      data-no-dnd="true"
                      onPointerDown={(event) => event.stopPropagation()}
                      onTouchStart={(event) => event.stopPropagation()}
                      onMouseDown={(event) => event.stopPropagation()}
                      onClick={(event) => {
                        event.stopPropagation();
                        setOpen(false);
                      }}
                      className="rounded-md px-1.5 py-1 text-left text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
                    >
                      Cerrar
                    </button>
                  </span>
                ) : (
                  <span className="flex flex-col gap-1">
                    <span className="px-1 text-[11px] font-medium text-muted-foreground">
                      Últimas guardias ·{" "}
                      {dates.length === 0 ? "sin registros" : `${dates.length}`}
                    </span>
                    {dates.length === 0 ? (
                      <span className="px-1 text-xs text-muted-foreground">
                        Sin guardias previas registradas.
                      </span>
                    ) : (
                      <ul className="flex max-h-44 flex-col gap-0.5 overflow-auto">
                        {dates.map((date) => (
                          <li
                            key={date}
                            className="rounded px-1 py-0.5 text-xs text-foreground tabular-nums"
                          >
                            {formatHistoryDate(date)}
                            <span className="ml-1 font-mono text-[10px] text-muted-foreground">
                              {date}
                            </span>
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
                        event.stopPropagation();
                        setOpen(false);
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
  );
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
  remoteOrigin,
  conflict,
  otherDayAssigned,
}: {
  dragId: string;
  name: string;
  personId: string | null;
  workedLastWeekend: boolean;
  locked: boolean;
  /** El par está arrastrando desde esta ficha (espejo remoto): silueta dashed sin colapso. */
  remoteOrigin?: boolean;
  /** Reaccionó con más de un emoji de día: revisar antes de asignar. */
  conflict?: boolean;
  /** Ya asignada al OTRO día: tinte verde sutil, solo ayuda visual (no bloquea). */
  otherDayAssigned?: boolean;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: dragId,
    disabled: locked,
  });
  // Origen flotante tipo Swapy (referencia visual, sin migrar de dnd-kit):
  // mientras la card viaja en el DragOverlay, el origen queda como hueco
  // dashed con silueta (misma altura min-h-11, sin colapso). Al soltar
  // afuera o cancelar, el DragOverlay anima de vuelta (dropAnimation).
  if (isDragging) {
    return (
      <div
        ref={setNodeRef}
        aria-hidden
        className="flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg bg-muted/30 px-4 py-2 text-[15px] leading-5 text-muted-foreground outline-1 outline-dashed outline-zinc-400/70 transition-colors"
      >
        <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground/50">
          <GripVertical aria-hidden className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate">{name}</span>
      </div>
    );
  }
  return (
    <div
      ref={setNodeRef}
      title={locked ? "Vinculá a esta persona antes de asignar" : name}
      aria-disabled={locked}
      className={cn(
        "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border-0 bg-background px-4 py-2 text-[15px] leading-5 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_20px_-10px_rgb(0_0_0/0.18)] transition-colors",
        locked ? "cursor-not-allowed opacity-55" : "hover:bg-muted/50",
        otherDayAssigned &&
          "bg-emerald-500/10 text-emerald-700 ring-1 ring-emerald-500/40 dark:text-emerald-300",
        remoteOrigin &&
          "bg-muted/30 text-muted-foreground outline-1 outline-dashed outline-zinc-400/70",
      )}
    >
      <button
        type="button"
        aria-label={`Arrastrar a ${name}`}
        title={
          locked
            ? "Vinculá a esta persona antes de asignar"
            : `Arrastrar a ${name}`
        }
        disabled={locked}
        {...(locked ? {} : attributes)}
        {...(locked ? {} : listeners)}
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded",
          locked
            ? "cursor-not-allowed text-muted-foreground/40"
            : "cursor-grab touch-none text-muted-foreground/70 hover:text-foreground active:cursor-grabbing",
        )}
      >
        <GripVertical aria-hidden className="size-4" />
      </button>
      <span className="min-w-0 flex-1 break-words whitespace-normal line-clamp-2 leading-tight">
        {name}
      </span>
      {conflict ? (
        <span
          title="Reaccionó con más de una opción — revisar antes de asignar"
          className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
        >
          Revisar
        </span>
      ) : null}
      <span
        aria-label={
          workedLastWeekend
            ? "Trabajó el fin de semana pasado"
            : "No trabajó el fin de semana pasado"
        }
        title={
          workedLastWeekend
            ? "Trabajó el fin de semana pasado"
            : "No trabajó el fin de semana pasado"
        }
        className={cn(
          "size-2 shrink-0 rounded-full",
          workedLastWeekend
            ? "bg-emerald-500 dark:bg-emerald-400"
            : "bg-muted-foreground/30",
        )}
      />
      <CandidateHistoryMenu personId={personId} displayName={name} />
      {locked ? (
        <span className="shrink-0 text-[10px] font-medium text-muted-foreground">
          Falta vincular
        </span>
      ) : null}
    </div>
  );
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
  xPct: number;
  yPct: number;
  name: string;
  accent: string;
  updatedAt: number;
  fading: boolean;
  /** Nombre del candidato arrastrado por este par (ghost anclado al cursor). */
  ghostName?: string | null;
  /** El ghost cae en día no permitido (borde fiel en rojo). */
  ghostInvalid?: boolean;
}) {
  const nodeRef = useRef<HTMLSpanElement | null>(null);
  const targetRef = useRef({ x: xPct, y: yPct });
  const posRef = useRef({ x: xPct, y: yPct });
  const velRef = useRef({ x: 0, y: 0 });
  const lastSeenRef = useRef(updatedAt);
  const prevPropRef = useRef({ x: xPct, y: yPct, t: 0 });

  useEffect(() => {
    const now = performance.now();
    const prev = prevPropRef.current;
    if (prev.t !== 0) {
      const dt = Math.max(1, now - prev.t);
      const rawVx = (xPct - prev.x) / dt;
      const rawVy = (yPct - prev.y) / dt;
      const speed = Math.hypot(rawVx, rawVy);
      const scale = speed > 0.6 ? 0.6 / speed : 1;
      velRef.current = { x: rawVx * scale, y: rawVy * scale };
    }
    targetRef.current = { x: xPct, y: yPct };
    prevPropRef.current = { x: xPct, y: yPct, t: now };
    lastSeenRef.current = updatedAt;
  }, [xPct, yPct, updatedAt]);

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    const tick = (now: number) => {
      const dtMs = Math.min(64, Math.max(1, now - last));
      last = now;
      const pos = posRef.current;
      const target = targetRef.current;
      // Lerp ~0.25 por frame a 60fps, independiente del frame-rate.
      const factor = 1 - Math.pow(1 - 0.25, dtMs / 16.7);
      pos.x += (target.x - pos.x) * factor;
      pos.y += (target.y - pos.y) * factor;
      // Gap de red: se extrapola el último vector (con decaimiento) para
      // no congelar; al volver la señal el lerp reconverge solo.
      // Clamp al tablero: nunca se escapa de la pantalla.
      const gap = Date.now() - lastSeenRef.current;
      if (gap > 150 && gap < 4000) {
        pos.x = Math.max(
          -5,
          Math.min(105, pos.x + velRef.current.x * dtMs * 0.6),
        );
        pos.y = Math.max(
          -5,
          Math.min(105, pos.y + velRef.current.y * dtMs * 0.6),
        );
        velRef.current.x *= 0.98;
        velRef.current.y *= 0.98;
      }
      const node = nodeRef.current;
      if (node) {
        node.style.left = `${pos.x}%`;
        node.style.top = `${pos.y}%`;
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);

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
      <svg
        width="14"
        height="14"
        viewBox="0 0 18 18"
        className="-translate-x-px -translate-y-px drop-shadow-sm"
      >
        <path
          d="M2 1.5 2 13.2 5.8 10.1 8 14.5 10.2 13.4 8 9.1 12 9.1Z"
          fill={accent}
          stroke="#fff"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
      </svg>
      <span className="absolute bottom-full left-2 mb-1 inline-flex max-w-28 items-center gap-1 rounded-full bg-zinc-900/80 px-1.5 py-0.5 text-[10px] font-medium text-white shadow">
        <span
          aria-hidden
          className="size-1.5 shrink-0 rounded-full"
          style={{ backgroundColor: accent }}
        />
        <span className="truncate">{name}</span>
      </span>
      {ghostName ? (
        <span className="absolute top-4 left-3 block max-w-56">
          <span
            className={cn(
              "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border bg-background px-4 py-2 text-[15px] leading-5 text-foreground shadow-md dark:border-zinc-800",
              ghostInvalid === true
                ? "border-destructive/60 text-destructive"
                : "border-zinc-200",
            )}
          >
            <span className="min-w-0 flex-1 truncate">{ghostName}</span>
          </span>
        </span>
      ) : null}
    </span>
  );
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
  remoteOrigin,
  conflict,
}: {
  id: string;
  personKey: string;
  name: string;
  workedLastWeekend: boolean;
  bothDays?: boolean;
  isSupervisor?: boolean;
  isOnDuty?: boolean;
  onToggleOnDuty?: () => void;
  onRemove: () => void;
  /** Resaltado breve del fantasma de arrastre ajeno (pulso esmeralda 1s). */
  pulsing?: boolean;
  /** El par tiene su ghost sobre esta celda (espejo de arrastre ajeno). */
  remoteOver?: boolean;
  /** El ghost remoto cae en día no permitido (espejo inválido). */
  remoteInvalid?: boolean;
  /** El par está arrastrando DESDE esta celda (origen remoto): silueta dashed. */
  remoteOrigin?: boolean;
  /** Reaccionó con más de un emoji de día: revisar antes de confirmar. */
  conflict?: boolean;
}) {
  const locked = !isLinkedKey(personKey);
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    id,
    disabled: locked,
  });
  // Origen flotante tipo Swapy (referencia visual, sin migrar de dnd-kit):
  // la card viaja en el DragOverlay; el origen queda como placeholder
  // dashed con silueta a altura fija (sin colapso, sin reordenar DOM).
  // Se ignora el transform del activo para que el hueco quede fijo;
  // los demás items animan el swap con la transition de useSortable (FLIP).
  if (isDragging) {
    return (
      <div
        ref={setNodeRef}
        aria-hidden
        className="flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg bg-muted/30 px-4 py-2 text-[15px] leading-5 text-muted-foreground outline-1 outline-dashed outline-zinc-400/70 transition-colors"
      >
        <span className="flex size-7 shrink-0 items-center justify-center text-muted-foreground/50">
          <GripVertical aria-hidden className="size-4" />
        </span>
        <span className="min-w-0 flex-1 truncate">{name}</span>
      </div>
    );
  }
  return (
    <div
      ref={setNodeRef}
      style={{
        transform: transform
          ? `translate3d(${transform.x}px, ${transform.y}px, 0)`
          : undefined,
        transition,
      }}
      className={cn(
        "flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border-0 bg-background px-4 py-2 text-[15px] leading-5 shadow-[0_1px_2px_rgb(0_0_0/0.06),0_8px_20px_-10px_rgb(0_0_0/0.18)] transition-colors",
        isOnDuty && "bg-sky-100 hover:bg-sky-200/70 dark:bg-sky-950/50",
        locked ? "opacity-55" : !isOnDuty && "hover:bg-muted/50",
        pulsing && "animate-pulse ring-2 ring-emerald-400/80",
        remoteOver && !remoteInvalid && "ring-2 ring-zinc-400/70",
        remoteOver && remoteInvalid && "ring-2 ring-destructive/70",
        remoteOrigin &&
          !remoteOver &&
          "bg-muted/30 text-muted-foreground outline-1 outline-dashed outline-zinc-400/70",
      )}
    >
      <button
        type="button"
        aria-label={`Arrastrar a ${name}`}
        title={
          locked
            ? "Vinculá a esta persona antes de mover"
            : `Arrastrar a ${name}`
        }
        disabled={locked}
        {...attributes}
        {...listeners}
        className={cn(
          "flex size-7 shrink-0 items-center justify-center rounded",
          locked
            ? "cursor-not-allowed text-muted-foreground/40"
            : "cursor-grab touch-none text-muted-foreground/70 hover:text-foreground active:cursor-grabbing",
        )}
      >
        <GripVertical aria-hidden className="size-4" />
      </button>
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      {conflict ? (
        <span
          title="Reaccionó con más de una opción — revisar antes de confirmar"
          className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
        >
          Revisar
        </span>
      ) : null}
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
            event.stopPropagation();
            onToggleOnDuty();
          }}
          aria-pressed={isOnDuty === true}
          aria-label={
            isOnDuty
              ? `Quitar de guardia a ${name}`
              : `Marcar de guardia a ${name}`
          }
          title={
            isOnDuty
              ? `De guardia — clic para quitar (${name})`
              : `Marcar de guardia (${name})`
          }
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
        aria-label={
          workedLastWeekend
            ? "Trabajó el fin de semana pasado"
            : "No trabajó el fin de semana pasado"
        }
        title={
          workedLastWeekend
            ? "Trabajó el fin de semana pasado"
            : "No trabajó el fin de semana pasado"
        }
        className={cn(
          "size-2 shrink-0 rounded-full",
          workedLastWeekend
            ? "bg-emerald-500 dark:bg-emerald-400"
            : "bg-muted-foreground/30",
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
          event.stopPropagation();
          onRemove();
        }}
        aria-label={`Quitar a ${name}`}
        title={`Quitar a ${name}`}
        className="flex size-7 shrink-0 items-center justify-center rounded-full text-sm text-muted-foreground hover:bg-muted hover:text-destructive"
      >
        ×
      </button>
    </div>
  );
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
  dropId: string;
  highlight: boolean;
  /** Día no permitido para el arrastre actual (sin highlight válido). */
  invalid?: boolean;
  /** El par tiene su ghost sobre esta celda (espejo de arrastre ajeno). */
  remoteOver?: boolean;
  /** El ghost remoto cae en día no permitido. */
  remoteInvalid?: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dropId });
  const showValid = highlight || (isOver && !invalid);
  const showLocalInvalid = isOver && invalid === true;
  const showRemoteInvalid = remoteOver === true && remoteInvalid === true;
  const showRemote = remoteOver === true && !showRemoteInvalid;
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
        {showValid
          ? "Soltá acá"
          : showLocalInvalid || showRemoteInvalid
            ? "No disponible"
            : "Sin asignar"}
      </span>
    </div>
  );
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
  pulseCells,
  remoteOverId,
  remoteOverInvalid,
  remoteOriginSlotId,
}: {
  saturdayDate: string;
  sundayDate: string;
  saturdayWeekday: string;
  saturdayLabel: string;
  sundayWeekday: string;
  sundayLabel: string;
  rows: LineupRow[];
  quotaSab: number;
  quotaDom: number;
  candidatesById: Map<string, GuardiasCandidate>;
  highlightSab: "idle" | "valid" | "invalid";
  highlightDom: "idle" | "valid" | "invalid";
  onRemoveCell: (date: string, key: string) => void;
  isOnDuty: (date: string, key: string) => boolean;
  onToggleOnDuty: (date: string, key: string) => void;
  /** Celdas convergentes con pulso remoto (`sab:<índice>` / `dom:<índice>`, se limpia en 1s). */
  pulseCells?: Set<string>;
  /** Id del droppable donde el par tiene su ghost (espejo de arrastre ajeno). */
  remoteOverId?: string | null;
  /** El ghost remoto cae en día no permitido (espejo inválido). */
  remoteOverInvalid?: boolean;
  /** Slot del que el par está arrastrando (`slot:<fecha>:<clave>`, origen remoto). */
  remoteOriginSlotId?: string | null;
}) {
  const sabCount = rows.filter((row) => row.sab !== null).length;
  const domCount = rows.filter((row) => row.dom !== null).length;
  const sabFull = sabCount >= quotaSab;
  const domFull = domCount >= quotaDom;
  const sabActive = highlightSab !== "idle";
  const domActive = highlightDom !== "idle";
  const sabSortable = useMemo(
    () =>
      rows.flatMap((row) =>
        row.sab ? [slotDragId(saturdayDate, row.sab)] : [],
      ),
    [rows, saturdayDate],
  );
  const domSortable = useMemo(
    () =>
      rows.flatMap((row) => (row.dom ? [slotDragId(sundayDate, row.dom)] : [])),
    [rows, sundayDate],
  );
  const allSortable = useMemo(
    () => [...sabSortable, ...domSortable],
    [sabSortable, domSortable],
  );
  const { setNodeRef: setSabFooterRef, isOver: isSabFooterOver } = useDroppable(
    { id: columnDropId(saturdayDate) },
  );
  const { setNodeRef: setDomFooterRef, isOver: isDomFooterOver } = useDroppable(
    { id: columnDropId(sundayDate) },
  );
  function cellName(key: string): string {
    const candidate = candidatesById.get(key);
    if (candidate) return candidate.displayName;
    return key.startsWith("p:") ? key.slice(2) : key.slice(2);
  }
  function renderCell(
    date: string,
    key: string | null,
    rowIndex: number,
    highlight: "idle" | "valid" | "invalid",
  ) {
    const dayPrefix = date === saturdayDate ? "sab" : "dom";
    const sharedCellId = `${dayPrefix}:${rowIndex}`;
    if (key) {
      const candidate = candidatesById.get(key);
      const slotId = slotDragId(date, key);
      const isRemoteOver = remoteOverId === slotId;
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
          pulsing={pulseCells?.has(sharedCellId) === true}
          remoteOver={isRemoteOver}
          remoteInvalid={isRemoteOver && remoteOverInvalid === true}
          remoteOrigin={remoteOriginSlotId === slotId}
          conflict={candidate?.conflict ?? false}
        />
      );
    }
    const cellId = cellDropId(date, rowIndex);
    const isCellRemoteOver = remoteOverId === cellId;
    return (
      <EmptyCell
        dropId={cellId}
        highlight={
          highlight === "valid" || pulseCells?.has(sharedCellId) === true
        }
        invalid={highlight === "invalid"}
        remoteOver={isCellRemoteOver}
        remoteInvalid={isCellRemoteOver && remoteOverInvalid === true}
      />
    );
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
            {saturdayWeekday}{" "}
            <span className="font-normal text-muted-foreground tabular-nums">
              · {saturdayLabel}
            </span>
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
            {sundayWeekday}{" "}
            <span className="font-normal text-muted-foreground tabular-nums">
              · {sundayLabel}
            </span>
          </p>
          <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
            {domCount}/{quotaDom}
          </span>
        </div>
      </div>
      <SortableContext
        items={allSortable}
        strategy={verticalListSortingStrategy}
      >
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
                    : remoteOverId === columnDropId(saturdayDate) &&
                        remoteOverInvalid === true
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
                  : remoteOverId === columnDropId(saturdayDate) &&
                      remoteOverInvalid === true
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
                    : remoteOverId === columnDropId(sundayDate) &&
                        remoteOverInvalid === true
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
                  : remoteOverId === columnDropId(sundayDate) &&
                      remoteOverInvalid === true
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
  );
}

/** Right-side pool panel: search + aligned Sábado | Domingo grid + return drop zone.
 *  Same person both days shows ONCE on Saturday. Green means one thing only:
 *  already assigned to the other day. Empty cells render "–" floating.
 *  Supervisors are integrated into the grid, draggable, with no visible badge.
 *  Headers are plain text, no outer card. On desktop the rows scroll inside
 *  (the panel matches the lineup height). */
function PoolPanel({
  query,
  onQueryChange,
  poolRows,
  sabCount,
  domCount,
  otherGroup,
  assignedSab,
  assignedDom,
  highlightReturn,
  remoteOverReturn,
  remoteOriginKey,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  poolRows: PoolRow[];
  sabCount: number;
  domCount: number;
  otherGroup: GuardiasCandidate[];
  /** Claves asignadas por día: marcan la ficha del OTRO día como "ya elegida". */
  assignedSab: string[];
  assignedDom: string[];
  highlightReturn: boolean;
  /** El par tiene su ghost sobre la zona de retorno (espejo de arrastre ajeno). */
  remoteOverReturn?: boolean;
  /** Clave (`p:…`/`s:…`) que el par está arrastrando desde el pool (origen remoto). */
  remoteOriginKey?: string | null;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: DROP_POOL });
  const assignedSabSet = useMemo(() => new Set(assignedSab), [assignedSab]);
  const assignedDomSet = useMemo(() => new Set(assignedDom), [assignedDom]);
  function renderPoolCell(
    candidate: GuardiasCandidate | null,
    cell: "sab" | "dom",
  ) {
    if (!candidate) {
      return (
        <div
          aria-hidden
          className="flex min-h-9 min-w-0 items-center justify-center overflow-hidden rounded-lg border-0 bg-muted/40 text-sm text-muted-foreground/60 shadow-[0_1px_2px_rgb(0_0_0/0.05),0_8px_20px_-12px_rgb(0_0_0/0.15)]"
        >
          –
        </div>
      );
    }
    const key = keyForCandidate(candidate);
    const assignedOtherDay =
      cell === "sab" ? assignedDomSet.has(key) : assignedSabSet.has(key);
    return (
      <PoolChip
        dragId={poolDragId(key, cell)}
        name={candidate.displayName}
        personId={candidate.personId}
        workedLastWeekend={candidate.workedLastWeekend}
        locked={candidate.personId === null}
        remoteOrigin={remoteOriginKey === key}
        conflict={candidate.conflict}
        otherDayAssigned={assignedOtherDay}
      />
    );
  }
  return (
    <div
    ref={setNodeRef}
    className="flex min-w-0 flex-col gap-3 lg:h-full lg:min-h-0"
  >
      <div className="mb-1 flex min-w-0 shrink-0 items-center justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-sm font-semibold text-foreground">
          Candidatos
        </p>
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
      <div className="relative shrink-0">
        <Search
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          type="search"
          value={query}
          onChange={(event) => onQueryChange(event.target.value)}
          placeholder="Buscar candidato…"
          aria-label="Buscar candidatos por nombre"
          className="h-8 pl-8"
        />
      </div>
      <div className="flex min-w-0 shrink-0 flex-col gap-2">
        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 px-1">
          <div className="flex min-w-0 items-baseline justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
              Sábado
            </p>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {sabCount}
            </span>
          </div>
          <div className="flex min-w-0 items-baseline justify-between gap-2">
            <p className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
              Domingo
            </p>
            <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
              {domCount}
            </span>
          </div>
        </div>
      </div>
      <div className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
        {poolRows.length === 0 ? (
          <p className="px-1 py-4 text-center text-xs text-muted-foreground">
            Sin candidatos para mostrar.
          </p>
        ) : (
          <ul className="flex flex-col gap-2">
            {poolRows.map((row) => (
              <li
                key={`pool-row-${row.sab ? keyForCandidate(row.sab) : "empty"}-${row.dom ? keyForCandidate(row.dom) : "empty"}`}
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
            <span className="font-normal text-muted-foreground tabular-nums">
              {otherGroup.length}
            </span>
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
                  <span
                    className="min-w-0 flex-1 break-words whitespace-normal line-clamp-2 leading-tight"
                    title={candidate.displayName}
                  >
                    {candidate.displayName}
                  </span>
                  {candidate.conflict ? (
                    <span
                      title="Reaccionó con más de una opción — revisar antes de asignar"
                      className="shrink-0 rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
                    >
                      Revisar
                    </span>
                  ) : null}
                  <span
                    aria-label={
                      candidate.workedLastWeekend
                        ? "Trabajó el fin de semana pasado"
                        : "No trabajó el fin de semana pasado"
                    }
                    title={
                      candidate.workedLastWeekend
                        ? "Trabajó el fin de semana pasado"
                        : "No trabajó el fin de semana pasado"
                    }
                    className={cn(
                      "size-2 shrink-0 rounded-full",
                      candidate.workedLastWeekend
                        ? "bg-emerald-500 dark:bg-emerald-400"
                        : "bg-muted-foreground/30",
                    )}
                  />
                  <CandidateHistoryMenu
                    personId={candidate.personId}
                    displayName={candidate.displayName}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </div>
  );
}

/** Static placeholder rendered on the server and before hydration completes.
 *  Contains zero dnd-kit hooks (no DndContext/useDraggable/useDroppable), so
 *  the server HTML never includes generated announcer ids like
 *  DndDescribedBy-2 vs DndDescribedBy-3. The interactive board mounts only
 *  after `mounted` becomes true on the client. Layout mirrors the board grid
 *  (floating rows, no cards) to avoid layout shift. */
function BoardDndFallback({
  lineupRows,
  poolRows,
}: {
  lineupRows: number;
  poolRows: number;
}) {
  const lineupCount = Math.max(12, Math.min(lineupRows, 20));
  const poolCount = Math.max(4, Math.min(poolRows, 12));
  return (
    <div
      className="grid w-full max-w-none grid-cols-1 items-start gap-8 lg:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)]"
      aria-busy="true"
      aria-label="Cargando tablero"
    >
      <section aria-label="Armado" className="flex min-w-0 flex-col">
        <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-base font-semibold tracking-tight text-foreground">
            Armado
          </h2>
        </div>
        <div className="flex flex-1 flex-col gap-2">
          {Array.from({ length: lineupCount }).map((_, index) => (
            <div
              key={`lineup-skeleton-${index}`}
              className="grid min-h-11 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4"
            >
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
            </div>
          ))}
          <p className="px-1 py-2 text-center text-xs text-muted-foreground">
            Cargando tablero…
          </p>
        </div>
      </section>
      <aside aria-label="Candidatos" className="flex min-w-0 flex-col">
        <p className="truncate text-sm font-semibold text-foreground">
          Candidatos
        </p>
        <div className="flex flex-col gap-2">
          {Array.from({ length: poolCount }).map((_, index) => (
            <div
              key={`pool-skeleton-${index}`}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4"
            >
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
              <div className="h-11 animate-pulse rounded-lg bg-muted/40" />
            </div>
          ))}
        </div>
      </aside>
    </div>
  );
}

export function GuardiasBoard(props: GuardiasBoardProps) {
  const router = useRouter();
  const { poll, candidates, viewer } = props;
  const [pending, startTransition] = useTransition();
  const [quotaSab, setQuotaSab] = useState(props.quotas.saturday);
  const [quotaDom, setQuotaDom] = useState(props.quotas.sunday);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [poolQuery, setPoolQuery] = useState("");
  const [mounted, setMounted] = useState(false);
  const [exporting, setExporting] = useState(false);
  useEffect(() => {
    // Client-only DnD gate: avoids dnd-kit announcer id mismatch (SSR vs client).
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMounted(true);
  }, []);
  const boardRef = useRef<HTMLDivElement | null>(null);
  const exportRef = useRef<HTMLDivElement | null>(null);
  /** Ref de la columna del armado: el pool iguala su altura en desktop. */
  const lineupRef = useRef<HTMLElement | null>(null);
  /** Altura del armado en desktop: tope del panel de candidatos. */
  const [lineupHeight, setLineupHeight] = useState<number | null>(null);
  /** Solo en desktop el pool se recorta con scroll interno. */
  const [isLg, setIsLg] = useState(false);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(TouchSensor, {
      activationConstraint: { delay: 200, tolerance: 6 },
    }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );
  useEffect(() => {
    const query = window.matchMedia("(min-width: 1024px)");
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setIsLg(query.matches);
    const update = (event: MediaQueryListEvent) => setIsLg(event.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  // El pool mide lo mismo que el armado y scrollea adentro (desktop).
  useEffect(() => {
    if (!isLg) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setLineupHeight(null);
      return;
    }
    const element = lineupRef.current;
    if (!element) return;
    const observer = new ResizeObserver(() => {
      const height = element.offsetHeight;
      setLineupHeight((previous) => (previous === height ? previous : height));
    });
    observer.observe(element);
    setLineupHeight(element.offsetHeight);
    return () => observer.disconnect();
  }, [isLg]);
  const [manualChoice, setManualChoice] = useState("both");
  const [manualPersonId, setManualPersonId] = useState("");
  const [manualQuery, setManualQuery] = useState("");
  const [manualOpen, setManualOpen] = useState(false);

  const saturdayDate = props.dates.saturday;
  const sundayDate = props.dates.sunday;
  const saturdayHeading = formatDayHeading(saturdayDate);
  const sundayHeading = formatDayHeading(sundayDate);

  // Sala única en la VPS: selectedCelula queda solo para carga inicial
  // agregada (alta de candidatos, form de canal); no fragmenta el canal.
  const realtime = useGuardiasRealtime({
    currentUserId: viewer.id,
    currentUserName: viewer.name,
    containerRef: boardRef,
  });

  const isDragging = activeId !== null;
  /** Hora del último Guardar propio (pill "Guardado · HH:MM", solo sesión). */
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  /** Modal "Texto para RRHH": lista plana de asignados (nombre + email + día). */
  const [rosterOpen, setRosterOpen] = useState(false);
  const [rosterCopied, setRosterCopied] = useState(false);

  /**
   * Grilla global convergente (fuente única): celdas estables
   * `sab:<índice>` / `dom:<índice>` con `{personKey|null, v, actorName}` +
   * on-duty por `fecha|clave`. Todos los clientes parten del MISMO snapshot
   * (Guardado + borrador global) y aplican el MISMO log de ops por LWW →
   * misma vista. Sin filas propias/ajenas, sin pendientes, sin fusionados.
   */
  const initialSnapshot = props.initialDraft ?? null;
  const initialVersion: CellVersion = useMemo(
    () => ({
      lamport: Number(initialSnapshot?.version ?? 0) || 0,
      actor: initialSnapshot?.updatedBy ?? "baseline",
    }),
    // Snapshot inicial: solo montaje (las props frescas convergen por ops + refresh).
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );
  const initialActorName = initialSnapshot?.updatedByName ?? "Guardado";
  const [cells, setCells] = useState<Map<string, CellState>>(() => {
    if (
      initialSnapshot &&
      Array.isArray(initialSnapshot.rows) &&
      initialSnapshot.rows.length > 0
    ) {
      const cleanRows = initialSnapshot.rows.map((row) => ({
        sab: typeof row?.sab === "string" ? row.sab : null,
        dom: typeof row?.dom === "string" ? row.dom : null,
      }));
      return snapshotRowsToCells(cleanRows, initialVersion, initialActorName);
    }
    const packed = packKeysToRows(
      props.initialAssignments.saturday,
      props.initialAssignments.sunday,
      props.quotas.saturday,
      props.quotas.sunday,
    );
    return snapshotRowsToCells(
      packed,
      { lamport: 0, actor: "baseline" },
      "Guardado",
    );
  });
  const [onDutyMap, setOnDutyMap] = useState<Map<string, OnDutyState>>(() => {
    if (initialSnapshot && Array.isArray(initialSnapshot.onDutyKeys)) {
      const keys = initialSnapshot.onDutyKeys.filter(
        (key): key is string => typeof key === "string" && key.length > 0,
      );
      return snapshotDutyToMap(keys, initialVersion, initialActorName);
    }
    const keys = [
      ...(props.initialOnDuty?.saturday ?? []).map(
        (key) => `${props.dates.saturday}|${key}`,
      ),
      ...(props.initialOnDuty?.sunday ?? []).map(
        (key) => `${props.dates.sunday}|${key}`,
      ),
    ];
    return snapshotDutyToMap(
      keys,
      { lamport: 0, actor: "baseline" },
      "Guardado",
    );
  });
  /** Baseline persistido (último Guardar conocido): la grilla se compara
   *  contra esto para calcular `dirty`. Se actualiza al guardar (propio o
   *  remoto, con el snapshot que viaja en `client-saved`) sin re-render RSC. */
  const [baseline, setBaseline] = useState<SavedBaseline>(() => ({
    sab: props.initialAssignments.saturday,
    dom: props.initialAssignments.sunday,
    duty: [
      ...(props.initialOnDuty?.saturday ?? []).map(
        (key) => `${props.dates.saturday}|${key}`,
      ),
      ...(props.initialOnDuty?.sunday ?? []).map(
        (key) => `${props.dates.sunday}|${key}`,
      ),
    ],
    quotaSab: props.quotas.saturday,
    quotaDom: props.quotas.sunday,
  }));
  /** Tras un Guardar (propio o remoto) el borrador del server se limpió:
   *  se oculta la insignia de borrador ajeno sin necesidad de refresh. */
  const [draftCleared, setDraftCleared] = useState(false);

  /** Reloj Lamport local: cada op propia lo incrementa; las remotas lo avanzan. */
  const lamportRef = useRef<number>(Number(initialSnapshot?.version ?? 0) || 0);
  const draftPersistTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const lastPersistedSigRef = useRef<string | null>(null);
  const didInitPersistRef = useRef(false);
  /** Pausa del borrador mientras la ventana pierde el foco (blur). */
  const draftPausedRef = useRef(false);
  /** Ultimo payload pendiente para el flush al ocultar o cerrar. */
  const draftLatestRef = useRef<{
    sig: string;
    weekendKey: string;
    saturdayDate: string;
    sundayDate: string;
    sabKeys: string[];
    domKeys: string[];
    onDutyKeys: string[];
    rows: LineupRow[];
  } | null>(null);
  useEffect(() => {
    return () => {
      if (draftPersistTimerRef.current)
        clearTimeout(draftPersistTimerRef.current);
    };
  }, []);
  /** Pulso esmeralda 1s sobre la celda que movió el par (LWW ganador). */
  const [pulseCells, setPulseCells] = useState<Set<string>>(new Set());
  const pulseTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    };
  }, []);
  function flashRemoteCell(cellId: string) {
    if (pulseTimerRef.current) clearTimeout(pulseTimerRef.current);
    setPulseCells(new Set([cellId]));
    pulseTimerRef.current = setTimeout(() => {
      pulseTimerRef.current = null;
      setPulseCells(new Set());
    }, 1000);
  }
  /** Aviso efímero "X movió esta celda" (nunca banner permanente). */
  const [moverNotice, setMoverNotice] = useState<{
    actorName: string;
    cellId: string;
  } | null>(null);
  useEffect(() => {
    if (!moverNotice) return;
    const timer = setTimeout(() => setMoverNotice(null), 4000);
    return () => clearTimeout(timer);
  }, [moverNotice]);
  /** Snapshot global informativo (quién/cuándo), ya aplicado al montar. */
  const draftInfo = initialSnapshot
    ? {
        updatedBy: initialSnapshot.updatedBy,
        updatedByName: initialSnapshot.updatedByName,
        updatedAt: initialSnapshot.updatedAt,
        version: initialSnapshot.version,
      }
    : null;

  const candidatesById = useMemo(() => {
    const map = new Map<string, GuardiasCandidate>();
    for (const candidate of candidates) {
      map.set(keyForCandidate(candidate), candidate);
    }
    return map;
  }, [candidates]);

  function onDutyId(date: string, key: string): string {
    return `${date}|${key}`;
  }

  function isCellOnDuty(date: string, key: string): boolean {
    return onDutyMap.get(onDutyId(date, key))?.on === true;
  }

  function isSupervisorKey(key: string): boolean {
    return candidatesById.get(key)?.isSupervisor === true;
  }

  /** Día permitido según la encuesta real (day-guard determinista en todos). */
  function isAllowedKey(key: string | null, date: string): boolean {
    if (key === null) return true;
    const candidate = candidatesById.get(key);
    // Clave desconocida: sin datos para validar, se conserva.
    if (!candidate) return true;
    return validDaysForCandidate(candidate, saturdayDate, sundayDate).includes(
      date,
    );
  }

  /** Filas deterministas desde las celdas convergentes (misma función en todos). */
  const rows = useMemo(
    () => cellsToRows(cells, quotaSab, quotaDom),
    [cells, quotaSab, quotaDom],
  );

  const sabKeys = useMemo(
    () => rows.flatMap((row) => (row.sab ? [row.sab] : [])),
    [rows],
  );
  const domKeys = useMemo(
    () => rows.flatMap((row) => (row.dom ? [row.dom] : [])),
    [rows],
  );
  /** Flags de guardia activos (incluye huérfanos invisibles; el Guardar filtra). */
  const onDutyKeys = useMemo(() => {
    const set = new Set<string>();
    for (const [key, state] of onDutyMap) {
      if (state.on) set.add(key);
    }
    return set;
  }, [onDutyMap]);

  /** Lista de texto para RRHH: personas ASIGNADAS (incluye supervisores, sin
   *  filtrar), una línea por persona con nombre + email + día. Orden del
   *  armado (primero sábado, luego los solo-domingo). */
  const roster = useMemo(() => {
    const sabSet = new Set(sabKeys);
    const domSet = new Set(domKeys);
    const seen = new Set<string>();
    const people: Array<{ name: string; email: string | null; day: string }> =
      [];
    const pushKey = (key: string) => {
      if (!key.startsWith("p:")) return;
      const personId = key.slice(2);
      if (seen.has(personId)) return;
      seen.add(personId);
      const name = candidatesById.get(key)?.displayName ?? personId;
      const email = props.emailByPerson?.[personId] ?? null;
      const inSab = sabSet.has(key);
      const inDom = domSet.has(key);
      const day =
        inSab && inDom ? "Sábado y Domingo" : inSab ? "Sábado" : "Domingo";
      people.push({ name, email, day });
    };
    for (const key of sabKeys) pushKey(key);
    for (const key of domKeys) pushKey(key);
    return {
      people,
      label: `${formatModalDate(saturdayDate)} · ${formatModalDate(sundayDate)}`,
    };
  }, [
    sabKeys,
    domKeys,
    candidatesById,
    props.emailByPerson,
    saturdayDate,
    sundayDate,
  ]);

  const rosterText = useMemo(
    () =>
      [
        "Guardias fin de semana",
        roster.label,
        "",
        ...roster.people.map(
          (person) =>
            `- ${person.name} — ${person.email ?? "sin email"} — ${person.day}`,
        ),
      ].join("\n"),
    [roster],
  );

  /** Sucio global convergente: la grilla compartida vs el último Guardar + cupos. */
  const dirty = useMemo(() => {
    if (quotaSab !== baseline.quotaSab || quotaDom !== baseline.quotaDom)
      return true;
    const savedSab = new Set(baseline.sab);
    const savedDom = new Set(baseline.dom);
    if (sabKeys.length !== savedSab.size || domKeys.length !== savedDom.size)
      return true;
    for (const key of sabKeys) if (!savedSab.has(key)) return true;
    for (const key of domKeys) if (!savedDom.has(key)) return true;
    const savedDuty = new Set(baseline.duty);
    // Solo flags de celdas asignadas cuentan (igual que el Guardar).
    const assigned = new Set([...sabKeys, ...domKeys]);
    const currentDuty = new Set(
      [...onDutyKeys].filter((id) => {
        const sep = id.indexOf("|");
        const person = sep === -1 ? id : id.slice(sep + 1);
        return assigned.has(person);
      }),
    );
    const savedAssigned = new Set([...savedSab, ...savedDom]);
    const savedDutyFiltered = new Set(
      [...savedDuty].filter((id) => {
        const sep = id.indexOf("|");
        const person = sep === -1 ? id : id.slice(sep + 1);
        return savedAssigned.has(person);
      }),
    );
    if (currentDuty.size !== savedDutyFiltered.size) return true;
    for (const key of currentDuty) if (!savedDutyFiltered.has(key)) return true;
    return false;
  }, [sabKeys, domKeys, onDutyKeys, quotaSab, quotaDom, baseline]);

  function nextVersion(): CellVersion {
    lamportRef.current += 1;
    return { lamport: lamportRef.current, actor: viewer.id };
  }

  /**
   * Emite una op de celda por el mismo camino LWW que las remotas:
   * aplica optimista con su versión y la broadcastea; su eco se ignora.
   * Rechazo determinístico: day-guard + solo claves vinculadas.
   * Sin chequeo de duplicados acá: los callers ya evitan asignar dos veces
   * (pool) y el swap necesita sobrescribir (intercambio en dos ops); los
   * duplicados concurrentes convergen igual en todos y se resuelven al mover.
   */
  function emitSetCell(cellId: string, personKey: string | null) {
    const parsed = parseCellId(cellId);
    if (!parsed) return;
    const date = parsed.day === "sab" ? saturdayDate : sundayDate;
    if (personKey !== null) {
      if (!isLinkedKey(personKey)) {
        toast.error("Vinculá a esta persona antes de asignar");
        return;
      }
      if (!isAllowedKey(personKey, date)) {
        toast.error(
          availabilityMessage(
            validDaysForKey(personKey),
            saturdayDate,
            sundayDate,
          ),
        );
        return;
      }
    }
    const v = nextVersion();
    const op: GuardOp = {
      kind: "set-cell",
      cellId,
      personKey,
      v,
      actorName: viewer.name,
    };
    setCells((current) => {
      const existing = current.get(cellId);
      const existingV = existing?.v ?? { lamport: -1, actor: "" };
      if (compareVersion(v, existingV) <= 0) return current;
      const next = new Map(current);
      next.set(cellId, { personKey, v, actorName: viewer.name });
      return next;
    });
    if (realtime.status === "live") realtime.broadcastOp(op);
  }

  /** Toggle "de guardia" convergente — solo supervisores vinculados. */
  function handleToggleOnDuty(date: string, key: string) {
    const candidate = candidatesById.get(key);
    if (!candidate?.isSupervisor || !isLinkedKey(key)) {
      toast.error("Solo los supervisores se marcan de guardia");
      return;
    }
    const id = onDutyId(date, key);
    const next = !(onDutyMap.get(id)?.on === true);
    const v = nextVersion();
    const op: GuardOp = {
      kind: "toggle-onduty",
      personKey: key,
      day: date,
      on: next,
      v,
      actorName: viewer.name,
    };
    setOnDutyMap((current) => {
      const existing = current.get(id);
      const existingV = existing?.v ?? { lamport: -1, actor: "" };
      if (compareVersion(v, existingV) <= 0) return current;
      const nextMap = new Map(current);
      nextMap.set(id, { on: next, v, actorName: viewer.name });
      return nextMap;
    });
    if (realtime.status === "live") realtime.broadcastOp(op);
  }
  /** Op remota por el mismo camino LWW (ver efecto `incomingOp` abajo). */

  // Snapshot global en Turso (sobrevive a la recarga): debounce 12s sobre la
  // grilla convergente. No revalida ni refresca; al montar todos parten del
  // mismo snapshot. Se limpia con el Guardar. updated_by/at es informativo.
  // Throttle: 12s + pausa en blur + flush al ocultar o cerrar
  // (visibilitychange hidden, pagehide, beforeunload).
  useEffect(() => {
    const sig = gridSig(cells, onDutyMap);
    if (!didInitPersistRef.current) {
      didInitPersistRef.current = true;
      lastPersistedSigRef.current = sig;
      return;
    }
    draftLatestRef.current = {
      sig,
      weekendKey: `${saturdayDate}|${sundayDate}`,
      saturdayDate,
      sundayDate,
      sabKeys,
      domKeys,
      onDutyKeys: [...onDutyKeys],
      rows,
    };
    if (!dirty || isDragging) return;
    if (sig === lastPersistedSigRef.current) return;
    // Pausa en blur o pestaña oculta: no se programa escritura hasta volver.
    if (draftPausedRef.current || document.hidden) return;
    if (draftPersistTimerRef.current)
      clearTimeout(draftPersistTimerRef.current);
    draftPersistTimerRef.current = setTimeout(() => {
      draftPersistTimerRef.current = null;
      lastPersistedSigRef.current = sig;
      const snapshot = draftLatestRef.current;
      if (!snapshot || snapshot.sig !== sig) return;
      void (async () => {
        try {
          await saveWeekendDraftAction({
            weekendKey: snapshot.weekendKey,
            saturdayDate: snapshot.saturdayDate,
            sundayDate: snapshot.sundayDate,
            sabKeys: snapshot.sabKeys,
            domKeys: snapshot.domKeys,
            onDutyKeys: snapshot.onDutyKeys,
            rows: snapshot.rows,
          });
        } catch {
          // Sin tabla/red el vivo por ops sigue funcionando.
        }
      })();
    }, 12000);
    return () => {
      if (draftPersistTimerRef.current)
        clearTimeout(draftPersistTimerRef.current);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cells, onDutyMap, dirty, isDragging, saturdayDate, sundayDate]);

  // Flush del borrador pendiente al ocultar o cerrar + pausa en blur.
  // Solo lee refs: no altera ops globales, ghost ni day-guard.
  useEffect(() => {
    function flushDraft() {
      const snapshot = draftLatestRef.current;
      if (!snapshot) return;
      if (snapshot.sig === lastPersistedSigRef.current) return;
      if (draftPersistTimerRef.current) {
        clearTimeout(draftPersistTimerRef.current);
        draftPersistTimerRef.current = null;
      }
      lastPersistedSigRef.current = snapshot.sig;
      void (async () => {
        try {
          await saveWeekendDraftAction({
            weekendKey: snapshot.weekendKey,
            saturdayDate: snapshot.saturdayDate,
            sundayDate: snapshot.sundayDate,
            sabKeys: snapshot.sabKeys,
            domKeys: snapshot.domKeys,
            onDutyKeys: snapshot.onDutyKeys,
            rows: snapshot.rows,
          });
        } catch {
          // Sin tabla/red el vivo por ops sigue funcionando.
        }
      })();
    }
    function onVisibilityChange() {
      if (document.visibilityState === "hidden") {
        flushDraft();
        return;
      }
      scheduleIfPending();
    }
    function onBlur() {
      // Pausa: cancela el debounce pendiente sin persistir a ciegas.
      draftPausedRef.current = true;
      if (draftPersistTimerRef.current) {
        clearTimeout(draftPersistTimerRef.current);
        draftPersistTimerRef.current = null;
      }
    }
    function onFocus() {
      draftPausedRef.current = false;
      scheduleIfPending();
    }
    function scheduleIfPending() {
      // Reanuda tras blur u oculto: si queda un cambio sin persistir,
      // se reprograma el debounce de 12s sin escritura inmediata.
      if (draftPausedRef.current || document.hidden) return;
      const pending = draftLatestRef.current;
      if (!pending || pending.sig === lastPersistedSigRef.current) return;
      if (draftPersistTimerRef.current) return;
      draftPersistTimerRef.current = setTimeout(() => {
        draftPersistTimerRef.current = null;
        const latest = draftLatestRef.current;
        if (!latest || latest.sig === lastPersistedSigRef.current) return;
        lastPersistedSigRef.current = latest.sig;
        void (async () => {
          try {
            await saveWeekendDraftAction({
              weekendKey: latest.weekendKey,
              saturdayDate: latest.saturdayDate,
              sundayDate: latest.sundayDate,
              sabKeys: latest.sabKeys,
              domKeys: latest.domKeys,
              onDutyKeys: latest.onDutyKeys,
              rows: latest.rows,
            });
          } catch {
            // Sin tabla/red el vivo por ops sigue funcionando.
          }
        })();
      }, 12000);
    }
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", flushDraft);
    window.addEventListener("beforeunload", flushDraft);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", flushDraft);
      window.removeEventListener("beforeunload", flushDraft);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Op remota convergente (mismo camino LWW que la local):
  // - Eco propio: se ignora por actor (ya aplicada optimista).
  // - Day-guard determinístico: se rechaza igual en todos.
  // - LWW por celda: solo gana si `v > actual`; si gana, pulso + aviso.
  // - Cola con drain: las ráfagas (swap = 2 ops) nunca se pierden.
  const remoteOpsSeq = realtime.remoteOpsSeq;
  useEffect(() => {
    if (remoteOpsSeq === 0 || realtime.status !== "live") return;
    const ops = realtime.drainRemoteOps();
    if (ops.length === 0) return;
    for (const op of ops) {
      if (op.v.actor === viewer.id) continue;
      lamportRef.current = Math.max(
        lamportRef.current,
        Number(op.v.lamport) || 0,
      );
      if (op.kind === "set-cell") {
        const date = dateForCellId(op.cellId, saturdayDate, sundayDate);
        if (!date) continue;
        if (op.personKey !== null && !isAllowedKey(op.personKey, date))
          continue;
        const existingV = cells.get(op.cellId)?.v ?? { lamport: -1, actor: "" };
        if (compareVersion(op.v, existingV) <= 0) continue;
        // Sincroniza la op externa (VPS) con el estado local.
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setCells((current) => {
          const prev = current.get(op.cellId);
          const prevV = prev?.v ?? { lamport: -1, actor: "" };
          if (compareVersion(op.v, prevV) <= 0) return current;
          const next = new Map(current);
          next.set(op.cellId, {
            personKey: op.personKey,
            v: op.v,
            actorName: op.actorName,
          });
          return next;
        });

        flashRemoteCell(op.cellId);

        setMoverNotice({ actorName: op.actorName, cellId: op.cellId });
        continue;
      }
      if (op.kind === "toggle-onduty") {
        if (op.day !== saturdayDate && op.day !== sundayDate) continue;
        const key = `${op.day}|${op.personKey}`;
        const existingV = onDutyMap.get(key)?.v ?? { lamport: -1, actor: "" };
        if (compareVersion(op.v, existingV) <= 0) continue;
        // Sincroniza la op externa (VPS) con el estado local.

        setOnDutyMap((current) => {
          const prev = current.get(key);
          const prevV = prev?.v ?? { lamport: -1, actor: "" };
          if (compareVersion(op.v, prevV) <= 0) return current;
          const next = new Map(current);
          next.set(key, { on: op.on, v: op.v, actorName: op.actorName });
          return next;
        });
        const dayPrefix = op.day === saturdayDate ? "sab" : "dom";
        for (const [id, cell] of cells) {
          if (
            cell.personKey === op.personKey &&
            id.startsWith(`${dayPrefix}:`)
          ) {
            flashRemoteCell(id);
            break;
          }
        }

        setMoverNotice({
          actorName: op.actorName,
          cellId: `${dayPrefix}:onduty`,
        });
        continue;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    remoteOpsSeq,
    realtime.status,
    saturdayDate,
    sundayDate,
    cells,
    onDutyMap,
  ]);

  // Otro supervisor guardó (ya persistido): todos adoptan la versión base,
  // avisan y refrescan una sola vez. La grilla ya es convergente; el refresh
  // trae el nuevo Guardado como baseline.
  const incomingSaved = realtime.remoteSaved;
  useEffect(() => {
    if (!incomingSaved) return;
    realtime.clearRemoteSaved();
    if (incomingSaved.by === viewer.id) return;
    lamportRef.current = Math.max(
      lamportRef.current,
      Number(incomingSaved.version) || 0,
    );
    // Adopta el baseline que el emisor mandó en `client-saved`: la grilla ya
    // converge por ops, así que NO se re-renderiza el RSC completo.
    if (incomingSaved.baseline) {
      const adopted = incomingSaved.baseline;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setBaseline(adopted);

      setQuotaSab(adopted.quotaSab);

      setQuotaDom(adopted.quotaDom);
    }
    // El Guardar limpió el borrador del server: oculta la insignia sin refresh.

    setDraftCleared(true);

    setMoverNotice(null);
    toast.success(
      `${realtimeDisplayName(incomingSaved.byName)} guardó el armado — tablero actualizado`,
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [incomingSaved]);

  // Converge con el servidor cuando la grilla compartida está limpia
  // (igual al Guardar): cuotas u otros ajustes no asignados sí se adoptan
  // desde las props frescas. Con cambios sin guardar no se pisa: las ops
  // en vivo ya mantienen la convergencia.
  useEffect(() => {
    if (isDragging || dirty) return;
    const packed = packKeysToRows(
      props.initialAssignments.saturday,
      props.initialAssignments.sunday,
      props.quotas.saturday,
      props.quotas.sunday,
    );
    const expectedDuty = new Map<string, OnDutyState>();
    for (const key of props.initialOnDuty.saturday) {
      expectedDuty.set(`${saturdayDate}|${key}`, {
        on: true,
        v: { lamport: 0, actor: "baseline" },
        actorName: "Guardado",
      });
    }
    for (const key of props.initialOnDuty.sunday) {
      expectedDuty.set(`${sundayDate}|${key}`, {
        on: true,
        v: { lamport: 0, actor: "baseline" },
        actorName: "Guardado",
      });
    }
    // Grilla == servidor: se adopta la prop como baseline vigente + cupos.
    if (
      gridSig(cells, onDutyMap) ===
      gridSig(
        snapshotRowsToCells(
          packed,
          { lamport: 0, actor: "baseline" },
          "Guardado",
        ),
        expectedDuty,
      )
    ) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setBaseline({
        sab: props.initialAssignments.saturday,
        dom: props.initialAssignments.sunday,
        duty: [
          ...props.initialOnDuty.saturday.map(
            (key) => `${saturdayDate}|${key}`,
          ),
          ...props.initialOnDuty.sunday.map((key) => `${sundayDate}|${key}`),
        ],
        quotaSab: props.quotas.saturday,
        quotaDom: props.quotas.sunday,
      });
      if (
        quotaSab !== props.quotas.saturday ||
        quotaDom !== props.quotas.sunday
      ) {
        setQuotaSab(props.quotas.saturday);

        setQuotaDom(props.quotas.sunday);
      }
      return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.initialAssignments,
    props.initialOnDuty,
    props.quotas,
    isDragging,
    dirty,
  ]);

  const unlinked = candidates.filter(
    (candidate) => candidate.personId === null,
  );
  const [linkChoice, setLinkChoice] = useState<Record<string, string>>({});

  const normalizedPoolQuery = poolQuery.trim().toLowerCase();
  function matchesPoolQuery(candidate: GuardiasCandidate): boolean {
    if (normalizedPoolQuery === "") return true;
    return (
      candidate.displayName.toLowerCase().includes(normalizedPoolQuery) ||
      candidate.slackUserId.toLowerCase().includes(normalizedPoolQuery)
    );
  }
  const { poolRows, poolSabCount, poolDomCount, otherGroup } = useMemo(() => {
    const sabAssignedSet = new Set(sabKeys);
    const domAssignedSet = new Set(domKeys);
    const filtered = candidates.filter(matchesPoolQuery);
    const both: GuardiasCandidate[] = [];
    const sabOnly: GuardiasCandidate[] = [];
    const domOnly: GuardiasCandidate[] = [];
    const others: GuardiasCandidate[] = [];
    for (const candidate of filtered) {
      const presence = poolPresence(candidate);
      if (!presence.sab && !presence.dom) {
        others.push(candidate);
        continue;
      }
      const key = keyForCandidate(candidate);
      const sabAvailable = presence.sab && !sabAssignedSet.has(key);
      const domAvailable = presence.dom && !domAssignedSet.has(key);
      if (sabAvailable && domAvailable) both.push(candidate);
      else if (sabAvailable) sabOnly.push(candidate);
      else if (domAvailable) domOnly.push(candidate);
      // Sin día disponible queda fuera del pool (ya asignado ese día).
    }
    // Agrupación VISUAL por célula (misma UI, sin badge): se conserva la
    // disposición de siempre — los "both" en ambas columnas y luego los
    // sab-only / dom-only emparejados — pero en bloques por célula, en el
    // orden de `celulas`. Sin célula o desconocida → al final.
    const NONE = "__none__";
    const celulaKeyOf = (candidate: GuardiasCandidate): string => {
      if (!candidate.personId) return NONE;
      const celula = props.celulaByPerson?.[candidate.personId];
      return celula ? celula.trim().toLowerCase() : NONE;
    };
    const rankByCelula = new Map<string, number>();
    props.celulas.forEach((cell, index) => {
      const key = cell.celula.trim().toLowerCase();
      if (key && !rankByCelula.has(key)) rankByCelula.set(key, index);
    });
    const blockRank = (key: string): number => {
      if (key === NONE) return Number.MAX_SAFE_INTEGER;
      return rankByCelula.get(key) ?? Number.MAX_SAFE_INTEGER - 1;
    };
    const groupByCelula = (list: GuardiasCandidate[]) => {
      const map = new Map<string, GuardiasCandidate[]>();
      for (const candidate of list) {
        const key = celulaKeyOf(candidate);
        const bucket = map.get(key);
        if (bucket) bucket.push(candidate);
        else map.set(key, [candidate]);
      }
      return map;
    };
    const bothByCelula = groupByCelula(both);
    const sabByCelula = groupByCelula(sabOnly);
    const domByCelula = groupByCelula(domOnly);
    const blockKeys = [
      ...new Set([
        ...bothByCelula.keys(),
        ...sabByCelula.keys(),
        ...domByCelula.keys(),
      ]),
    ].sort((a, b) => blockRank(a) - blockRank(b));
    const rows: PoolRow[] = [];
    for (const key of blockKeys) {
      // Ambos días: la ficha va una sola vez, en sábado.
      for (const candidate of bothByCelula.get(key) ?? []) {
        rows.push({ sab: candidate, dom: null });
      }
      const sabList = sabByCelula.get(key) ?? [];
      const domList = domByCelula.get(key) ?? [];
      const tail = Math.max(sabList.length, domList.length);
      for (let i = 0; i < tail; i++) {
        rows.push({ sab: sabList[i] ?? null, dom: domList[i] ?? null });
      }
    }
    return {
      poolRows: rows,
      poolSabCount: both.length + sabOnly.length,
      // Domingo cuenta fichas visibles (los both van en sábado).
      poolDomCount: domOnly.length,
      otherGroup: [...others].sort(
        (a, b) => blockRank(celulaKeyOf(a)) - blockRank(celulaKeyOf(b)),
      ),
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    candidates,
    normalizedPoolQuery,
    sabKeys,
    domKeys,
    props.celulaByPerson,
    props.celulas,
  ]);

  const activeParsed = activeId ? parseDragId(activeId) : null;
  const activeCandidate = activeParsed
    ? (candidatesById.get(activeParsed.key) ?? null)
    : null;
  /** Días válidos según el día anotado real: pool y celda respetan la
   *  disponibilidad (sábado solo no entra en domingo y viceversa). */
  function validDaysForKey(key: string): string[] {
    return validDaysForCandidate(
      candidatesById.get(key),
      saturdayDate,
      sundayDate,
    );
  }
  const activeValidDays: string[] = activeParsed
    ? validDaysForKey(activeParsed.key)
    : [];
  const draggingAssigned = activeParsed?.kind === "slot";

  function cellOf(date: string, row: LineupRow): string | null {
    return date === saturdayDate ? row.sab : row.dom;
  }

  function findRowForSlot(date: string, key: string): number {
    return rows.findIndex((row) => cellOf(date, row) === key);
  }

  /** Limpia todas las celdas convergentes con esa clave (quitar del armado). */
  function removeFromAll(key: string) {
    const targets: string[] = [];
    rows.forEach((row, index) => {
      if (row.sab === key) targets.push(cellIdFor("sab", index));
      if (row.dom === key) targets.push(cellIdFor("dom", index));
    });
    for (const cellId of targets) emitSetCell(cellId, null);
  }

  function handleDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
    if (realtime.status !== "live") return;
    realtime.setDragging(true);
    // Detalle inicial inmediato (leading): el ghost aparece con el nombre
    // del candidato en los pares sin esperar el primer over.
    realtime.broadcastDragMove(buildDragDetail(String(event.active.id), null));
  }

  function handleDragOver(event: DragOverEvent) {
    if (realtime.status !== "live") return;
    const activeRaw = String(event.active.id);
    if (!parseDragId(activeRaw)) return;
    const overRaw = event.over?.id ? String(event.over.id) : null;
    realtime.broadcastDragMove(buildDragDetail(activeRaw, overRaw));
  }

  /** Detalle del arrastre local para el espejo remoto: qué candidato se
   *  mueve, desde dónde y sobre qué celda está (throttle ~80ms en el hook).
   *  Solo informativo para pares: nunca toca el DnD local. */
  function buildDragDetail(activeRaw: string, overRaw: string | null) {
    const active = parseDragId(activeRaw);
    const personKey =
      active?.kind === "pool"
        ? active.key
        : active?.kind === "slot"
          ? active.key
          : "";
    const personName = personKey
      ? (candidatesById.get(personKey)?.displayName ?? personKey)
      : null;
    const from =
      active?.kind === "pool"
        ? "pool"
        : active?.kind === "slot"
          ? active.date
          : null;
    const over = overRaw ? parseOverId(overRaw) : null;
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
        over?.kind === "cell" ||
        over?.kind === "column" ||
        over?.kind === "slot"
          ? over.date
          : null,
      overIndex: over?.kind === "cell" ? over.index : null,
    };
  }

  function handleDragCancel() {
    setActiveId(null);
    // setDragging(false) cancela el detalle throttled pendiente y avisa el
    // fin de inmediato: el ghost remoto desaparece sin rebotes.
    if (realtime.status === "live") realtime.setDragging(false);
  }

  function handleDragEnd(event: DragEndEvent) {
    const activeRaw = String(event.active.id);
    const overRaw = event.over?.id ? String(event.over.id) : null;
    setActiveId(null);
    if (realtime.status === "live") {
      // El ghost remoto debe desaparecer al soltar: entra el pulso + draft
      // ya existente. setDragging(false) cancela el detalle throttled
      // pendiente y corta el espejo sin rebotes.
      realtime.setDragging(false);
    }
    if (!overRaw) return;
    const active = parseDragId(activeRaw);
    if (!active) return;
    const over = parseOverId(overRaw);
    if (!over) return;
    const activeValid = validDaysForKey(active.key);
    function blocksDate(date: string): boolean {
      return !activeValid.includes(date);
    }
    function toastBlocked(): void {
      toast.error(availabilityMessage(activeValid, saturdayDate, sundayDate));
    }

    if (active.kind === "pool") {
      if (!isLinkedKey(active.key)) {
        toast.error("Vinculá a esta persona antes de asignar");
        return;
      }
      if (over.kind === "pool") return;
      if (over.kind === "column") {
        if (over.date !== saturdayDate && over.date !== sundayDate) return;
        const already = rows.some(
          (row) => cellOf(over.date, row) === active.key,
        );
        if (already) return;
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        // Fila nueva determinista al final (op puntual, sin desplazar).
        const dayPrefix =
          over.date === saturdayDate ? ("sab" as const) : ("dom" as const);
        emitSetCell(cellIdFor(dayPrefix, rows.length), active.key);
        return;
      }
      if (over.kind === "cell") {
        if (over.date !== saturdayDate && over.date !== sundayDate) return;
        if (over.index < 0 || over.index >= rows.length) return;
        const already = rows.some(
          (row) => cellOf(over.date, row) === active.key,
        );
        if (already) return;
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        const targetRow = rows[over.index];
        if (!targetRow) return;
        if (cellOf(over.date, targetRow) !== null) return;
        const dayPrefix =
          over.date === saturdayDate ? ("sab" as const) : ("dom" as const);
        emitSetCell(cellIdFor(dayPrefix, over.index), active.key);
        return;
      }
      if (over.kind === "slot") {
        // Pool sobre celda ocupada: fila nueva al final para no desplazar.
        if (over.date !== saturdayDate && over.date !== sundayDate) return;
        const already = rows.some(
          (row) => cellOf(over.date, row) === active.key,
        );
        if (already) return;
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        const targetIndex = rows.findIndex(
          (row) => cellOf(over.date, row) === over.key,
        );
        if (targetIndex === -1) return;
        const dayPrefix =
          over.date === saturdayDate ? ("sab" as const) : ("dom" as const);
        emitSetCell(cellIdFor(dayPrefix, rows.length), active.key);
        return;
      }
      return;
    }

    // Active is an assigned cell.
    if (over.kind === "pool") {
      removeFromAll(active.key);
      return;
    }
    const sourceIndex = findRowForSlot(active.date, active.key);
    if (sourceIndex === -1) return;
    const sourcePrefix =
      active.date === saturdayDate ? ("sab" as const) : ("dom" as const);
    const sourceCellId = cellIdFor(sourcePrefix, sourceIndex);
    if (over.kind === "column") {
      if (over.date !== saturdayDate && over.date !== sundayDate) return;
      const destPrefix =
        over.date === saturdayDate ? ("sab" as const) : ("dom" as const);
      if (over.date === active.date) {
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        // Soltado en el pie de la misma columna: mueve al final (dos ops).
        emitSetCell(sourceCellId, null);
        emitSetCell(cellIdFor(destPrefix, rows.length), active.key);
        return;
      }
      const duplicate = rows.some(
        (row) => cellOf(over.date, row) === active.key,
      );
      if (duplicate) {
        // Ya está en el día destino: solo libera la celda origen (parte el par).
        emitSetCell(sourceCellId, null);
        return;
      }
      if (blocksDate(over.date)) {
        toastBlocked();
        return;
      }
      emitSetCell(sourceCellId, null);
      emitSetCell(cellIdFor(destPrefix, rows.length), active.key);
      return;
    }
    if (over.kind === "cell") {
      if (over.date !== saturdayDate && over.date !== sundayDate) return;
      if (over.index < 0 || over.index >= rows.length) return;
      if (over.index === sourceIndex && over.date === active.date) return;
      const targetRow = rows[over.index];
      if (!targetRow) return;
      if (cellOf(over.date, targetRow) !== null) return;
      if (over.date !== active.date) {
        const duplicate = rows.some(
          (row) => cellOf(over.date, row) === active.key,
        );
        if (duplicate) return;
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
      } else if (blocksDate(over.date)) {
        toastBlocked();
        return;
      }
      const destPrefix =
        over.date === saturdayDate ? ("sab" as const) : ("dom" as const);
      emitSetCell(sourceCellId, null);
      emitSetCell(cellIdFor(destPrefix, over.index), active.key);
      return;
    }
    if (over.kind === "slot") {
      if (over.date !== saturdayDate && over.date !== sundayDate) return;
      if (over.key === active.key && over.date === active.date) return;
      const targetIndex = rows.findIndex(
        (row) => cellOf(over.date, row) === over.key,
      );
      if (targetIndex === -1) return;
      const destPrefix =
        over.date === saturdayDate ? ("sab" as const) : ("dom" as const);
      const targetCellId = cellIdFor(destPrefix, targetIndex);
      if (over.date === active.date) {
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        // Reorden dentro del mismo día: intercambia las dos celdas (dos ops LWW).
        emitSetCell(sourceCellId, over.key);
        emitSetCell(targetCellId, active.key);
        return;
      }
      if (blocksDate(over.date)) {
        toastBlocked();
        return;
      }
      const overValid = validDaysForKey(over.key);
      if (!overValid.includes(active.date)) {
        toast.error(availabilityMessage(overValid, saturdayDate, sundayDate));
        return;
      }
      // Cambio de día sobre celda ocupada: intercambia origen y destino.
      emitSetCell(sourceCellId, over.key);
      emitSetCell(targetCellId, active.key);
      return;
    }
  }

  function handleSave() {
    const linked = (keys: string[]) =>
      keys.filter((key) => key.startsWith("p:")).map((key) => key.slice(2));
    // Defensa: rojo puro (none sin supervisor) no se guarda; no debería
    // llegar porque la página lo excluye y el arrastre lo bloquea.
    const isSavablePerson = (personId: string): boolean => {
      const candidate = candidatesById.get(`p:${personId}`);
      if (!candidate) return true;
      if (candidate.isSupervisor) return true;
      return candidate.choice !== "none";
    };
    const droppedUnlinked = [...sabKeys, ...domKeys].filter(
      (key) => !key.startsWith("p:"),
    ).length;
    const sabPersonIds = [...new Set(linked(sabKeys).filter(isSavablePerson))];
    const domPersonIds = [...new Set(linked(domKeys).filter(isSavablePerson))];
    // Solo se persiste el flag de celdas asignadas (lo demás queda fuera).
    const sabOnDuty = sabPersonIds.filter(
      (personId) =>
        onDutyMap.get(onDutyId(saturdayDate, `p:${personId}`))?.on === true,
    );
    const domOnDuty = domPersonIds.filter(
      (personId) =>
        onDutyMap.get(onDutyId(sundayDate, `p:${personId}`))?.on === true,
    );
    const payload: Array<{
      date: string;
      personIds: string[];
      onDutyPersonIds: string[];
    }> = [];
    if (saturdayDate)
      payload.push({
        date: saturdayDate,
        personIds: sabPersonIds,
        onDutyPersonIds: sabOnDuty,
      });
    if (sundayDate)
      payload.push({
        date: sundayDate,
        personIds: domPersonIds,
        onDutyPersonIds: domOnDuty,
      });
    if (droppedUnlinked > 0) {
      toast.error(
        "Hay personas sin vincular que no se pueden guardar — vinculalas primero",
      );
    }
    startTransition(async () => {
      // Cupos junto con el Guardar: cero escrituras hasta acá (Turso solo al Guardar).
      if (quotaSab !== props.quotas.saturday) {
        const quotaResult = await setQuotaAction(
          saturdayDate,
          Math.max(0, Math.min(30, Math.round(quotaSab) || 0)),
        );
        if (!quotaResult.ok)
          toast.error(quotaResult.error ?? "Cupo de sábado inválido");
      }
      if (quotaDom !== props.quotas.sunday) {
        const quotaResult = await setQuotaAction(
          sundayDate,
          Math.max(0, Math.min(30, Math.round(quotaDom) || 0)),
        );
        if (!quotaResult.ok)
          toast.error(quotaResult.error ?? "Cupo de domingo inválido");
      }
      const result = await saveGuardiasAction(payload);
      if (result.ok) {
        toast.success("Armado guardado");
        // Nuevo baseline = lo efectivamente persistido (personIds), en el
        // mismo formato que el board usa para `dirty`. Se adopta local y se
        // broadcastea: los pares convergen sin re-render RSC completo.
        const savedBaseline: SavedBaseline = {
          sab: sabPersonIds.map((id) => `p:${id}`),
          dom: domPersonIds.map((id) => `p:${id}`),
          duty: [
            ...sabOnDuty.map((id) => `${saturdayDate}|p:${id}`),
            ...domOnDuty.map((id) => `${sundayDate}|p:${id}`),
          ],
          quotaSab,
          quotaDom,
        };
        const savedVersion = lamportRef.current;
        setBaseline(savedBaseline);
        setDraftCleared(true);
        realtime.notifySaved({ version: savedVersion, ...savedBaseline });
        if (draftPersistTimerRef.current)
          clearTimeout(draftPersistTimerRef.current);
        lastPersistedSigRef.current = gridSig(cells, onDutyMap);
        setMoverNotice(null);
        setLastSavedAt(new Date());
        try {
          await clearWeekendDraftAction(`${saturdayDate}|${sundayDate}`);
        } catch {
          // Sin tabla de borradores el Guardar sigue válido.
        }
        // Sin router.refresh(): la grilla ya es la fuente; el baseline local
        // (propio + el broadcast a los pares) alcanza para marcar limpio.
      } else {
        toast.error(result.error ?? "No se pudo guardar");
      }
    });
  }

  /** Cupo hasta Guardar: actualiza al instante; el Guardar lo persiste. */
  function handleQuotaChange(date: string, slots: number) {
    if (!Number.isFinite(slots)) return;
    if (date === saturdayDate) setQuotaSab(slots);
    else setQuotaDom(slots);
  }

  const normalizedManualQuery = manualQuery.trim().toLowerCase();
  const visibleManualTargets =
    normalizedManualQuery === ""
      ? props.linkTargets
      : props.linkTargets.filter(
          (target) =>
            target.displayName.toLowerCase().includes(normalizedManualQuery) ||
            (target.celula ?? "").toLowerCase().includes(normalizedManualQuery),
        );
  const selectedManualTarget =
    props.linkTargets.find((target) => target.personId === manualPersonId) ??
    null;

  function handleAddManual(celula: string) {
    const target = celula.trim() || props.selectedCelula;
    if (!target) {
      toast.error("Falta la célula");
      return;
    }
    if (!manualPersonId) {
      toast.error("Elegí una persona primero");
      return;
    }
    startTransition(async () => {
      const result = await addGuardiasCandidateAction(
        target,
        manualPersonId,
        manualChoice,
      );
      if (result.ok) toast.success("Candidato agregado");
      else toast.error(result.error ?? "No se pudo agregar");
      router.refresh();
    });
  }

  function handleRemoveManual(personId: string) {
    const celula =
      props.manualCelulaByPerson?.[personId] ?? props.selectedCelula;
    startTransition(async () => {
      const result = await removeGuardiasCandidateAction(celula, personId);
      if (!result.ok) toast.error(result.error ?? "No se pudo quitar");
      router.refresh();
    });
  }

  function handleRescan() {
    startTransition(async () => {
      const result = await rescanGuardiasAction();
      if (result.ok) toast.success(result.summary ?? "Pedido enviado a la VPS");
      else toast.error(result.error ?? "No se pudo pedir el sync");
      router.refresh();
    });
  }

  function handleLink(slackUserId: string) {
    const personId = linkChoice[slackUserId];
    if (!personId) {
      toast.error("Elegí con quién vincular");
      return;
    }
    startTransition(async () => {
      const result = await linkSlackPersonAction(slackUserId, personId);
      if (result.ok) toast.success("Vinculado");
      else toast.error(result.error ?? "No se pudo vincular");
      router.refresh();
    });
  }

  function handlePollDates(pollSaturday: string, pollSunday: string) {
    if (!poll) return;
    startTransition(async () => {
      const result = await editPollDatesAction(
        poll.id,
        pollSaturday || null,
        pollSunday || null,
      );
      if (result.ok) toast.success("Fechas actualizadas");
      else toast.error(result.error ?? "No se pudo actualizar");
      router.refresh();
    });
  }

  /** Guarda el canal de una célula (configuración: todas las células). */
  function handleSaveChannel(celula: string, channelId: string) {
    const trimmed = channelId.trim();
    if (!trimmed) {
      toast.error("Ingresa el ID del canal (empieza con C)");
      return;
    }
    startTransition(async () => {
      const result = await setWeekendChannelAction(celula, trimmed);
      if (result.ok) toast.success("Canal guardado");
      else toast.error(result.error ?? "No se pudo guardar");
      router.refresh();
    });
  }

  /** Quita el canal de una célula (la fila queda sin canal). */
  function handleRemoveChannel(celula: string) {
    startTransition(async () => {
      const result = await deleteWeekendChannelAction(celula);
      if (result.ok) toast.success("Canal eliminado");
      else toast.error(result.error ?? "No se pudo eliminar");
      router.refresh();
    });
  }

  function dayHighlight(date: string): "idle" | "valid" | "invalid" {
    if (!activeParsed) return "idle";
    return activeValidDays.includes(date) ? "valid" : "invalid";
  }

  /** El ghost remoto cae en día no permitido (espejo inválido). */
  const remoteOverInvalid = (() => {
    if (realtime.status !== "live") return false;
    const drag = realtime.remoteDragging;
    if (!drag?.personId || !drag.overDate) return false;
    if (drag.overDate !== saturdayDate && drag.overDate !== sundayDate)
      return false;
    const candidate = candidatesById.get(drag.personId);
    if (!candidate) return false;
    return !validDaysForCandidate(candidate, saturdayDate, sundayDate).includes(
      drag.overDate,
    );
  })();

  /** Origen del arrastre remoto (espejo Swapy): la celda de la que el par
   *  agarró queda como silueta dashed local (sin vaciar, sin colapso).
   *  `from` es "pool" o fecha `YYYY-MM-DD`; se resuelve contra las filas
   *  convergentes locales (misma vista por LWW). */
  const remoteOriginSlotId = useMemo(() => {
    if (realtime.status !== "live") return null;
    const drag = realtime.remoteDragging;
    if (!drag?.personId || !drag.from || drag.from === "pool") return null;
    if (drag.from !== saturdayDate && drag.from !== sundayDate) return null;
    const fromDate = drag.from;
    const personKey = drag.personId;
    const found = rows.findIndex(
      (row) => (fromDate === saturdayDate ? row.sab : row.dom) === personKey,
    );
    if (found === -1) return null;
    return slotDragId(fromDate, personKey);
  }, [
    realtime.status,
    realtime.remoteDragging,
    rows,
    saturdayDate,
    sundayDate,
  ]);
  const remoteOriginPoolKey = (() => {
    if (realtime.status !== "live") return null;
    const drag = realtime.remoteDragging;
    if (!drag?.personId || drag.from !== "pool") return null;
    return drag.personId;
  })();

  /** Borrador ajeno (discreto, sin ISO): solo si otro supervisor lo dejó.
   *  La convergencia/versionado sigue interna e invisible. */
  const foreignDraft = (() => {
    if (!draftInfo) return null;
    if (draftCleared) return null;
    if (!draftInfo.updatedBy || draftInfo.updatedBy === viewer.id) return null;
    if (draftInfo.updatedBy === "baseline") return null;
    return {
      name: realtimeDisplayName(draftInfo.updatedByName),
      time: formatShortTime(draftInfo.updatedAt),
    };
  })();

  /** Exportación PNG compacta: listas por día con supervisores filtrados
   *  ANTES de numerar. Solo trabajadores asignados reales, en orden de
   *  armado, sin filas huecas por supervisores excluidos y sin relleno
   *  a 20. El supervisor de guardia va solo en la fila azul final. */
  const { exportSabNames, exportDomNames, exportRowCount } = useMemo(() => {
    const isSupervisor = (key: string): boolean =>
      candidatesById.get(key)?.isSupervisor === true;
    const sabFiltered: string[] = [];
    const sabSeen = new Set<string>();
    for (const key of sabKeys) {
      if (isSupervisor(key)) continue;
      if (sabSeen.has(key)) continue;
      sabSeen.add(key);
      const candidate = candidatesById.get(key);
      sabFiltered.push(candidate ? candidate.displayName : key.slice(2));
    }
    const domFiltered: string[] = [];
    const domSeen = new Set<string>();
    for (const key of domKeys) {
      if (isSupervisor(key)) continue;
      if (domSeen.has(key)) continue;
      domSeen.add(key);
      const candidate = candidatesById.get(key);
      domFiltered.push(candidate ? candidate.displayName : key.slice(2));
    }
    return {
      exportSabNames: sabFiltered,
      exportDomNames: domFiltered,
      exportRowCount: Math.max(sabFiltered.length, domFiltered.length),
    };
  }, [sabKeys, domKeys, candidatesById]);

  /** Supervisores de guardia asignados ese día para el bloque final azul
   *  del PNG (después de las N filas compactas). Sin duplicados, en orden de armado. */
  function exportOnDutyNames(date: string, keys: string[]): string[] {
    const names: string[] = [];
    for (const key of keys) {
      if (!isSupervisorKey(key)) continue;
      if (!isCellOnDuty(date, key)) continue;
      const candidate = candidatesById.get(key);
      names.push(candidate ? candidate.displayName : key.slice(2));
    }
    return [...new Set(names)];
  }

  const exportOnDutySab = exportOnDutyNames(saturdayDate, sabKeys);
  const exportOnDutyDom = exportOnDutyNames(sundayDate, domKeys);
  const exportOnDutySabLabel =
    exportOnDutySab.length > 0 ? exportOnDutySab.join(", ") : "—";
  const exportOnDutyDomLabel =
    exportOnDutyDom.length > 0 ? exportOnDutyDom.join(", ") : "—";
  const hasExportOnDuty =
    exportOnDutySab.length > 0 || exportOnDutyDom.length > 0;

  const exportSaturdayFull = formatExportFull(saturdayDate);
  const exportSundayFull = formatExportFull(sundayDate);
  const exportSaturdayShort = `${capitalizeEs(saturdayHeading.weekday)} · ${saturdayHeading.dateLabel}`;
  const exportSundayShort = `${capitalizeEs(sundayHeading.weekday)} · ${sundayHeading.dateLabel}`;

  async function handleExportImage() {
    if (exporting) return;
    const node = exportRef.current;
    if (!node) {
      toast.error("No se pudo exportar la imagen. Intentá de nuevo.");
      return;
    }
    setExporting(true);
    // El nodo vive fuera de la pantalla (left -10000px): algunos navegadores
    // lo podan y el PNG sale en blanco. Se trae a la vista tras el contenido
    // (z-index negativo, sin interceptar clics) solo durante la captura.
    const prev = {
      left: node.style.left,
      top: node.style.top,
      zIndex: node.style.zIndex,
      opacity: node.style.opacity,
      pointerEvents: node.style.pointerEvents,
    };
    try {
      node.style.left = "0px";
      node.style.top = "0px";
      node.style.zIndex = "-9999";
      node.style.opacity = "1";
      node.style.pointerEvents = "none";
      try {
        await document.fonts.ready;
      } catch {
        // Sin fuentes listas igual se exporta con la de reserva del sistema.
      }
      const { toPng } = await import("html-to-image");
      const dataUrl = await toPng(node, {
        cacheBust: true,
        pixelRatio: 2,
        backgroundColor: "#ffffff",
      });
      const fileName = /^\d{4}-\d{2}-\d{2}$/.test(saturdayDate)
        ? `guardias-fin-semana-${saturdayDate}.png`
        : "guardias-fin-semana.png";
      const link = document.createElement("a");
      link.download = fileName;
      link.href = dataUrl;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      toast.success("Imagen exportada");
    } catch {
      toast.error("No se pudo exportar la imagen. Intentá de nuevo.");
    } finally {
      node.style.left = prev.left;
      node.style.top = prev.top;
      node.style.zIndex = prev.zIndex;
      node.style.opacity = prev.opacity;
      node.style.pointerEvents = prev.pointerEvents;
      setExporting(false);
    }
  }

  /** Copia la lista de RRHH al portapapeles (respuesta rápida al botón). */
  async function handleCopyRoster() {
    try {
      await navigator.clipboard.writeText(rosterText);
      setRosterCopied(true);
      toast.success("Lista copiada al portapapeles");
      setTimeout(() => setRosterCopied(false), 2000);
    } catch {
      toast.error(
        "No se pudo copiar. Seleccioná el texto y copiá manualmente.",
      );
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
                    ? (realtime.statusDetail ??
                      "Desconectado del servidor en vivo")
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
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={realtime.retry}
            >
              Reintentar
            </Button>
          ) : null}
          {realtime.status === "live" && realtime.members.length > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-foreground"
              title={`En este momento: ${(() => {
                const names = realtime.members.map((m) =>
                  realtimeDisplayName(m.name),
                );
                return names.length > 8
                  ? `${names.slice(0, 8).join(", ")} +${names.length - 8} más`
                  : names.join(", ");
              })()}`}
            >
              <span
                aria-hidden
                className="size-1.5 rounded-full bg-emerald-500"
              />
              <span className="font-medium tabular-nums">
                En vivo · {realtime.members.length}
              </span>
            </span>
          ) : null}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleRescan}
            disabled={pending}
            title="Pide un sync al worker de la VPS (Vercel no llama a Slack). El sync automático corre mié–vie ~09:30/~16:30."
          >
            <RefreshCwIcon
              className={cn("size-3.5", pending && "animate-spin")}
              aria-hidden
            />
            {props.syncPending ? "Sync pedido…" : "Pedir sync"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={handleExportImage}
            disabled={pending || exporting}
          >
            <ImageDownIcon
              className={cn("size-3.5", exporting && "animate-pulse")}
              aria-hidden
            />
            {exporting ? "Exportando…" : "Exportar imagen"}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setRosterOpen(true)}
            title="Lista de guardias (nombre, email y día) para copiar y enviar a RRHH"
          >
            <FileTextIcon className="size-3.5" aria-hidden />
            Lista de guardias
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={handleSave}
            disabled={pending || !dirty}
          >
            <SaveIcon className="size-3.5" aria-hidden />
            {pending ? "Guardando…" : "Guardar"}
          </Button>
        </div>
      </div>

      {/* Línea "Último escaneo" retirada de producción: scanSummary se conserva
          como prop interna pero no se muestra. */}
      {/* Estado de guardado (empresarial, sin metadata interna): "Sin guardar"
          sutil con punto ámbar, "Guardado · HH:MM" tras Guardar, y borrador
          ajeno como pill discreto sin ISO. Convergencia/versionado invisibles. */}
      <div
        className="flex min-h-6 flex-wrap items-center gap-2"
        aria-live="polite"
      >
        {dirty ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
            <span aria-hidden className="size-1.5 rounded-full bg-amber-500" />
            Sin guardar
          </span>
        ) : lastSavedAt ? (
          <span className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground">
            <span
              aria-hidden
              className="size-1.5 rounded-full bg-emerald-500"
            />
            Guardado · {formatSavedTime(lastSavedAt)}
          </span>
        ) : null}
        {foreignDraft ? (
          <span
            title="Otro supervisor dejó cambios recientes"
            className="inline-flex items-center gap-1.5 rounded-full bg-muted px-2.5 py-1 text-xs text-muted-foreground"
          >
            <span aria-hidden className="size-1.5 rounded-full bg-zinc-400" />
            Hay cambios recientes de {foreignDraft.name}
            {foreignDraft.time ? ` · ${foreignDraft.time}` : ""}
          </span>
        ) : null}
        {moverNotice ? (
          <span className="text-xs text-muted-foreground">
            {realtimeDisplayName(moverNotice.actorName)} movió una celda
          </span>
        ) : null}
      </div>

      <div
        ref={boardRef}
        onMouseMove={realtime.handleMouseMove}
        className="relative min-h-0"
      >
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
              const member = realtime.members.find((m) => m.id === id);
              const drag = realtime.remoteDragging;
              const isDragPeer = drag?.id === id && Boolean(drag.personName);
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
              );
            })
          : null}
        {/* Fallback sin cursor remoto (drag sin mover mouse o señal liviana):
            aviso flotante mínimo + highlight de over-cell ya existente.
            pointer-events-none: jamás roba el arrastre local. */}
        {realtime.status === "live" &&
        realtime.remoteDragging &&
        !(
          realtime.remoteDragging.personName &&
          realtime.remoteCursors.has(realtime.remoteDragging.id)
        )
          ? (() => {
              const drag = realtime.remoteDragging;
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
              );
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
              <section
                aria-label="Armado"
                ref={lineupRef}
                className="flex min-w-0 flex-col"
              >
                <div className="mb-5 flex flex-wrap items-center justify-between gap-2">
                  <h2 className="text-base font-semibold tracking-tight text-foreground">
                    Armado
                  </h2>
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
                    pulseCells={pulseCells}
                    remoteOverId={
                      realtime.status === "live"
                        ? (realtime.remoteDragging?.overId ?? null)
                        : null
                    }
                    remoteOverInvalid={remoteOverInvalid}
                    remoteOriginSlotId={remoteOriginSlotId}
                    onRemoveCell={(date, key) => {
                      const index = findRowForSlot(date, key);
                      if (index === -1) return;
                      const prefix =
                        date === saturdayDate
                          ? ("sab" as const)
                          : ("dom" as const);
                      emitSetCell(cellIdFor(prefix, index), null);
                    }}
                  />
                )}
              </section>

              {/* RIGHT — pool de candidatos en grilla alineada Sáb | Dom (35-40%; en desktop mide lo mismo que el armado y scrollea adentro) */}
              <aside
                aria-label="Candidatos"
                className="flex min-w-0 flex-col lg:min-h-0"
                style={
                  isLg && lineupHeight !== null ? { height: lineupHeight } : undefined
                }
              >
                <PoolPanel
                  query={poolQuery}
                  onQueryChange={setPoolQuery}
                  poolRows={poolRows}
                  sabCount={poolSabCount}
                  domCount={poolDomCount}
                  otherGroup={otherGroup}
                  assignedSab={sabKeys}
                  assignedDom={domKeys}
                  highlightReturn={draggingAssigned}
                  remoteOverReturn={
                    realtime.status === "live" &&
                    realtime.remoteDragging?.overId === DROP_POOL
                  }
                  remoteOriginKey={remoteOriginPoolKey}
                />
              </aside>
            </div>

            <DragOverlay dropAnimation={{ duration: 200, easing: "ease-out" }}>
              {activeCandidate ? (
                <div className="flex min-h-11 min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-zinc-200 bg-background px-4 py-2 text-[15px] leading-5 text-foreground shadow-md dark:border-zinc-800">
                  <span className="min-w-0 flex-1 truncate">
                    {activeCandidate.displayName}
                  </span>
                </div>
              ) : null}
            </DragOverlay>
          </DndContext>
        ) : (
          <BoardDndFallback
            lineupRows={rows.length}
            poolRows={poolRows.length}
          />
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
          <ChevronDownIcon
            className="size-4 shrink-0 text-muted-foreground"
            aria-hidden
          />
        </summary>
        <div className="grid gap-4 pt-3 md:grid-cols-2">
          <div className="space-y-2">
            <p className="text-xs font-semibold text-foreground">
              Cupos del fin de semana
            </p>
            <div className="flex flex-wrap items-end gap-3">
              <div className="space-y-1">
                <Label
                  htmlFor="guardias-quota-sab"
                  className="text-xs text-muted-foreground"
                >
                  Sábado ({saturdayDate})
                </Label>
                <Input
                  id="guardias-quota-sab"
                  type="number"
                  min={0}
                  max={30}
                  value={quotaSab}
                  onChange={(event) =>
                    handleQuotaChange(saturdayDate, Number(event.target.value))
                  }
                  className="h-8 w-20 tabular-nums"
                />
              </div>
              <div className="space-y-1">
                <Label
                  htmlFor="guardias-quota-dom"
                  className="text-xs text-muted-foreground"
                >
                  Domingo ({sundayDate})
                </Label>
                <Input
                  id="guardias-quota-dom"
                  type="number"
                  min={0}
                  max={30}
                  value={quotaDom}
                  onChange={(event) =>
                    handleQuotaChange(sundayDate, Number(event.target.value))
                  }
                  className="h-8 w-20 tabular-nums"
                />
              </div>
            </div>
            <p className="text-[11px] text-muted-foreground">
              Se guarda con el botón Guardar.
            </p>
          </div>

          {/* Candidatos manuales — para findes sin Slack. Una fila por célula real del sistema. */}
          <div className="space-y-2">
            <p className="text-xs font-semibold text-foreground">
              Agregar candidato{" "}
              <span className="font-normal text-muted-foreground">
                · {props.celulas.length}{" "}
                {props.celulas.length === 1 ? "célula" : "células"}
              </span>
            </p>
            <div className="flex flex-wrap items-end gap-2">
              <div className="min-w-40 flex-1 space-y-1">
                <Label className="text-xs text-muted-foreground">Persona</Label>
                {props.linkTargets.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    No hay miembros para vincular.
                  </p>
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
                          <span className="text-foreground">
                            {selectedManualTarget.displayName}
                          </span>
                        ) : (
                          "Elegí una persona…"
                        )}
                      </span>
                      <ChevronDownIcon
                        className="size-4 shrink-0 opacity-60"
                        aria-hidden
                      />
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
                            onChange={(event) =>
                              setManualQuery(event.target.value)
                            }
                            onKeyDown={(event) => {
                              if (event.key === "Escape") setManualOpen(false);
                            }}
                            placeholder="Buscar personas…"
                            aria-label="Buscar personas"
                            className="h-8"
                          />
                          {visibleManualTargets.length === 0 ? (
                            <p className="px-2 py-2 text-xs text-muted-foreground">
                              Sin resultados
                            </p>
                          ) : (
                            visibleManualTargets.map((target) => (
                              <button
                                key={target.personId}
                                type="button"
                                role="option"
                                aria-selected={
                                  target.personId === manualPersonId
                                }
                                onMouseDown={(event) => event.preventDefault()}
                                onClick={() => {
                                  setManualPersonId(target.personId);
                                  setManualOpen(false);
                                }}
                                className="flex w-full items-center justify-between gap-2 rounded-lg px-2 py-1.5 text-left text-sm hover:bg-muted"
                              >
                                <span className="truncate">
                                  {target.displayName}
                                </span>
                                {target.celula ? (
                                  <span className="shrink-0 text-[11px] text-muted-foreground">
                                    {target.celula}
                                  </span>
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
                <Label
                  htmlFor="guardias-manual-choice"
                  className="text-xs text-muted-foreground"
                >
                  Se postula a
                </Label>
                <NativeSelect
                  id="guardias-manual-choice"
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
              <div className="space-y-1">
                <Label className="text-xs text-muted-foreground">
                  En la célula
                </Label>
                <p className="text-xs text-muted-foreground">
                  Elegí la persona y el día, luego agregala en su célula.
                </p>
              </div>
            </div>
            <ul className="space-y-1.5">
              {props.celulas.map((cell) => (
                <li
                  key={cell.celula}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                    En {cell.celula}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => handleAddManual(cell.celula)}
                    disabled={pending || !manualPersonId}
                    aria-label={`Agregar candidato en ${cell.celula}`}
                  >
                    <UserPlusIcon className="size-3.5" aria-hidden />
                    Agregar
                  </Button>
                </li>
              ))}
            </ul>
            {props.manualPersonIds.length > 0 ? (
              <ul className="divide-y divide-foreground/5">
                {props.manualPersonIds.map((personId) => {
                  const owner = props.manualCelulaByPerson?.[personId];
                  return (
                    <li
                      key={personId}
                      className="flex items-center justify-between gap-2 py-1"
                    >
                      <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                        {candidatesById.get(`p:${personId}`)?.displayName ??
                          personId}
                        {owner ? (
                          <span className="ml-1 text-[11px] text-muted-foreground">
                            · {owner}
                          </span>
                        ) : null}
                      </span>
                      <button
                        type="button"
                        onClick={() => handleRemoveManual(personId)}
                        disabled={pending}
                        aria-label={`Quitar candidato manual de ${owner ?? "la célula"}`}
                        className="rounded-full px-2 text-xs text-muted-foreground hover:text-destructive"
                      >
                        Quitar
                      </button>
                    </li>
                  );
                })}
              </ul>
            ) : null}
          </div>
        </div>

        {unlinked.length > 0 ? (
          <div className="mt-4 space-y-2 border-t border-foreground/5 pt-3">
            <p className="text-xs font-semibold text-foreground">
              Sin vincular: {unlinked.length}
            </p>
            <p className="text-[11px] text-muted-foreground">
              Reaccionaron pero no coinciden con nadie — vinculalos para
              sumarlos al armado. Las fichas bloqueadas no se pueden arrastrar
              hasta vincularlas.
            </p>
            <ul className="divide-y divide-foreground/5">
              {unlinked.map((candidate) => (
                <li
                  key={candidate.slackUserId}
                  className="flex items-center gap-2 py-1.5"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-medium text-foreground">
                      {candidate.displayName}
                    </p>
                    <p className="truncate font-mono text-[11px] text-muted-foreground">
                      {candidate.slackUserId}
                    </p>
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
                    <NativeSelectOption value="">
                      Vincular con…
                    </NativeSelectOption>
                    {props.linkTargets.map((target) => (
                      <NativeSelectOption
                        key={target.personId}
                        value={target.personId}
                      >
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
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              handlePollDates(
                String(form.get("sab") ?? ""),
                String(form.get("dom") ?? ""),
              );
            }}
          >
            <p className="w-full text-xs font-semibold text-foreground">
              Fechas de la encuesta
            </p>
            <p className="-mt-2 w-full text-[11px] text-muted-foreground">
              No se pudieron leer del texto — cargalas manualmente para
              habilitar el armado.
            </p>
            <div className="space-y-1">
              <Label
                htmlFor="guardias-sab"
                className="text-xs text-muted-foreground"
              >
                Sábado
              </Label>
              <Input
                type="date"
                id="guardias-sab"
                name="sab"
                defaultValue={saturdayDate}
                className="h-8 w-40"
              />
            </div>
            <div className="space-y-1">
              <Label
                htmlFor="guardias-dom"
                className="text-xs text-muted-foreground"
              >
                Domingo
              </Label>
              <Input
                type="date"
                id="guardias-dom"
                name="dom"
                defaultValue={sundayDate}
                className="h-8 w-40"
              />
            </div>
            <Button type="submit" size="sm" disabled={pending}>
              Guardar fechas
            </Button>
          </form>
        ) : null}

        <div className="mt-4 border-t border-foreground/5 pt-3">
          <p className="text-xs font-semibold text-foreground">
            Canales de Slack por célula
          </p>
          <p className="text-[11px] text-muted-foreground">
            Todas las células del sistema. El worker de la VPS sincroniza los
            canales con ID cargado (mié–vie ~09:30/~16:30). El bot debe ser
            miembro de cada canal.
          </p>
          <ul className="mt-2 space-y-1.5">
            {props.celulas.map((cell) => (
              <li key={cell.celula}>
                <form
                  key={`${cell.celula}:${cell.channelId}`}
                  className="flex flex-wrap items-center gap-2"
                  onSubmit={(event) => {
                    event.preventDefault();
                    const form = new FormData(event.currentTarget);
                    handleSaveChannel(
                      cell.celula,
                      String(form.get("channelId") ?? ""),
                    );
                  }}
                >
                  <span className="w-20 shrink-0 truncate text-xs font-medium text-foreground">
                    {cell.celula}
                  </span>
                  <Label
                    htmlFor={`guardias-channel-${cell.celula}`}
                    className="sr-only"
                  >
                    ID del canal de {cell.celula}
                  </Label>
                  <Input
                    id={`guardias-channel-${cell.celula}`}
                    name="channelId"
                    defaultValue={cell.channelId}
                    placeholder={
                      cell.channelId ? cell.channelId : "C0ABCDEF123"
                    }
                    className="h-8 min-w-0 flex-1 font-mono"
                  />
                  <Button type="submit" size="sm" disabled={pending}>
                    Guardar
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={pending || !cell.channelId}
                    onClick={() => handleRemoveChannel(cell.celula)}
                    aria-label={`Quitar canal de ${cell.celula}`}
                    className="text-muted-foreground hover:text-destructive"
                  >
                    Quitar
                  </Button>
                </form>
              </li>
            ))}
          </ul>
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
          fontFamily:
            "system-ui, -apple-system, 'Segoe UI', Roboto, Arial, sans-serif",
        }}
      >
        <div
          style={{
            marginBottom: "8px",
            fontSize: "22px",
            fontWeight: 700,
            lineHeight: "28px",
            color: "#111111",
          }}
        >
          Guardias fin de semana
        </div>
        <div
          style={{
            marginBottom: "16px",
            fontSize: "14px",
            lineHeight: "20px",
            color: "#4b5563",
          }}
        >
          {exportSaturdayFull} · {exportSundayFull}
        </div>
        <table
          style={{
            width: "100%",
            borderCollapse: "collapse",
            fontSize: "14px",
            lineHeight: "20px",
          }}
        >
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
              const sabName = exportSabNames[index] ?? "—";
              const domName = exportDomNames[index] ?? "—";
              const striped = index % 2 === 1;
              return (
                <tr
                  key={`export-row-${index}`}
                  style={{ backgroundColor: striped ? "#f9fafb" : "#ffffff" }}
                >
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
              );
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
        <div
          style={{
            marginTop: "12px",
            fontSize: "12px",
            lineHeight: "16px",
            color: "#6b7280",
          }}
        >
          {exportSaturdayShort} ({exportSabNames.length}) · {exportSundayShort}{" "}
          ({exportDomNames.length})
        </div>
      </div>

      <Dialog
        open={rosterOpen}
        onOpenChange={(open) => !open && setRosterOpen(false)}
      >
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Guardias fin de semana</DialogTitle>
            <DialogDescription>
              {roster.label} — {roster.people.length}{" "}
              {roster.people.length === 1 ? "persona" : "personas"}.{" "}
              {dirty
                ? "Hay cambios sin guardar: guardá el armado para que la lista coincida."
                : "Listo para copiar"}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[55vh] overflow-y-auto rounded-lg border border-foreground/10 bg-muted/40 p-3">
            <pre className="font-sans text-sm leading-relaxed whitespace-pre-wrap break-words text-foreground">
              {rosterText}
            </pre>
          </div>
          <DialogFooter>
            <Button
              type="button"
              variant={rosterCopied ? "default" : "outline"}
              onClick={handleCopyRoster}
            >
              {rosterCopied ? (
                <CheckIcon className="size-4" aria-hidden />
              ) : (
                <CopyIcon className="size-4" aria-hidden />
              )}
              {rosterCopied ? "Copiado" : "Copiar texto"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
