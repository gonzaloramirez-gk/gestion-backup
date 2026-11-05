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
 *    height, real gap between cells + a centered hairline divider that keeps
 *    the two day columns visually separate, no outer card).
 *    Day headers are centered stacked labels (sentence case, semibold + a
 *    muted tabular counter directly below), never bordered wrappers. Same
 *    person both days shares the SAME row (both cells filled). No helper
 *    copy. The per-day assigned counters live ONLY here (single source).
 *    Sheet density: 20 fixed
 *    slots per day (LINEUP_SLOTS, no configuration), compact min-h-6 rows
 *    (24px) with hairline dividers (divide-y, no gaps) so pool + full lineup
 *    fit one notebook viewport (1366x768 / 1280x800) without page scroll —
 *    same idea as the Google Sheets grid this replaces (19 users + 1 on-duty
 *    supervisor, all visible at once). Page-natural scroll only on smaller
 *    screens. Empty cells render "Sin asignar" flat dashed drop zones.
 *    Occupied cells/chips are softly rounded sheet rows (subtle radius, no
 *    ring, no shadow): full name only, history dot, ⋮ history menu, subtle
 *    hover fill.
 *    State reads as flat cell tints (emerald = already-assigned, sky =
 *    on-duty, amber text marker = Revisar). Row chrome (grip, ⋮, shield-off,
 *    ×) stays quiet on desktop and reveals on row hover/focus-within (always
 *    visible below lg): opacity-only, so keyboard and touch users never lose
 *    it. Signals (name, last-weekend dot, Revisar marker, on-duty/shield-on,
 *    locked state) stay always visible. Supervisor/both-days/Sab/Dom data
 *    stays internal for grouping/DnD but renders no visible badge or initials
 *    avatar.
 *  - RIGHT "Candidatos" pool panel (35-40%, full width): total
 *    counter, name search, and an aligned sábado | domingo sheet grid (same
 *    row-sync idea as the lineup, columns minmax(0,1fr) with min-w-0 cells
 *    + truncate so long names + ⋮ never break the row, gap-2 between day
 *    columns, centered day headers + the same centered hairline divider as
 *    the lineup, hairline dividers between rows, no outer card). Its day
 *    counters are the pool candidate counts per day (no /20), not the lineup
 *    quotas.
 *    Same person both days shares the SAME pool row (both cells filled);
 *    empty cells render "–" flat. Supervisors are integrated into the
 *    grid (choice none => own row with both cells), draggable, with no
 *    visible badge. No backend schema change (save ensures people rows
 *    for supervisor personIds).
 *    Pool chips are draggable from any cell into the lineup; unlinked
 *    (s:) chips stay locked. Page-natural scroll, no internal scroll.
  *  - Lineup + pool are two independent columns at full width: outer grid is
  *    grid-cols-1 on mobile (stacked) and
  *    lg:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)] with gap-4/lg:gap-6
   *    and items-start, no shared forced height. No internal scroll anywhere
   *    while the content fits (desktop pool keeps overflow-y-auto only as a
   *    safety net for very long candidate lists). No Card wrappers. The
   *    bottom configuration is a md:grid-cols-2 grid of collapsed <details>
   *    (lower hierarchy) with a tiny muted status in each summary: manual add
   *    (candidates + poll-dates fix), links, and the single general Slack
   *    channel info.
   *  - The links disclosure groups "Slack IDs sin reconocer" + "Vínculos
   *    manuales": usuarios que reaccionaron pero cuyo email de Slack no
   *    matchea con ninguna persona. Se les asigna la persona a mano (input de
   *    texto + datalist) y el vínculo se aplica al instante sobre las
   *    reacciones guardadas; también lista los vínculos manuales con "Quitar
   *    vínculo". Cerrada por defecto; el summary muestra el conteo (>0).
 *  - DnD flow: pool chip -> Sab/Dom cell of any row only on valid days
 *    (day availability: saturday-only never drops on Sunday and vice versa;
 *    both/supervisor preload fit both days); cell -> cell (day/row change),
 *    reorder within the same day (swap), cell -> pool to unassign.
 *    Unlinked (s:) chips cannot be dragged — they must be linked first.
 *    Overflow beyond 20 slots is not allowed (the drop is rejected).
 *  - History: every pool/lineup chip has a ⋮ menu with "Ver historial"
 *    (on-demand fetch via getGuardHistoryAction, last 10 assignments)
 *    plus a green presence dot (worked last weekend).
 *  - Realtime (sala única en la VPS, ver use-guardias-realtime): cursors +
 *    presencia sobre el canal de Soketi, más el push autoritativo del tablero.
 *    El estado es server-authoritative: cada mutación viaja por
 *    `applyGuardiasBoardOpAction` (CAS), el servidor publica `board-state`
 *    (revisión + payload resultantes) y TODOS los clientes lo adoptan al
 *    instante con el guard monótono de `adoptAuthoritative`. El polling
 *    queda SOLO como fallback: con realtime live no hay interval (cero rows
 *    read por minuto) y en modo degradado sondea cada 60s. Sin envs de Soketi
 *    la sincronización degrada a polling sin romper nada.
 *    Las asignaciones reales solo llegan a Turso con Guardar; el borrador es
 *    un snapshot global en weekend_drafts (debounce 12s + flush al
 *    ocultar/cerrar) para sobrevivir a la recarga, con updated_by/at solo
 *    informativo.
 *  - Copy rule: user-facing strings in neutral/professional Spanish;
 *    identifiers and comments stay in English.
 */
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { createPortal } from "react-dom";
import { usePathname, useRouter } from "next/navigation";
import {
  DndContext,
  DragOverlay,
  KeyboardSensor,
  PointerSensor,
  TouchSensor,
  closestCenter,
  pointerWithin,
  useSensor,
  useSensors,
  useDraggable,
  useDroppable,
  type CollisionDetection,
  type DragEndEvent,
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
import { candidateAvailability, type AvailabilityDay } from "@/lib/domain/weekend-availability";
import type { GuardiasDayKey } from "@/lib/actions/guardias-board-core";
import type { WeekendDayChoice } from "@/lib/db/schema";
import { cn } from "@/lib/utils";
import {
  rescanGuardiasAction,
  linkSlackPersonAction,
  unlinkSlackPersonAction,
  saveGuardiasAction,
  editPollDatesAction,
  addGuardiasCandidateAction,
  removeGuardiasCandidateAction,
  getGuardHistoryAction,
  saveWeekendDraftAction,
  clearWeekendDraftAction,
} from "@/lib/actions/guardias";
import {
  applyGuardiasBoardOpAction,
  getGuardiasBoardRevisionAction,
  getGuardiasBoardStateAction,
} from "@/lib/actions/guardias-board";
import {
  applyGuardiasOps,
  normalizeBoardPayload,
  type BoardOp,
  type BoardPayload,
} from "@/lib/actions/guardias-board-core";
import {
  useGuardiasRealtime,
  realtimeCursorColorForId,
  realtimeDisplayName,
} from "./use-guardias-realtime";
import {
  cellsToRows,
  gridSig,
  packKeysToRows,
  snapshotDutyToMap,
  snapshotRowsToCells,
  LINEUP_SLOTS,
  LINEUP_DAY_ORDER,
  lineupDay,
  type CellState,
  type CellVersion,
  type LineupDayKey,
  type LineupRow,
  type OnDutyState,
  type SavedBaseline,
} from "./guardias-shared";

export type GuardiasCandidate = {
  /** Resolved personId, or null (unlinked). */
  personId: string | null;
  displayName: string;
  slackUserId: string;
  /** Legacy summary; exact scanned availability takes precedence when present. */
  choice: WeekendDayChoice;
  availableDays?: AvailabilityDay[] | null;
  conflict: boolean;
  workedLastSaturday: boolean;
  workedLastSunday: boolean;
  /** System supervisor (users.role = supervisor) — always preloaded in pool. */
  isSupervisor?: boolean;
};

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
  /** Nombres de célula (ordenados "es"): solo agrupan visualmente el pool. */
  celulas: string[];
  selectedCelula: string;
  /** Canal general único de Slack que lee el worker (solo informativo). */
  generalChannelId: string;
  /** Vínculos manuales Slack → persona (para el panel "Slack IDs sin reconocer"). */
  slackLinks: Array<{ slackUserId: string; personId: string }>;
  /** Encuesta más reciente (null = sin encuesta escaneada). */
  poll: {
    id: string;
    saturdayDate: string | null;
    sundayDate: string | null;
    scannedAt: string;
  } | null;
  candidates: GuardiasCandidate[];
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
  /** Clave del finde efectivo (2 partes o 3/4 con feriado): identifica el
   *  borrador y el ciclo de vida que comparte el servidor. */
  weekendKey: string;
  /** Columnas REALES del armado, en orden cronológico. Sin feriado son dos
   *  (sábado, domingo); con feriado pegado se agrega el viernes o el lunes.
   *  `day` es el día de ventana (`resolveGuardiasWindow().days[i]`). */
  windowDays: Array<{
    date: string;
    day: "friday" | "saturday" | "sunday" | "monday" | "tuesday";
  }>;
  /** Asignaciones guardadas por fecha para los días EXTRA del feriado
   *  (`vie`/`lun`); siembran la grilla antes del primer bootstrap. */
  extraAssignments?: Record<string, string[]>;
  /** Supervisores de guardia por fecha para los días extra. */
  extraOnDuty?: Record<string, string[]>;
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
  /** Personas bajo efecto extendido de sanción ([start, addMonths(end,1)]):
   *  badge-only, keep-listed — nunca excluye ni bloquea el armado. */
  sanctionedPersonIds?: string[];
  /** true = el finde efectivo ya terminó (hoy > domingo): la vista muestra el
   *  estado "el finde terminó", sin armado ni candidatos. La configuración de
   *  canales sigue accesible. */
  weekendOver?: boolean;
};

const MANUAL_CHOICES = [
  { value: "both", label: "Sábado y domingo" },
  { value: "saturday", label: "Solo sábado" },
  { value: "sunday", label: "Solo domingo" },
  { value: "monday", label: "Solo lunes" },
  { value: "tuesday", label: "Solo martes" },
] as const;

const DROP_POOL = "drop:pool";

/**
 * Piso de ancho por columna del Armado (px). Con la ventana multi-día (4
 * columnas: sáb, dom, lun, mar) las celdas quedaban en ~90 px y los nombres se
 * truncaban a 2-3 caracteres; el grid scrollea horizontal en vez de aplastar.
 */
const LINEUP_MIN_COLUMN_PX = 180;

/** Piso de ancho por columna del pool de candidatos (panel derecho, 4 días). */
const POOL_MIN_COLUMN_PX = 190;

/**
 * Drop = dónde está el PUNTERO, no dónde está el centro de la ficha.
 *
 * Con `closestCenter` y fichas anchas (el pool apilado de la ventana multi-día
 * ocupa ~500 px) el centro de la ficha caía en la columna siguiente y soltar
 * "en sábado" terminaba guardando en domingo. `pointerWithin` usa el cursor;
 * si no hay colisión (hueco entre celdas) o el arrastre es por teclado, cae al
 * `closestCenter` de siempre.
 */
const dropCollisionDetection: CollisionDetection = (args) => {
  const within = pointerWithin(args);
  return within.length > 0 ? within : closestCenter(args);
};

/** Storage key for a candidate: linked (p:) or unlinked Slack (s:). */
function keyForCandidate(candidate: GuardiasCandidate): string {
  return candidate.personId
    ? `p:${candidate.personId}`
    : `s:${candidate.slackUserId}`;
}

function isLinkedKey(key: string): boolean {
  return key.startsWith("p:");
}

/** Día de ventana (`resolveGuardiasWindow`) → columna del armado. */
export const LINEUP_KEY_BY_WINDOW_DAY: Record<GuardiasDayKey, LineupDayKey> = {
  friday: "vie",
  saturday: "sab",
  sunday: "dom",
  monday: "lun",  tuesday: "mar",
};

/** Row chrome (grip, ⋮ history, shield-off, remove ×): calm by default on
 *  desktop, revealed on row hover or keyboard focus-within; always visible
 *  below lg (touch/small screens). Opacity-only: layout never shifts and tab
 *  order/touch targets stay intact (never display:none). */
const REVEAL_CHROME =
  "transition-opacity duration-150 lg:opacity-0 lg:group-hover:opacity-100 lg:group-focus-within:opacity-100 lg:focus-visible:opacity-100";

/**
 * Polling del tablero de guardias: es SOLO fallback del realtime. Con Soketi
 * live el servidor empuja `board-state` en cada mutación y no se pollea nada
 * (cero rows read por minuto). Sin realtime (modo básico) se sondea la
 * revisión cada 60s — antes eran 2s fijos (~14.4k/día/viewer) y luego 20s con
 * live; Turso factura por rows read, así que 60s mantiene la convergencia sin
 * amplificar lecturas.
 */
const GUARDIAS_POLL_FALLBACK_MS = 60_000;
/**
 * Mínimo entre reconciliaciones por foco/visibilidad: `focus` y
 * `visibilitychange` llegan juntos al volver a la pestaña y no deben disparar
 * dos lecturas de revisión.
 */
const GUARDIAS_WAKE_MIN_GAP_MS = 30_000;

/** Punto del finde anterior: el domingo gana (naranja) pero el label
 *  menciona ambos días; solo sábado → amarillo; nada → gris. */
function lastWeekendDot(
  sat: boolean,
  sun: boolean,
): { dotClass: string; label: string } {
  if (sun)
    return {
      dotClass: "bg-orange-500 dark:bg-orange-400",
      label: sat
        ? "Trabajó el sábado y el domingo anteriores"
        : "Trabajó el domingo anterior",
    };
  if (sat)
    return {
      dotClass: "bg-yellow-400 dark:bg-yellow-300",
      label: "Trabajó el sábado anterior",
    };
  return {
    dotClass: "bg-muted-foreground/30",
    label: "No trabajó el fin de semana pasado",
  };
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
function poolDragId(key: string, cell?: LineupDayKey): string {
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
  vie?: GuardiasCandidate | null;
  lun?: GuardiasCandidate | null;
  mar?: GuardiasCandidate | null;
};

/** Pool presence: which columns a candidate belongs to. Supervisors with
 *  choice none/conflict render in both columns (always available). */
export function poolPresence(candidate: GuardiasCandidate, days: AvailabilityDay[]) {
  const available = candidateAvailability(candidate, days);
  return { vie: available.includes("friday"), sab: available.includes("saturday"),
    dom: available.includes("sunday"), lun: available.includes("monday"),
    mar: available.includes("tuesday") };
}

/** Día de disponibilidad de una fecha extra respecto del sábado de la ventana
 *  (`-1` viernes, `+1` lunes, `+2` martes). Antes cualquier fecha posterior al
 *  sábado se mapeaba a "monday", así que la columna del martes validaba contra
 *  la disponibilidad del lunes. */
export function availabilityDayOfDate(saturdayDate: string, date: string): AvailabilityDay {
  const sat = Date.parse(`${saturdayDate}T00:00:00Z`)
  const cur = Date.parse(`${date}T00:00:00Z`)
  if (!Number.isFinite(sat) || !Number.isFinite(cur)) return date < saturdayDate ? "friday" : "monday"
  // Offset relativo al SÁBADO: -1 vie, 0 sáb, 1 dom, 2 lun, 3 mar.
  const offset = Math.round((cur - sat) / 86_400_000)
  if (offset === -1) return "friday"
  if (offset === 0) return "saturday"
  if (offset === 1) return "sunday"
  if (offset === 2) return "monday"
  if (offset === 3) return "tuesday"
  return date < saturdayDate ? "friday" : "monday"
}

/** Valid drop days for a real choice: saturday -> [sab], sunday -> [dom],
 *  both -> [sab, dom], none/conflict + supervisor -> [sab, dom] (preloaded),
 *  friday/monday/tuesday (días extra del poll) -> solo esos días, none/conflict
 *  without supervisor (Otros) -> [] (stays blocked). El día extra se suma a los
 *  días base: cualquier persona ya anotada en el finde puede cubrirlo. */
export function validDaysForCandidate(
  candidate: GuardiasCandidate | undefined,
  saturdayDate: string,
  sundayDate: string,
  extraDates: string[] = [],
): string[] {
  if (!candidate || candidate.personId === null) return [];
  const dates = [{ day: "saturday" as const, date: saturdayDate },
    { day: "sunday" as const, date: sundayDate },
    ...extraDates.map(date => ({ day: availabilityDayOfDate(saturdayDate, date), date }))];
  const days = candidateAvailability(candidate, dates.map(entry => entry.day));
  return dates.filter(entry => days.includes(entry.day)).map(entry => entry.date);
}

/** Neutral Spanish message when the target day is not allowed. Lista los días
 *  REALES de la ventana (con la ventana multi-día no alcanza con sáb/dom: un
 *  feriado o un martes del poll se anunciaban como "el feriado"). */
function availabilityMessage(validDays: string[], dayLabels: ReadonlyArray<{ date: string; weekday: string }>): string {
  if (validDays.length === 0) return "No está anotado en ningún día de la guardia"
  const names = validDays.map((date) => dayLabels.find((column) => column.date === date)?.weekday ?? date)
  return `Solo anotado: ${names.join(", ")}`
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
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground/70 hover:bg-muted hover:text-foreground",
          REVEAL_CHROME,
        )}
      >
        <EllipsisVertical aria-hidden className="size-3.5" />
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

/** Badge de sanción (badge-only, keep-listed): la persona sigue disponible. */
function SanctionedBadge() {
  return (
    <span
      title="Bajo sanción — sigue disponible para el armado"
      className="shrink-0 rounded-full bg-timeoff-sanction/10 px-1.5 py-0.5 text-[10px] font-semibold tracking-wide text-timeoff-sanction uppercase"
    >
      Sancionado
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
  workedLastSaturday,
  workedLastSunday,
  locked,
  conflict,
  alreadyAssigned,
  sanctioned,
}: {
  dragId: string;
  name: string;
  personId: string | null;
  workedLastSaturday: boolean;
  workedLastSunday: boolean;
  locked: boolean;
  /** Reaccionó con más de un emoji de día: revisar antes de asignar. */
  conflict?: boolean;
  /** Ya trabaja alguno de los días de guardia: tinte verde sutil (no bloquea). */
  alreadyAssigned?: boolean;
  /** Bajo efecto extendido de sanción: badge-only, sigue arrastrable. */
  sanctioned?: boolean;
}) {
  const { attributes, listeners, setNodeRef, isDragging } = useDraggable({
    id: dragId,
    disabled: locked,
  });
  // Origen flotante tipo Swapy (referencia visual, sin migrar de dnd-kit):
  // mientras la card viaja en el DragOverlay, el origen queda como hueco
  // dashed con silueta (misma altura min-h-6, sin colapso). Al soltar
  // afuera o cancelar, el DragOverlay anima de vuelta (dropAnimation).
  if (isDragging) {
    return (
      <div
        ref={setNodeRef}
        aria-hidden
        className="flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md bg-muted/30 px-2 py-1 text-xs leading-4 text-muted-foreground outline-1 outline-dashed outline-zinc-400/70 transition-colors"
      >
        <span className="min-w-0 flex-1 truncate">{name}</span>
      </div>
    );
  }
  const lastWeekend = lastWeekendDot(workedLastSaturday, workedLastSunday);
  return (
    <div
      ref={setNodeRef}
      {...(locked ? {} : attributes)}
      {...(locked ? {} : listeners)}
      title={locked ? "Vinculá a esta persona antes de asignar" : name}
      aria-disabled={locked}
      className={cn(
        // La ficha entera es el asa de arrastre (PointerSensor con distance 4 y
        // los botones internos frenan la propagación): el grip fijo se comía
        // ~20 px de una columna de 190 y el nombre quedaba en 2-3 letras.
        "group flex min-h-6 min-w-0 touch-none items-center gap-1.5 overflow-hidden rounded-md bg-background px-2 py-1 text-xs leading-4 transition-colors select-none",
        locked ? "cursor-not-allowed opacity-55" : "cursor-grab hover:bg-muted/50 active:cursor-grabbing",
        alreadyAssigned &&
          "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
      )}
    >
      <span
        aria-label={lastWeekend.label}
        title={lastWeekend.label}
        className={cn("size-2 shrink-0 rounded-full", lastWeekend.dotClass)}
      />
      <span className="min-w-0 flex-1 truncate font-medium" title={name}>
        {name}
      </span>
      {sanctioned ? <SanctionedBadge /> : null}
      {conflict ? (
        <span
          title="Reaccionó con más de una opción — revisar antes de asignar"
          className="shrink-0 rounded-full bg-amber-500/15 px-1.5 text-[10px] font-semibold text-amber-700 dark:text-amber-300"
        >
          Revisar
        </span>
      ) : null}
      <span
        aria-label={lastWeekend.label}
        title={lastWeekend.label}
        className={cn("size-2 shrink-0 rounded-full", lastWeekend.dotClass)}
      />
      <CandidateHistoryMenu personId={personId} displayName={name} />
      {locked ? (
        <span className="shrink-0 text-[10px] text-muted-foreground">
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
 *  Minimalista: solo la flecha, con el color fuerte del usuario y borde
 *  blanco (sin nombre ni pastilla). */
function SmoothRemoteCursor({
  xPct,
  yPct,
  accent,
  updatedAt,
  fading,
}: {
  xPct: number;
  yPct: number;
  accent: string;
  updatedAt: number;
  fading: boolean;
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
  workedLastSaturday,
  workedLastSunday,
  isSupervisor,
  isOnDuty,
  onToggleOnDuty,
  onRemove,
  conflict,
  sanctioned,
}: {
  id: string;
  personKey: string;
  name: string;
  workedLastSaturday: boolean;
  workedLastSunday: boolean;
  bothDays?: boolean;
  isSupervisor?: boolean;
  isOnDuty?: boolean;
  onToggleOnDuty?: () => void;
  onRemove: () => void;
  /** Reaccionó con más de un emoji de día: revisar antes de confirmar. */
  conflict?: boolean;
  /** Bajo efecto extendido de sanción: badge-only, sigue en el armado. */
  sanctioned?: boolean;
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
        className="flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md bg-muted/30 px-2 py-1 text-xs leading-4 text-muted-foreground outline-1 outline-dashed outline-zinc-400/70 transition-colors"
      >
        <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground/50">
          <GripVertical aria-hidden className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1 truncate">{name}</span>
      </div>
    );
  }
  const assignedLastWeekend = lastWeekendDot(
    workedLastSaturday,
    workedLastSunday,
  );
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
        // Celda OCUPADA = ficha con superficie propia. Antes usaba
        // bg-background (el MISMO fondo de la página): en tema oscuro sólo se
        // leían el nombre y el punto, y la celda vacía punteada pesaba más que
        // la ocupada. Ahora la ocupada es lo más presente de la grilla y la
        // vacía recede a guía tenue.
        "group flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md bg-muted/60 px-2 py-1 text-xs leading-4 ring-1 ring-foreground/10 ring-inset transition-colors",
        isOnDuty &&
          "bg-sky-500/15 ring-sky-500/30 hover:bg-sky-500/20 dark:bg-sky-400/15",
        locked ? "opacity-55" : !isOnDuty && "hover:bg-muted/80",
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
          "flex size-5 shrink-0 items-center justify-center rounded",
          locked
            ? "cursor-not-allowed text-muted-foreground/40"
            : "cursor-grab touch-none text-muted-foreground/70 hover:text-foreground active:cursor-grabbing",
          REVEAL_CHROME,
        )}
      >
        <GripVertical aria-hidden className="size-3.5" />
      </button>
      <span className="min-w-0 flex-1 truncate" title={name}>
        {name}
      </span>
      {sanctioned ? <SanctionedBadge /> : null}
      {conflict ? (
        <span
          title="Reaccionó con más de una opción — revisar antes de confirmar"
          className="shrink-0 text-[10px] font-semibold tracking-wide text-amber-700 uppercase dark:text-amber-300"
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
            "flex size-5 shrink-0 items-center justify-center rounded",
            isOnDuty
              ? "text-sky-700 hover:bg-sky-200 dark:text-sky-300"
              : "text-muted-foreground/70 hover:bg-muted hover:text-foreground",
            // On-duty shield is a signal (always visible); off is chrome.
            !isOnDuty && REVEAL_CHROME,
          )}
        >
          <ShieldCheck aria-hidden className="size-3.5" />
        </button>
      ) : null}
      <span
        aria-label={assignedLastWeekend.label}
        title={assignedLastWeekend.label}
        className={cn(
          "size-2 shrink-0 rounded-full",
          assignedLastWeekend.dotClass,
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
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-sm text-xs text-muted-foreground hover:bg-muted hover:text-destructive",
          REVEAL_CHROME,
        )}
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
}: {
  dropId: string;
  highlight: boolean;
  /** Día no permitido para el arrastre actual (sin highlight válido). */
  invalid?: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dropId });
  const showValid = highlight || (isOver && !invalid);
  const showInvalid = isOver && invalid === true;
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md border border-dashed border-foreground/10 bg-transparent px-2 py-1 text-xs transition-colors",
        showValid
          ? "border-solid border-emerald-500/40 bg-emerald-500/10 text-emerald-700 ring-1 ring-emerald-500/50 ring-inset dark:text-emerald-300"
          : showInvalid
            ? "border-solid border-destructive/40 bg-destructive/10 text-destructive ring-1 ring-destructive/40 ring-inset"
            : "text-muted-foreground",
      )}
    >
      <GripVertical aria-hidden className="size-3.5 shrink-0 opacity-40" />
      <span className="min-w-0 flex-1 truncate">
        {showValid
          ? "Soltá acá"
          : showInvalid
            ? "No disponible"
            : "Sin asignar"}
      </span>
    </div>
  );
}

/** Synchronized weekend grid: one row = one cell per REAL column, same
 *  height, real gap, no vertical divider, no outer card. Sin feriado son 2
 *  columnas (Sáb|Dom); con feriado pegado se agrega el viernes o el lunes.
 *  Same person across days shares the row. Headers are plain text. */
function WeekendGrid({
  columns,
  rows,
  candidatesById,
  highlightByDate,
  onRemoveCell,
  isOnDuty,
  onToggleOnDuty,
  sanctionedPersonIds,
}: {
  /** Columnas reales del armado, en orden cronológico. */
  columns: Array<{ date: string; key: LineupDayKey; weekday: string; label: string }>;
  /** Filas en orden VISUAL; `cellIndex` es el índice real de la celda. */
  rows: Array<{ row: LineupRow; cellIndex: number }>;
  candidatesById: Map<string, GuardiasCandidate>;
  /** Highlight por fecha (idle/valid/invalid) del arrastre actual. */
  highlightByDate: Map<string, "idle" | "valid" | "invalid">;
  onRemoveCell: (date: string, key: string) => void;
  isOnDuty: (date: string, key: string) => boolean;
  onToggleOnDuty: (date: string, key: string) => void;
  /** Personas sancionadas (efecto extendido): badge-only en el armado. */
  sanctionedPersonIds?: ReadonlySet<string>;
}) {
  const counts = columns.map(
    (column) => rows.filter((entry) => lineupDay(entry.row, column.key) !== null).length,
  );
  // Con 4 columnas (sáb..mar) las celdas se aplastaban y los nombres quedaban
  // en 2-3 caracteres: piso de ancho por columna + scroll horizontal cuando no
  // entra (2026-11-04). El grid nunca comprime por debajo del piso.
  const gridTemplate = {
    gridTemplateColumns: `repeat(${columns.length}, minmax(${LINEUP_MIN_COLUMN_PX}px, 1fr))`,
  };
  const allSortable = useMemo(
    () =>
      columns.flatMap((column) =>
        rows.flatMap((entry) => {
          const key = lineupDay(entry.row, column.key);
          return key ? [slotDragId(column.date, key)] : [];
        }),
      ),
    [columns, rows],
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
    if (key) {
      const candidate = candidatesById.get(key);
      const slotId = slotDragId(date, key);
      const personId = key.startsWith("p:") ? key.slice(2) : null;
      return (
        <AssignedRow
          id={slotId}
          personKey={key}
          name={cellName(key)}
          workedLastSaturday={candidate?.workedLastSaturday ?? false}
          workedLastSunday={candidate?.workedLastSunday ?? false}
          bothDays={candidate?.choice === "both"}
          isSupervisor={candidate?.isSupervisor ?? false}
          isOnDuty={isOnDuty(date, key)}
          onToggleOnDuty={() => onToggleOnDuty(date, key)}
          onRemove={() => onRemoveCell(date, key)}
          conflict={candidate?.conflict ?? false}
          sanctioned={personId !== null && (sanctionedPersonIds?.has(personId) ?? false)}
        />
      );
    }
    const cellId = cellDropId(date, rowIndex);
    return (
      <EmptyCell
        dropId={cellId}
        highlight={highlight === "valid"}
        invalid={highlight === "invalid"}
      />
    );
  }
  return (
    <div className="relative flex min-w-0 flex-1 flex-col gap-1.5 overflow-x-auto">
      <div
        className="grid shrink-0 gap-2 border-b border-foreground/10 px-1 pb-0.5"
        style={gridTemplate}
      >
        {columns.map((column, index) => {
          const highlight = highlightByDate.get(column.date) ?? "idle";
          const active = highlight !== "idle";
          return (
            <div
              key={`header-${column.date}`}
              className={cn(
                "flex min-w-0 flex-col items-center gap-0 transition-opacity",
                index < columns.length - 1 && "border-r border-foreground/10",
                active && highlight === "invalid" && "opacity-60",
              )}
            >
              <p className="max-w-full truncate text-xs leading-tight font-semibold text-foreground">
                {column.weekday} · {column.label}
              </p>
              <span className="text-[11px] leading-tight text-muted-foreground tabular-nums">
                {counts[index]}/{LINEUP_SLOTS}
              </span>
            </div>
          );
        })}
      </div>
      <SortableContext
        items={allSortable}
        strategy={verticalListSortingStrategy}
      >
        <div className="flex flex-1 flex-col divide-y divide-foreground/10">
          {rows.map(({ row, cellIndex }) => (
            <div
              key={`lineup-row-${cellIndex}`}
              className="grid min-h-6 gap-2"
              style={gridTemplate}
            >
              {columns.map((column, columnIndex) => (
                <div
                  key={`cell-${column.date}-${cellIndex}`}
                  className={cn(
                    "flex min-w-0 flex-col justify-center",
                    columnIndex < columns.length - 1 && "border-r border-foreground/10",
                  )}
                >
                  {renderCell(
                    column.date,
                    lineupDay(row, column.key),
                    cellIndex,
                    highlightByDate.get(column.date) ?? "idle",
                  )}
                </div>
              ))}
            </div>
          ))}
          <div className="grid shrink-0 gap-2 px-1" style={gridTemplate}>
            {columns.map((column, index) => (
              <ColumnFooter
                key={`footer-${column.date}`}
                date={column.date}
                highlight={highlightByDate.get(column.date) ?? "idle"}
                full={counts[index] >= LINEUP_SLOTS}
              />
            ))}
          </div>
        </div>
      </SortableContext>
    </div>
  );
}

/** Column footer drop zone ("Arrastrá acá para agregar fila"). Cada columna
 *  tiene su propio droppable: el número de columnas es dinámico (feriado). */
function ColumnFooter({
  date,
  highlight,
  full,
}: {
  date: string;
  highlight: "idle" | "valid" | "invalid";
  full: boolean;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: columnDropId(date) });
  const invalid = highlight === "invalid";
  return (
    <div
      ref={setNodeRef}
      className={cn(
        "py-0.5 text-center text-[11px] transition-colors",
        isOver && !invalid
          ? "text-emerald-700 dark:text-emerald-300"
          : isOver && invalid
            ? "text-destructive"
            : "text-muted-foreground",
      )}
    >
      {isOver && invalid
        ? "No disponible"
        : isOver
          ? "Soltá para agregar fila"
          : full
            ? "Cupo completo (20)"
            : "Arrastrá acá para agregar fila"}
    </div>
  );
}

/** Right-side pool panel: search + aligned Sábado | Domingo grid + return drop zone.
 *  Same person both days shares the SAME row (both cells filled) and never
 *  leaves the pool: green on BOTH cells means they already work some guardia
 *  day. Empty cells render "–" floating. Supervisors are integrated into the
 *  grid, draggable, with no visible badge. Headers are plain text, no outer
 *  card. On desktop the rows scroll inside (the panel matches the lineup height). */
function PoolPanel({
  query,
  onQueryChange,
  poolRows,
  sabCount,
  domCount,
  columns,
  assignedExtra,
  otherGroup,
  assignedSab,
  assignedDom,
  highlightReturn,
  sanctionedPersonIds,
}: {
  query: string;
  onQueryChange: (value: string) => void;
  poolRows: PoolRow[];
  sabCount: number;
  domCount: number;
  columns: Array<{ key: LineupDayKey; weekday: string }>;
  assignedExtra: string[];
  otherGroup: GuardiasCandidate[];
  /** Claves asignadas por día: marcan la ficha del OTRO día como "ya elegida". */
  assignedSab: string[];
  assignedDom: string[];
  highlightReturn: boolean;
  /** Personas sancionadas (efecto extendido): badge-only en el pool. */
  sanctionedPersonIds?: ReadonlySet<string>;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: DROP_POOL });
  const assignedSabSet = useMemo(() => new Set(assignedSab), [assignedSab]);
  const assignedDomSet = useMemo(() => new Set(assignedDom), [assignedDom]);
  function renderPoolCell(
    candidate: GuardiasCandidate | null,
    cell: LineupDayKey,
  ) {
    if (!candidate) {
      return (
        <div
          aria-hidden
          className="flex min-h-6 min-w-0 items-center justify-center overflow-hidden rounded-md bg-muted/20 text-xs text-muted-foreground/60"
        >
          –
        </div>
      );
    }
    const key = keyForCandidate(candidate);
    // Verde = ya trabaja alguno de los días de guardia (ambas celdas de una
    // fila de ambos días se pintan juntas).
    const alreadyAssigned =
      assignedSabSet.has(key) || assignedDomSet.has(key) || assignedExtra.includes(key);
    return (
      <PoolChip
        dragId={poolDragId(key, cell)}
        name={candidate.displayName}
        personId={candidate.personId}
        workedLastSaturday={candidate.workedLastSaturday}
        workedLastSunday={candidate.workedLastSunday}
        locked={candidate.personId === null}
        conflict={candidate.conflict}
        alreadyAssigned={alreadyAssigned}
        sanctioned={
          candidate.personId !== null &&
          (sanctionedPersonIds?.has(candidate.personId) ?? false)
        }
      />
    );
  }
  return (
    <div
    ref={setNodeRef}
    className="flex min-w-0 flex-col gap-1.5 lg:h-full lg:min-h-0"
  >
      <div className="flex min-w-0 shrink-0 items-center justify-between gap-2">
        <p className="min-w-0 flex-1 truncate text-xs font-semibold text-foreground">
          Candidatos
        </p>
        {highlightReturn ? (
          <Badge variant={isOver ? "default" : "outline"} className="shrink-0">
            {isOver ? "Soltá para quitar" : "Arrastrá acá para quitar"}
          </Badge>
        ) : null}
      </div>
      <p className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-0.5 px-1 text-[10px] text-muted-foreground">
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full bg-orange-500 dark:bg-orange-400"
          />
          Trabajó el domingo anterior
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span
            aria-hidden
            className="size-2 shrink-0 rounded-full bg-yellow-400 dark:bg-yellow-300"
          />
          Trabajó el sábado anterior
        </span>
      </p>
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
          className="h-7 pl-8"
        />
      </div>
      {columns.length > 2 ? (
        // Ventana multi-día (3-4 columnas): lado a lado cada ficha queda en
        // ~150 px y el nombre se corta. Se pasa a SECCIONES por día apiladas a
        // todo el ancho del panel: nombre completo y conteo en el header.
        <div className="flex min-w-0 flex-col gap-2 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
          {columns.map((column) => {
            const items = poolRows
              .map((row) => row[column.key])
              .filter((candidate): candidate is GuardiasCandidate => candidate != null)
            return (
              <section
                key={column.key}
                aria-label={`Candidatos ${column.weekday}`}
                className="rounded-lg border border-foreground/10 bg-muted/10 p-2"
              >
                <header className="mb-1.5 flex items-center justify-between gap-2">
                  <span className="min-w-0 truncate text-[11px] font-semibold tracking-wide text-foreground uppercase">
                    {column.weekday}
                  </span>
                  <span
                    title={`${items.length} candidato${items.length === 1 ? "" : "s"} disponibles`}
                    className={cn(
                      "shrink-0 rounded-full px-1.5 text-[10px] font-semibold tabular-nums",
                      items.length > 0 ? "bg-background text-foreground" : "bg-background/60 text-muted-foreground/60",
                    )}
                  >
                    {items.length}
                  </span>
                </header>
                {items.length === 0 ? (
                  <p className="px-1 text-[11px] text-muted-foreground/60">sin reacciones</p>
                ) : (
                  <ul className="flex flex-col gap-1">
                    {items.map((item) => (
                      <li key={`${column.key}-${keyForCandidate(item)}`}>{renderPoolCell(item, column.key)}</li>
                    ))}
                  </ul>
                )}
              </section>
            )
          })}
        </div>
      ) : (
      <div className="relative flex min-w-0 flex-1 flex-col gap-1.5 overflow-x-auto lg:min-h-0">
        <div className="sticky top-0 z-10 grid shrink-0 gap-2 border-b border-foreground/10 bg-background/95 px-1 pb-1.5 backdrop-blur"
          style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(${POOL_MIN_COLUMN_PX}px,1fr))` }}>
          {columns.map(column => {
            const count = column.key === "sab" ? sabCount : column.key === "dom" ? domCount : poolRows.filter(row => row[column.key]).length
            return (
              <div key={column.key} className="flex min-w-0 items-center justify-between gap-1.5">
                <span className="min-w-0 truncate text-[11px] font-semibold tracking-wide text-foreground uppercase">
                  {column.weekday}
                </span>
                <span
                  title={`${count} candidato${count === 1 ? "" : "s"}`}
                  className={cn(
                    "shrink-0 rounded-full px-1.5 text-[10px] font-semibold tabular-nums",
                    count > 0 ? "bg-muted text-foreground" : "bg-muted/40 text-muted-foreground/60",
                  )}
                >
                  {count}
                </span>
              </div>
            )
          })}
        </div>
        <div className="min-w-0 lg:min-h-0 lg:flex-1 lg:overflow-y-auto">
        {poolRows.length === 0 ? (
          <p className="px-1 py-4 text-center text-xs text-muted-foreground">
            Sin candidatos para mostrar.
          </p>
        ) : (
          <ul className="flex flex-col divide-y divide-foreground/10">
            {poolRows.map((row, index) => (
              <li key={`pool-row-${index}-${columns.map(column => row[column.key] ? keyForCandidate(row[column.key]!) : "empty").join("-")}`}
                className="grid min-w-0 gap-2"
                style={{ gridTemplateColumns: `repeat(${columns.length}, minmax(${POOL_MIN_COLUMN_PX}px,1fr))` }}>
                {columns.map(column => {
                  // Columna sin nadie disponible: se dice explícitamente en la
                  // primera fila (antes quedaba un hueco que parecía un error).
                  const columnCount = column.key === "sab" ? sabCount : column.key === "dom" ? domCount : poolRows.filter(item => item[column.key]).length
                  return (
                    <div key={column.key} className="flex min-w-0 flex-col justify-center">
                      {index === 0 && columnCount === 0 ? (
                        <p className="px-1 text-[10px] text-muted-foreground/60">sin reacciones</p>
                      ) : (
                        renderPoolCell(row[column.key] ?? null, column.key)
                      )}
                    </div>
                  )
                })}
              </li>
            ))}
          </ul>
        )}
        </div>
      </div>
      )}
      {otherGroup.length > 0 || query.trim() !== "" ? (
        <section aria-label="Otros">
            <p className="mb-1 flex items-baseline justify-between gap-2 text-[11px] font-medium text-foreground">
            <span
              className="min-w-0"
              title="Reaccionaron a la encuesta pero no marcaron ninguno de los días de esta guardia. Solo se pueden ubicar si se los agrega a mano."
            >
              Otros · sin disponibilidad en estos días
            </span>
            <span className="shrink-0 font-normal text-muted-foreground tabular-nums">
              {otherGroup.length}
            </span>
          </p>
          {otherGroup.length === 0 ? (
            <p className="px-1 py-2 text-xs text-muted-foreground">
              Ningún otro candidato coincide.
            </p>
          ) : (
            <ul className="flex flex-col divide-y divide-foreground/10">
              {otherGroup.map((candidate) => {
                const otherLastWeekend = lastWeekendDot(
                  candidate.workedLastSaturday,
                  candidate.workedLastSunday,
                );
                return (
                  <li
                    key={candidate.slackUserId}
                    className="group flex min-h-6 min-w-0 items-center gap-1.5 overflow-hidden rounded-md bg-background px-2 py-1 text-xs leading-4"
                  >
                    <span
                      className="min-w-0 flex-1 truncate"
                      title={candidate.displayName}
                    >
                      {candidate.displayName}
                    </span>
                    {candidate.personId !== null &&
                    (sanctionedPersonIds?.has(candidate.personId) ?? false) ? (
                      <SanctionedBadge />
                    ) : null}
                    {candidate.conflict ? (
                      <span
                        title="Reaccionó con más de una opción — revisar antes de asignar"
                        className="shrink-0 text-[10px] font-semibold tracking-wide text-amber-700 uppercase dark:text-amber-300"
                      >
                        Revisar
                      </span>
                    ) : null}
                    <span
                      aria-label={otherLastWeekend.label}
                      title={otherLastWeekend.label}
                      className={cn(
                        "size-2 shrink-0 rounded-full",
                        otherLastWeekend.dotClass,
                      )}
                    />
                    <CandidateHistoryMenu
                      personId={candidate.personId}
                      displayName={candidate.displayName}
                    />
                  </li>
                );
              })}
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
      className="grid w-full max-w-none grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)] lg:gap-6"
      aria-busy="true"
      aria-label="Cargando tablero"
    >
      <section aria-label="Armado" className="flex min-w-0 flex-col">
        <div className="mb-1 flex flex-wrap items-center justify-between gap-2">
          <h2 className="text-xs font-semibold text-foreground">
            Armado
          </h2>
        </div>
        <div className="flex flex-1 flex-col gap-1">
          {Array.from({ length: lineupCount }).map((_, index) => (
            <div
              key={`lineup-skeleton-${index}`}
              className="grid min-h-6 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2"
            >
              <div className="h-6 animate-pulse bg-muted/40" />
              <div className="h-6 animate-pulse bg-muted/40" />
            </div>
          ))}
          <p className="px-1 py-2 text-center text-xs text-muted-foreground">
            Cargando tablero…
          </p>
        </div>
      </section>
      <aside aria-label="Candidatos" className="flex min-w-0 flex-col">
        <p className="truncate text-xs font-semibold text-foreground">
          Candidatos
        </p>
        <div className="flex flex-col gap-1">
          {Array.from({ length: poolCount }).map((_, index) => (
            <div
              key={`pool-skeleton-${index}`}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2"
            >
              <div className="h-6 animate-pulse bg-muted/40" />
              <div className="h-6 animate-pulse bg-muted/40" />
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
  // Armado FIJO: 20 lugares por día, sin configuración.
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

  // Columnas REALES del armado: 2 sin feriado (Sáb|Dom), 3 con un feriado
  // pegado (Vie|Sáb|Dom o Sáb|Dom|Lun) y 4 con ambos. La fuente es
  // `windowDays` (derivado de `resolveGuardiasWindow().days`), nunca un 2/3
  // hardcodeado.
  const windowColumns = useMemo(
    () =>
      props.windowDays.map((entry) => {
        const heading = formatDayHeading(entry.date);
        return {
          date: entry.date,
          key: LINEUP_KEY_BY_WINDOW_DAY[entry.day],
          weekday: heading.weekday,
          label: heading.dateLabel,
        };
      }),
    [props.windowDays],
  );
  const dayKeyByDate = useMemo(
    () => new Map(windowColumns.map((column) => [column.date, column.key])),
    [windowColumns],
  );
  const windowDateSet = useMemo(
    () => new Set(windowColumns.map((column) => column.date)),
    [windowColumns],
  );
  const windowDayKeys = useMemo(
    () => windowColumns.map((column) => column.key),
    [windowColumns],
  );
  const extraWindowDates = useMemo(
    () =>
      windowColumns
        .filter((column) => column.date !== saturdayDate && column.date !== sundayDate)
        .map((column) => column.date),
    [windowColumns, saturdayDate, sundayDate],
  );

  /** Días asignados (claves `p:`) del último Guardar por columna. */
  function buildInitialDays(): Record<LineupDayKey, string[]> {
    const days: Record<LineupDayKey, string[]> = { vie: [], sab: [], dom: [], lun: [], mar: [] };
    for (const column of windowColumns) {
      if (column.key === "sab") days.sab = props.initialAssignments.saturday;
      else if (column.key === "dom") days.dom = props.initialAssignments.sunday;
      else days[column.key] = props.extraAssignments?.[column.date] ?? [];
    }
    return days;
  }

  /** Flags on-duty (`fecha|clave`) del último Guardar, incluidos los extras. */
  function buildInitialDuty(): string[] {
    const duty = [
      ...(props.initialOnDuty?.saturday ?? []).map(
        (key) => `${props.dates.saturday}|${key}`,
      ),
      ...(props.initialOnDuty?.sunday ?? []).map(
        (key) => `${props.dates.sunday}|${key}`,
      ),
    ];
    for (const [date, keys] of Object.entries(props.extraOnDuty ?? {})) {
      duty.push(...keys.map((key) => `${date}|${key}`));
    }
    return duty;
  }

  // Sala única en la VPS: selectedCelula queda solo para carga inicial
  // agregada (alta de candidatos, form de canal); no fragmenta el canal.
  const realtime = useGuardiasRealtime({
    currentUserId: viewer.id,
    currentUserName: viewer.name,
    containerRef: boardRef,
    // Push autoritativo del servidor (`board-state`): SIEMPRE se adopta si la
    // revisión es más nueva; el guard monótono vive en adoptAuthoritative. A
    // diferencia del polling, este camino NO se gatea por mutatingRef: el
    // estado commiteado por otro usuario debe ganar cuando su revisión es
    // mayor, aunque este cliente tenga una mutación optimista en vuelo.
    onBoardState: ({ revision, payload }) =>
      adoptAuthoritative(payload as BoardPayload, revision),
  });

  const isDragging = activeId !== null;
  /** Hora del último Guardar propio (pill "Guardado · HH:MM", solo sesión). */
  const [lastSavedAt, setLastSavedAt] = useState<Date | null>(null);
  /** Modal "Texto para RRHH": lista plana de asignados (nombre + email + día). */
  const [rosterOpen, setRosterOpen] = useState(false);
  const [rosterCopied, setRosterCopied] = useState(false);

  /**
   * Grilla global convergente (fuente única): celdas estables
   * `vie|sab|dom|lun:<índice>` con `{personKey|null, v, actorName}` + on-duty
   * por `fecha|clave`. Todos los clientes parten del MISMO snapshot (Guardado
   * + borrador global) y aplican el MISMO log de ops por LWW → misma vista.
   * Sin filas propias/ajenas, sin pendientes, sin fusionados.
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
        vie: typeof row?.vie === "string" ? row.vie : null,
        sab: typeof row?.sab === "string" ? row.sab : null,
        dom: typeof row?.dom === "string" ? row.dom : null,
        lun: typeof row?.lun === "string" ? row.lun : null,
      }));
      return snapshotRowsToCells(cleanRows, initialVersion, initialActorName);
    }
    const packed = packKeysToRows(
      props.initialAssignments.saturday,
      props.initialAssignments.sunday,
    );
    // Overlay del día extra del feriado: las asignaciones guardadas de
    // vie/lun (por fecha) siembran la grilla antes del primer bootstrap.
    for (const [date, keys] of Object.entries(props.extraAssignments ?? {})) {
      const dayKey = dayKeyByDate.get(date);
      if (!dayKey) continue;
      keys.forEach((key, index) => {
        const row = packed[index];
        if (row) row[dayKey] = key;
      });
    }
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
    return snapshotDutyToMap(
      buildInitialDuty(),
      { lamport: 0, actor: "baseline" },
      "Guardado",
    );
  });
  /** Baseline persistido (último Guardar conocido): la grilla se compara
   *  contra esto para calcular `dirty`. Lo actualiza el Guardar propio; los
   *  cambios ajenos llegan por el push `board-state` y no tocan el baseline. */
  const [baseline, setBaseline] = useState<SavedBaseline>(() => ({
    days: buildInitialDays(),
    duty: buildInitialDuty(),
  }));
  /** Tras un Guardar (propio o remoto) el borrador del server se limpió:
   *  se oculta la insignia de borrador ajeno sin necesidad de refresh. */
  const [draftCleared, setDraftCleared] = useState(false);

  /** Revisión autoritativa conocida (polling): -1 = todavía sin sincronizar. */
  const boardRevisionRef = useRef<number>(-1);
  /** Evita que el polling pise una mutación optimista en vuelo. */
  const mutatingRef = useRef(false);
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

  /** Personas sancionadas (efecto extendido): badge-only, keep-listed. */
  const sanctionedSet = useMemo(
    () => new Set(props.sanctionedPersonIds ?? []),
    [props.sanctionedPersonIds],
  );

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
    return validDaysForCandidate(
      candidate,
      saturdayDate,
      sundayDate,
      extraWindowDates,
    ).includes(date);
  }

  /** Filas deterministas desde las celdas convergentes (misma función en todos). */
  const rows = useMemo(() => cellsToRows(cells), [cells]);

  /** Orden VISUAL: los supervisores quedan anclados al final del armado sin
   *  importar en qué celda se los suelte. Cada fila conserva su índice real
   *  de celda (`cellIndex`) para que el drop siga apuntando a la misma celda. */
  const displayRows = useMemo(() => {
    const isSupervisorRow = (row: LineupRow): boolean =>
      LINEUP_DAY_ORDER.some((day) => {
        const key = lineupDay(row, day);
        return key !== null && candidatesById.get(key)?.isSupervisor === true;
      });
    return rows
      .map((row, cellIndex) => ({ row, cellIndex }))
      .map((entry) => ({ ...entry, rank: isSupervisorRow(entry.row) ? 1 : 0 }))
      .sort((a, b) => a.rank - b.rank);
  }, [rows, candidatesById]);

  /** Claves asignadas por columna del armado (vie|sab|dom|lun). */
  const keysByDay = useMemo(() => {
    const map: Record<LineupDayKey, string[]> = { vie: [], sab: [], dom: [], lun: [], mar: [] };
    for (const row of rows) {
      for (const day of LINEUP_DAY_ORDER) {
        const key = lineupDay(row, day);
        if (key !== null) map[day].push(key);
      }
    }
    return map;
  }, [rows]);
  const sabKeys = keysByDay.sab;
  const domKeys = keysByDay.dom;
  /** Flags de guardia activos (incluye huérfanos invisibles; el Guardar filtra). */
  const onDutyKeys = useMemo(() => {
    const set = new Set<string>();
    for (const [key, state] of onDutyMap) {
      if (state.on) set.add(key);
    }
    return set;
  }, [onDutyMap]);

  /** Lista de texto para RRHH: personas ASIGNADAS (incluye supervisores, sin
   *  filtrar), SEPARADA POR DÍA (incluye el feriado pegado). Quien trabaja
   *  varios días aparece en cada sección. Dentro de cada día, orden del armado
   *  y sin repetidos. */
  const roster = useMemo(() => {
    const build = (keys: string[]) => {
      const seen = new Set<string>();
      const people: Array<{ name: string; email: string | null }> = [];
      for (const key of keys) {
        if (!key.startsWith("p:")) continue;
        const personId = key.slice(2);
        if (seen.has(personId)) continue;
        seen.add(personId);
        people.push({
          name: candidatesById.get(key)?.displayName ?? personId,
          email: props.emailByPerson?.[personId] ?? null,
        });
      }
      return people;
    };
    return windowColumns.map((column) => ({
      date: column.date,
      label: formatModalDate(column.date),
      people: build(keysByDay[column.key]),
    }));
  }, [
    keysByDay,
    windowColumns,
    candidatesById,
    props.emailByPerson,
  ]);

  const rosterText = useMemo(() => {
    return [
      "Guardias fin de semana",
      "",
      ...roster.flatMap((section) => [
        section.label,
        ...section.people.map((person) => person.name),
        "",
      ]),
    ].join("\n");
  }, [roster]);

  /** Sucio global convergente: la grilla compartida vs el último Guardar. */
  const dirty = useMemo(() => {
    for (const day of LINEUP_DAY_ORDER) {
      const saved = new Set(baseline.days[day] ?? []);
      const current = keysByDay[day];
      if (current.length !== saved.size) return true;
      for (const key of current) if (!saved.has(key)) return true;
    }
    const savedDuty = new Set(baseline.duty);
    // Solo flags de celdas asignadas cuentan (igual que el Guardar).
    const assigned = new Set(LINEUP_DAY_ORDER.flatMap((day) => keysByDay[day]));
    const currentDuty = new Set(
      [...onDutyKeys].filter((id) => {
        const sep = id.indexOf("|");
        const person = sep === -1 ? id : id.slice(sep + 1);
        return assigned.has(person);
      }),
    );
    const savedAssigned = new Set(
      LINEUP_DAY_ORDER.flatMap((day) => baseline.days[day] ?? []),
    );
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
  }, [keysByDay, onDutyKeys, baseline]);

  /** Payload posicional derivado del estado de render actual. */
  function currentBoardPayload(): BoardPayload {
    return {
      rows: cellsToRows(cells),
      onDuty: [...onDutyKeys],
    };
  }

  /** Aplica un payload autoritativo al estado de render (sin LWW: versiones fijas). */
  function adoptAuthoritative(payload: BoardPayload, revision?: number) {
    if (typeof revision === "number") {
      // Guarda monótona: una respuesta vieja (poll/bootstrap lento) nunca pisa
      // un estado más nuevo ya adoptado.
      if (revision < boardRevisionRef.current) return;
      boardRevisionRef.current = revision;
    }
    const normalized = normalizeBoardPayload(payload, isSupervisorKey);
    setCells(
      snapshotRowsToCells(
        normalized.rows,
        { lamport: 0, actor: "servidor" },
        "Servidor",
      ),
    );
    setOnDutyMap(
      snapshotDutyToMap(
        normalized.onDuty,
        { lamport: 0, actor: "servidor" },
        "Servidor",
      ),
    );
  }

  /**
   * Mutación local: aplica optimista con el MISMO core puro del server y luego
   * manda cada op al action. El resultado autoritativo (revision + payload)
   * reemplaza el estado local del actor.
   */
  async function emitOps(ops: BoardOp[]) {
    if (ops.length === 0) return;
    const optimistic = applyGuardiasOps(
      currentBoardPayload(),
      ops,
      isSupervisorKey,
    );
    if (optimistic.changed) adoptAuthoritative(optimistic.payload);
    mutatingRef.current = true;
    try {
      let last: { revision: number; payload: BoardPayload } | null = null;
      for (const op of ops) {
        const result = await applyGuardiasBoardOpAction(op);
        if (!result.ok) {
          toast.error(result.error);
          break;
        }
        // `ok: true` con `rejected`: el tablero YA se actualizó de forma
        // autoritativa; el aviso explica por qué la ficha no quedó donde se
        // soltó (sin retry automático). El payload igual se adopta abajo.
        if (result.rejected === "occupied") {
          toast.error("Ese lugar ya se ocupó — se actualizó el tablero.");
        } else if (result.rejected === "contention") {
          toast.error("No se pudo guardar por ediciones simultáneas. Probá de nuevo.");
        }
        last = { revision: result.revision, payload: result.payload };
      }
      if (last) adoptAuthoritative(last.payload, last.revision);
      else await syncBoardFromServer(true);
    } catch {
      toast.error("No se pudo sincronizar el tablero");
      await syncBoardFromServer(true);
    } finally {
      mutatingRef.current = false;
    }
  }

  /** Columna del armado para una fecha real de la ventana. */
  function dayOf(date: string): LineupDayKey {
    return dayKeyByDate.get(date) ?? "sab";
  }

  /** Coloca/mueve a una persona en un día (valida vínculo + day-guard). */
  function emitPlace(date: string, personKey: string, index: number) {
    if (!isLinkedKey(personKey)) {
      toast.error("Vinculá a esta persona antes de asignar");
      return;
    }
    if (!isAllowedKey(personKey, date)) {
      toast.error(
        availabilityMessage(validDaysForKey(personKey), windowColumns),
      );
      return;
    }
    void emitOps([{ kind: "place", day: dayOf(date), personKey, index }]);
  }

  /** Quita a la persona de UN día. */
  function emitRemove(date: string, personKey: string) {
    void emitOps([{ kind: "remove", day: dayOf(date), personKey }]);
  }

  /** Quita a la persona del armado completo (todas las columnas reales). */
  function emitRemoveAll(personKey: string) {
    void emitOps(
      windowDayKeys.map((day) => ({ kind: "remove" as const, day, personKey })),
    );
  }

  /** Toggle "de guardia" — solo supervisores vinculados. */
  function handleToggleOnDuty(date: string, key: string) {
    const candidate = candidatesById.get(key);
    if (!candidate?.isSupervisor || !isLinkedKey(key)) {
      toast.error("Solo los supervisores se marcan de guardia");
      return;
    }
    const on = !(onDutyMap.get(onDutyId(date, key))?.on === true);
    void emitOps([{ kind: "toggle-onduty", day: date, personKey: key, on }]);
  }

  /** Polling de revisión: si difiere de la local, reemplaza la grilla. */
  async function syncBoardFromServer(force = false) {
    if (mutatingRef.current && !force) return;
    try {
      const revision = await getGuardiasBoardRevisionAction();
      if (!revision.ok) return;
      if (!force && revision.revision === boardRevisionRef.current) return;
      const state = await getGuardiasBoardStateAction();
      if (!state.ok) return;
      adoptAuthoritative(state.payload, state.revision);
    } catch {
      // Server sin responder: un fallo no rompe el intervalo.
    }
  }

  /**
   * Primer fetch: si el tablero todavía no existe, se crea con el armado que
   * la UI ya veía (evita perder lo guardado); si existe, se adopta el estado
   * autoritativo. A partir de acá manda el server.
   */
  async function bootstrapBoard() {
    if (mutatingRef.current) return;
    try {
      const state = await getGuardiasBoardStateAction(currentBoardPayload());
      if (!state.ok) return;
      adoptAuthoritative(state.payload, state.revision);
    } catch {
      // Sin server: la vista sigue con el estado local (modo degradado).
    }
  }

  const pathname = usePathname();
  /** Ruta ya bootstrapeada: los cambios de estado realtime NO re-leen el estado completo. */
  const bootstrappedPathRef = useRef<string | null>(null);
  /** Promise del bootstrap en curso (evita un doble fetch si el efecto se re-ejecuta). */
  const bootstrapPromiseRef = useRef<Promise<void> | null>(null);
  /** ms epoch de la última reconciliación por foco/visibilidad (throttle anti doble evento). */
  const lastWakeSyncAtRef = useRef(0);
  /** Estado realtime: define si el poll de fallback se activa. */
  const realtimeStatus = realtime.status;
  useEffect(() => {
    if (pathname !== "/guardias" && pathname?.startsWith("/guardias/") !== true) {
      return;
    }
    let cancelled = false;
    let interval: ReturnType<typeof setInterval> | null = null;
    // Solo fallback: con realtime live la convergencia la empuja el server
    // (`board-state`), así que no hay interval y no se leen rows extra.
    const pollMs = realtimeStatus === "live" ? null : GUARDIAS_POLL_FALLBACK_MS;
    // El bootstrap (crea la fila con el seed del armado visible) corre UNA vez
    // por ruta: los cambios de estado del realtime (connecting ↔ live ↔
    // disconnected) reconstruyen el interval pero no re-leen el estado completo
    // del tablero (antes cada transición re-disparaba getGuardiasBoardState).
    let bootstrap: Promise<void>;
    if (bootstrappedPathRef.current === pathname && bootstrapPromiseRef.current) {
      bootstrap = bootstrapPromiseRef.current;
    } else {
      bootstrappedPathRef.current = pathname;
      bootstrap = bootstrapBoard();
      bootstrapPromiseRef.current = bootstrap;
    }
    // El interval arranca recién tras el primer fetch: así el bootstrap corre
    // antes que cualquier chequeo de revisión y no se pierde el estado inicial.
    void bootstrap.finally(() => {
      if (cancelled || pollMs === null) return;
      interval = setInterval(() => {
        if (document.hidden) return;
        void syncBoardFromServer();
      }, pollMs);
    });
    const onWake = () => {
      if (document.hidden) return;
      const now = Date.now();
      // `focus` + `visibilitychange` llegan juntos al volver a la pestaña:
      // una sola lectura de revisión por ventana.
      if (now - lastWakeSyncAtRef.current < GUARDIAS_WAKE_MIN_GAP_MS) return;
      lastWakeSyncAtRef.current = now;
      void syncBoardFromServer();
    };
    document.addEventListener("visibilitychange", onWake);
    window.addEventListener("focus", onWake);
    return () => {
      cancelled = true;
      if (interval) clearInterval(interval);
      document.removeEventListener("visibilitychange", onWake);
      window.removeEventListener("focus", onWake);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pathname, realtimeStatus]);

  // Snapshot global en Turso (sobrevive a la recarga): debounce 12s sobre la
  // grilla convergente. No revalida ni refresca; al montar todos parten del
  // mismo snapshot. Se limpia con el Guardar. updated_by/at es informativo.
  // Throttle: 12s + pausa en blur + flush al ocultar o cerrar
  // (visibilitychange hidden, pagehide, beforeunload).
  //
  // NOTA (T6): el día extra por feriado (vie/lun) NO viaja en el borrador.
  // `saveWeekendDraftAction` (lib/actions/guardias.ts) normaliza las filas a
  // `{sab, dom}` y su payload solo expone sabKeys/domKeys, fuera del alcance
  // autorizado de este cambio. El round-trip del día extra lo garantiza el
  // estado autoritativo `weekend_board_state` (op `place`/`remove` con `day`
  // vie/lun), no el borrador.
  useEffect(() => {
    const sig = gridSig(cells, onDutyMap);
    if (!didInitPersistRef.current) {
      didInitPersistRef.current = true;
      lastPersistedSigRef.current = sig;
      return;
    }
    draftLatestRef.current = {
      sig,
      weekendKey: props.weekendKey,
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

  // Converge con el servidor cuando la grilla compartida está limpia
  // (igual al Guardar): cuotas u otros ajustes no asignados sí se adoptan
  // desde las props frescas. Con cambios sin guardar no se pisa: las ops
  // en vivo ya mantienen la convergencia.
  useEffect(() => {
    if (isDragging || dirty) return;
    const initialDays = buildInitialDays();
    const packed = packKeysToRows(
      props.initialAssignments.saturday,
      props.initialAssignments.sunday,
    );
    for (const day of LINEUP_DAY_ORDER) {
      if (day === "sab" || day === "dom") continue;
      (initialDays[day] ?? []).forEach((key, index) => {
        const row = packed[index];
        if (row) row[day] = key;
      });
    }
    const expectedDuty = new Map<string, OnDutyState>();
    for (const id of buildInitialDuty()) {
      expectedDuty.set(id, {
        on: true,
        v: { lamport: 0, actor: "baseline" },
        actorName: "Guardado",
      });
    }
    // Grilla == servidor: se adopta la prop como baseline vigente.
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
        days: initialDays,
        duty: buildInitialDuty(),
      });
      return;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    props.initialAssignments,
    props.initialOnDuty,
    props.extraAssignments,
    props.extraOnDuty,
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
    const filtered = candidates.filter(matchesPoolQuery);
    const both: GuardiasCandidate[] = [];
    const sabOnly: GuardiasCandidate[] = [];
    const domOnly: GuardiasCandidate[] = [];
    const others: GuardiasCandidate[] = [];
    for (const candidate of filtered) {
      const presence = poolPresence(candidate, props.windowDays.map(entry => entry.day));
      // Sin NINGÚN día de la ventana → Otros. Debe mirar TODAS las columnas:
      // antes solo chequeaba vie/sab/dom/lun, así que quien estaba disponible
      // únicamente el martes caía acá en vez de en su sección.
      if (!Object.values(presence).some(Boolean)) {
        others.push(candidate);
        continue;
      }
      // Ambos días: la ficha queda SIEMPRE en las dos columnas (asignada o
      // no). El verde marca que ya trabaja alguno de los días.
      if (presence.sab && presence.dom) {
        both.push(candidate);
        continue;
      }
      // Un solo día: la ficha queda SIEMPRE en su columna (asignada o no),
      // igual que ambos días. El verde marca que ya trabaja ese día.
      if (presence.sab) sabOnly.push(candidate);
      else domOnly.push(candidate);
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
    props.celulas.forEach((celula, index) => {
      const key = celula.trim().toLowerCase();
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
      // Ambos días: la MISMA ficha va en las dos columnas (como siempre).
      for (const candidate of bothByCelula.get(key) ?? []) {
        rows.push({ sab: candidate, dom: candidate });
      }
      const sabList = sabByCelula.get(key) ?? [];
      const domList = domByCelula.get(key) ?? [];
      const tail = Math.max(sabList.length, domList.length);
      for (let i = 0; i < tail; i++) {
        rows.push({ sab: sabList[i] ?? null, dom: domList[i] ?? null });
      }
    }
    if (props.windowDays.length > 2) {
      rows.length = 0;
      for (const candidate of [...filtered].sort((a, b) => blockRank(celulaKeyOf(a)) - blockRank(celulaKeyOf(b)))) {
        const presence = poolPresence(candidate, props.windowDays.map(entry => entry.day));
        if (!Object.values(presence).some(Boolean)) continue;
        rows.push({ sab: presence.sab ? candidate : null, dom: presence.dom ? candidate : null,
          vie: presence.vie ? candidate : null, lun: presence.lun ? candidate : null,
          mar: presence.mar ? candidate : null });
      }
    }
    return {
      poolRows: rows,
      poolSabCount: rows.filter(row => row.sab).length,
      poolDomCount: rows.filter(row => row.dom).length,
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
    props.windowDays,
  ]);

  const activeParsed = activeId ? parseDragId(activeId) : null;
  const activeCandidate = activeParsed
    ? (candidatesById.get(activeParsed.key) ?? null)
    : null;
  /** Días válidos según el día anotado real: pool y celda respetan la
   *  disponibilidad (sábado solo no entra en domingo y viceversa; el feriado
   *  pegado se suma a los días base). */
  function validDaysForKey(key: string): string[] {
    return validDaysForCandidate(
      candidatesById.get(key),
      saturdayDate,
      sundayDate,
      extraWindowDates,
    );
  }
  const activeValidDays: string[] = activeParsed
    ? validDaysForKey(activeParsed.key)
    : [];
  const draggingAssigned = activeParsed?.kind === "slot";

  function cellOf(date: string, row: LineupRow): string | null {
    const day = dayKeyByDate.get(date);
    return day ? lineupDay(row, day) : null;
  }

  function findRowForSlot(date: string, key: string): number {
    return rows.findIndex((row) => cellOf(date, row) === key);
  }

  /**
   * Primer lugar libre (0..LINEUP_SLOTS-1) de una columna. El armado es de 20
   * lugares fijos: nunca se agrega una fila 21. `null` = columna llena.
   */
  function firstFreeRowIndex(date: string): number | null {
    for (let i = 0; i < LINEUP_SLOTS; i++) {
      const row = rows[i];
      if (!row || cellOf(date, row) === null) return i;
    }
    return null;
  }

  /** Arrastre al pool: quita a la persona del armado completo (todas las columnas). */
  function removeFromAll(key: string) {
    emitRemoveAll(key);
  }

  function handleDragStart(event: DragStartEvent) {
    setActiveId(String(event.active.id));
  }

  function handleDragCancel() {
    setActiveId(null);
  }

  function handleDragEnd(event: DragEndEvent) {
    const activeRaw = String(event.active.id);
    const overRaw = event.over?.id ? String(event.over.id) : null;
    setActiveId(null);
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
      toast.error(availabilityMessage(activeValid, windowColumns));
    }

    if (active.kind === "pool") {
      if (!isLinkedKey(active.key)) {
        toast.error("Vinculá a esta persona antes de asignar");
        return;
      }
      if (over.kind === "pool") return;
      if (over.kind === "column") {
        if (!windowDateSet.has(over.date)) return;
        const already = rows.some(
          (row) => cellOf(over.date, row) === active.key,
        );
        if (already) return;
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        const freeIndex = firstFreeRowIndex(over.date);
        if (freeIndex === null) {
          toast.error("Sin lugares libres ese día");
          return;
        }
        emitPlace(over.date, active.key, freeIndex);
        return;
      }
      if (over.kind === "cell") {
        if (!windowDateSet.has(over.date)) return;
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
        emitPlace(over.date, active.key, over.index);
        return;
      }
      if (over.kind === "slot") {
        // Pool sobre celda ocupada: va al primer lugar libre (sin desplazar).
        if (!windowDateSet.has(over.date)) return;
        const already = rows.some(
          (row) => cellOf(over.date, row) === active.key,
        );
        if (already) return;
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        const freeIndex = firstFreeRowIndex(over.date);
        if (freeIndex === null) {
          toast.error("Sin lugares libres ese día");
          return;
        }
        emitPlace(over.date, active.key, freeIndex);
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
    if (over.kind === "column") {
      if (!windowDateSet.has(over.date)) return;
      if (over.date === active.date) {
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        // Soltado en el pie de la misma columna: mueve al primer lugar libre.
        const freeIndex = firstFreeRowIndex(over.date);
        if (freeIndex === null) {
          toast.error("Sin lugares libres ese día");
          return;
        }
        emitPlace(over.date, active.key, freeIndex);
        return;
      }
      const duplicate = rows.some(
        (row) => cellOf(over.date, row) === active.key,
      );
      if (duplicate) {
        // Ya está en el día destino: solo libera la celda origen (parte el par).
        emitRemove(active.date, active.key);
        return;
      }
      if (blocksDate(over.date)) {
        toastBlocked();
        return;
      }
      const freeIndex = firstFreeRowIndex(over.date);
      if (freeIndex === null) {
        toast.error("Sin lugares libres ese día");
        return;
      }
      // Cambio de día: quitar del origen + colocar en el destino.
      void emitOps([
        { kind: "remove", day: dayOf(active.date), personKey: active.key },
        {
          kind: "place",
          day: dayOf(over.date),
          personKey: active.key,
          index: freeIndex,
        },
      ]);
      return;
    }
    if (over.kind === "cell") {
      if (!windowDateSet.has(over.date)) return;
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
        void emitOps([
          { kind: "remove", day: dayOf(active.date), personKey: active.key },
          {
            kind: "place",
            day: dayOf(over.date),
            personKey: active.key,
            index: over.index,
          },
        ]);
        return;
      }
      if (blocksDate(over.date)) {
        toastBlocked();
        return;
      }
      emitPlace(over.date, active.key, over.index);
      return;
    }
    if (over.kind === "slot") {
      if (!windowDateSet.has(over.date)) return;
      if (over.key === active.key && over.date === active.date) return;
      const targetIndex = rows.findIndex(
        (row) => cellOf(over.date, row) === over.key,
      );
      if (targetIndex === -1) return;
      if (over.date === active.date) {
        if (blocksDate(over.date)) {
          toastBlocked();
          return;
        }
        // Reorden mismo día: swap como secuencia de ops (remove + place + place).
        void emitOps([
          { kind: "remove", day: dayOf(over.date), personKey: over.key },
          {
            kind: "place",
            day: dayOf(over.date),
            personKey: active.key,
            index: targetIndex,
          },
          {
            kind: "place",
            day: dayOf(over.date),
            personKey: over.key,
            index: sourceIndex,
          },
        ]);
        return;
      }
      if (blocksDate(over.date)) {
        toastBlocked();
        return;
      }
      const overValid = validDaysForKey(over.key);
      if (!overValid.includes(active.date)) {
        toast.error(availabilityMessage(overValid, windowColumns));
        return;
      }
      // Cambio de día sobre celda ocupada: swap entre días.
      void emitOps([
        { kind: "remove", day: dayOf(active.date), personKey: active.key },
        { kind: "remove", day: dayOf(over.date), personKey: over.key },
        {
          kind: "place",
          day: dayOf(over.date),
          personKey: active.key,
          index: targetIndex,
        },
        {
          kind: "place",
          day: dayOf(active.date),
          personKey: over.key,
          index: sourceIndex,
        },
      ]);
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
    const droppedUnlinked = LINEUP_DAY_ORDER.flatMap(
      (day) => keysByDay[day],
    ).filter((key) => !key.startsWith("p:")).length;
    // Una entrada por columna REAL del armado (2 sin feriado, 3/4 con feriado).
    const perColumn = windowColumns.map((column) => {
      const personIds = [
        ...new Set(linked(keysByDay[column.key]).filter(isSavablePerson)),
      ];
      // Solo se persiste el flag de celdas asignadas (lo demás queda fuera).
      const onDutyPersonIds = personIds.filter(
        (personId) =>
          onDutyMap.get(onDutyId(column.date, `p:${personId}`))?.on === true,
      );
      return { column, personIds, onDutyPersonIds };
    });
    const payload = perColumn.map(({ column, personIds, onDutyPersonIds }) => ({
      date: column.date,
      personIds,
      onDutyPersonIds,
    }));
    if (droppedUnlinked > 0) {
      toast.error(
        "Hay personas sin vincular que no se pueden guardar — vinculalas primero",
      );
    }
    startTransition(async () => {
      const result = await saveGuardiasAction(payload);
      if (result.ok) {
        toast.success("Armado guardado");
        // Nuevo baseline = lo efectivamente persistido (personIds), en el
        // mismo formato que el board usa para `dirty`.
        const savedDays: Record<LineupDayKey, string[]> = {
          vie: [],
          sab: [],
          dom: [],
          lun: [],
          mar: [],
        };
        const savedDuty: string[] = [];
        for (const { column, personIds, onDutyPersonIds } of perColumn) {
          savedDays[column.key] = personIds.map((id) => `p:${id}`);
          savedDuty.push(
            ...onDutyPersonIds.map((id) => `${column.date}|p:${id}`),
          );
        }
        const savedBaseline: SavedBaseline = { days: savedDays, duty: savedDuty };
        setBaseline(savedBaseline);
        setDraftCleared(true);
        if (draftPersistTimerRef.current)
          clearTimeout(draftPersistTimerRef.current);
        lastPersistedSigRef.current = gridSig(cells, onDutyMap);
        setLastSavedAt(new Date());
        try {
          await clearWeekendDraftAction(props.weekendKey);
        } catch {
          // Sin tabla de borradores el Guardar sigue válido.
        }
        // Sin router.refresh(): el baseline local alcanza para marcar limpio.
        // Los demás clientes adoptan el nuevo estado por el push `board-state`
        // del servidor (fallback: polling de revisión de la vista).
      } else {
        toast.error(result.error ?? "No se pudo guardar");
      }
    });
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
    const input = (linkChoice[slackUserId] ?? "").trim();
    if (!input) {
      toast.error("Escribí el id o el email de la persona");
      return;
    }
    startTransition(async () => {
      const result = await linkSlackPersonAction(slackUserId, input);
      if (result.ok) toast.success("Vinculado");
      else toast.error(result.error ?? "No se pudo vincular");
      router.refresh();
    });
  }

  function handleUnlink(slackUserId: string) {
    startTransition(async () => {
      const result = await unlinkSlackPersonAction(slackUserId);
      if (result.ok) toast.success("Vínculo eliminado");
      else toast.error(result.error ?? "No se pudo quitar el vínculo");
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

  function dayHighlight(date: string): "idle" | "valid" | "invalid" {
    if (!activeParsed) return "idle";
    return activeValidDays.includes(date) ? "valid" : "invalid";
  }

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

  /** Exportación PNG compacta: listas por columna con supervisores filtrados
   *  ANTES de numerar. Solo trabajadores asignados reales, en orden de
   *  armado, sin filas huecas por supervisores excluidos y sin relleno
   *  a 20. El supervisor de guardia va solo en la fila azul final. */
  const { exportNamesByColumn, exportRowCount } = useMemo(() => {
    const isSupervisor = (key: string): boolean =>
      candidatesById.get(key)?.isSupervisor === true;
    const byColumn = windowColumns.map((column) => {
      const seen = new Set<string>();
      const names: string[] = [];
      for (const key of keysByDay[column.key]) {
        if (isSupervisor(key)) continue;
        if (seen.has(key)) continue;
        seen.add(key);
        const candidate = candidatesById.get(key);
        names.push(candidate ? candidate.displayName : key.slice(2));
      }
      return names;
    });
    return {
      exportNamesByColumn: byColumn,
      exportRowCount: byColumn.reduce((max, names) => Math.max(max, names.length), 0),
    };
  }, [windowColumns, keysByDay, candidatesById]);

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

  const exportOnDutyByColumn = windowColumns.map((column) =>
    exportOnDutyNames(column.date, keysByDay[column.key]),
  );
  const hasExportOnDuty = exportOnDutyByColumn.some((names) => names.length > 0);

  const exportFullByColumn = windowColumns.map((column) => formatExportFull(column.date));
  const exportShortByColumn = windowColumns.map(
    (column) => `${capitalizeEs(column.weekday)} · ${column.label}`,
  );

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
    <div className="flex w-full max-w-none flex-col gap-3">
      {props.weekendOver ? (
        <div className="rounded-xl border border-foreground/10 bg-muted/30 px-6 py-16 text-center">
          <p className="text-base font-medium text-foreground">
            El fin de semana terminó
          </p>
          <p className="mt-1 text-sm text-muted-foreground">
            Esperando los candidatos del próximo finde.
          </p>
        </div>
      ) : (
        <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-y border-foreground/10 bg-muted/30 px-2 py-1">
        {/* Estado de guardado (empresarial, sin metadata interna): "Sin guardar"
            sutil con punto ámbar, "Guardado · HH:MM" tras Guardar, y borrador
            ajeno como texto discreto sin ISO. Convergencia/versionado invisibles.
            Vive en la misma fila del toolbar para no gastar alto vertical. */}
        <div
          className="flex min-w-0 flex-wrap items-center gap-2"
          aria-live="polite"
        >
          {dirty ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
              <span aria-hidden className="size-1.5 rounded-full bg-amber-500" />
              Sin guardar
            </span>
          ) : lastSavedAt ? (
            <span className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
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
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
            >
              <span aria-hidden className="size-1.5 rounded-full bg-zinc-400" />
              Hay cambios recientes de {foreignDraft.name}
              {foreignDraft.time ? ` · ${foreignDraft.time}` : ""}
            </span>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-2">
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
              "inline-flex items-center gap-1.5 text-xs text-muted-foreground",
              realtime.status === "disconnected" && "text-destructive",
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
              className="inline-flex items-center gap-1.5 text-xs text-muted-foreground"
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
              <span className="tabular-nums">
                En vivo · {realtime.members.length}
              </span>
            </span>
          ) : null}
          <Button
            type="button"
            variant="ghost"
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
            variant="ghost"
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
            variant="ghost"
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

      <div
        ref={boardRef}
        onMouseMove={realtime.handleMouseMove}
        className="relative min-h-0"
      >
        {/* Cursores vivos (solo en vivo): overlay absoluto sobre el tablero,
            coordenadas en % — sobrevive a full-bleed sin transform, resize y
            scroll de página. pointer-events-none: jamás roba el arrastre.
            Cada cursor suaviza con rAF propio (ver SmoothRemoteCursor). */}
        {realtime.status === "live"
          ? [...realtime.remoteCursors.entries()].map(([id, cursor]) => (
              <SmoothRemoteCursor
                key={id}
                xPct={cursor.xPct}
                yPct={cursor.yPct}
                accent={realtimeCursorColorForId(id)}
                updatedAt={cursor.updatedAt}
                fading={cursor.fading}
              />
            ))
          : null}

        {/* Client-only DnD: the announcer ids generated by dnd-kit differ
            between SSR and the client (DndDescribedBy-2 vs 3). Rendering the
            interactive board only after mount keeps server HTML free of
            useDraggable/useDroppable attributes. Dates use fixed locale "es"
            + timeZone UTC with no Date.now/random in render. */}
        {mounted ? (
          <DndContext
            sensors={sensors}
            collisionDetection={dropCollisionDetection}
            onDragStart={handleDragStart}
            onDragEnd={handleDragEnd}
            onDragCancel={handleDragCancel}
          >
            <div className="grid w-full max-w-none grid-cols-1 items-start gap-4 lg:grid-cols-[minmax(0,1.65fr)_minmax(380px,1fr)] lg:gap-6">
              {/* LEFT — armado en filas sincronizadas (protagonista ~60-65%, scroll de página natural, sin scroll interno) */}
              <section
                aria-label="Armado"
                ref={lineupRef}
                className="flex min-w-0 flex-col"
              >
                {/* Los contadores por día viven en el header de columnas del
                    grid (fuente única): acá queda solo la etiqueta. */}
                <h2 className="mb-0.5 text-xs font-semibold text-foreground">
                  Armado
                </h2>
                {candidates.length === 0 ? (
                  <p className="py-6 text-center text-sm text-muted-foreground">
                    {props.hasPoll
                      ? "Todavía nadie reaccionó."
                      : "Sin candidatos — agregalos manualmente en Configuración."}
                  </p>
                ) : (
                  <WeekendGrid
                    columns={windowColumns}
                    rows={displayRows}
                    candidatesById={candidatesById}
                    highlightByDate={
                      new Map(
                        windowColumns.map((column) => [
                          column.date,
                          dayHighlight(column.date),
                        ]),
                      )
                    }
                    isOnDuty={isCellOnDuty}
                    onToggleOnDuty={handleToggleOnDuty}
                    onRemoveCell={emitRemove}
                    sanctionedPersonIds={sanctionedSet}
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
                  columns={windowColumns}
                  assignedExtra={extraWindowDates.flatMap(date => keysByDay[dayKeyByDate.get(date)!])}
                  otherGroup={otherGroup}
                  assignedSab={sabKeys}
                  assignedDom={domKeys}
                  highlightReturn={draggingAssigned}
                  sanctionedPersonIds={sanctionedSet}
                />
              </aside>
            </div>

            <DragOverlay dropAnimation={{ duration: 200, easing: "ease-out" }}>
              {activeCandidate ? (
                <div className="flex min-h-6 w-[200px] max-w-[200px] items-center gap-1.5 overflow-hidden rounded-md bg-muted px-2 py-1 text-xs leading-4 text-foreground ring-1 ring-foreground/15 ring-inset shadow-lg">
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
        </>
      )}

      {/* Bottom configuration — two-column grid of collapsed disclosures.
          Each summary keeps a tiny muted status so nothing is hidden silently;
          long explanations stay inside the collapsed body. */}
      <div className="grid gap-3 md:grid-cols-2">
        {props.weekendOver ? null : (
        <details className="group rounded-xl border border-foreground/10 px-3 py-2 text-sm">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              Agregar candidato
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              {props.celulas.length}{" "}
              {props.celulas.length === 1 ? "célula" : "células"}
              <ChevronDownIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden
              />
            </span>
          </summary>
        <>
        <div className="grid gap-4 pt-3 md:grid-cols-2">
          {/* Candidatos manuales — para findes sin Slack. Una fila por célula real del sistema. */}
          <div className="space-y-2">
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
            </div>
            <ul className="space-y-1.5">
              {props.celulas.map((celula) => (
                <li
                  key={celula}
                  className="flex items-center justify-between gap-2"
                >
                  <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                    En {celula}
                  </span>
                  <Button
                    type="button"
                    size="sm"
                    variant="outline"
                    onClick={() => handleAddManual(celula)}
                    disabled={pending || !manualPersonId}
                    aria-label={`Agregar candidato en ${celula}`}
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
            <Button type="submit" size="sm" variant="outline" disabled={pending}>
              Guardar fechas
            </Button>
          </form>
        ) : null}
        </>
        </details>
        )}

        <details className="group rounded-xl border border-foreground/10 px-3 py-2 text-sm">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              Canal general de Slack
            </span>
            <span className="flex min-w-0 shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground">
              <span className="max-w-40 truncate font-mono">
                {props.generalChannelId}
              </span>
              <ChevronDownIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden
              />
            </span>
          </summary>
          <p className="pt-3 text-[11px] text-muted-foreground">
            El worker de la VPS lee SOLO este canal para armar la encuesta:{" "}
            <span className="font-mono">{props.generalChannelId}</span>. El bot
            debe ser miembro de ese canal. Cadencia del scan: martes y miércoles
            9 y 16 · jueves 9 y 10 ARG (la decisión es los jueves). Se puede
            sobreescribir con la env{" "}
            <span className="font-mono">SLACK_WEEKEND_CHANNEL_ID</span>.
          </p>
        </details>

        {/* Slack IDs sin reconocer — vínculo manual; colapsada por defecto,
            con el conteo de IDs sin reconocer como estado en el summary. */}
        <details className="group rounded-xl border border-foreground/10 px-3 py-2 text-sm">
          <summary className="flex cursor-pointer list-none items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              Slack IDs sin reconocer
            </span>
            <span className="flex shrink-0 items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums">
              {unlinked.length > 0 ? unlinked.length : null}
              <ChevronDownIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180"
                aria-hidden
              />
            </span>
          </summary>
          <div className="space-y-2 pt-3">
            <p className="text-[11px] text-muted-foreground">
              Usuarios que reaccionaron a la encuesta pero cuyo email de Slack no
              coincide con ninguna persona del sistema. Asignales la persona a
              mano (id interno o email) para vincularlos; el reemplazo es
              inmediato. Sus fichas no se pueden arrastrar hasta vincularlas.
            </p>

            {unlinked.length === 0 ? (
              <p className="text-xs text-muted-foreground">
                Todos los IDs reconocidos.
              </p>
            ) : (
              <ul className="space-y-2">
            {unlinked.map((candidate) => (
              <li
                key={candidate.slackUserId}
                className="flex flex-wrap items-center gap-2"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-medium text-foreground">
                    {candidate.displayName}
                  </p>
                  <p className="truncate font-mono text-[11px] text-muted-foreground">
                    {candidate.slackUserId}
                  </p>
                </div>
                <Input
                  id={`guardias-link-${candidate.slackUserId}`}
                  list={`guardias-link-targets-${candidate.slackUserId}`}
                  value={linkChoice[candidate.slackUserId] ?? ""}
                  onChange={(event) =>
                    setLinkChoice((current) => ({
                      ...current,
                      [candidate.slackUserId]: event.target.value,
                    }))
                  }
                  placeholder="juan.perez o email"
                  aria-label={`Persona a vincular con ${candidate.displayName}`}
                  className="h-8 min-w-40 flex-1"
                  disabled={pending}
                />
                <datalist id={`guardias-link-targets-${candidate.slackUserId}`}>
                  {props.linkTargets.map((target) => (
                    <option key={target.personId} value={target.personId}>
                      {target.displayName}
                    </option>
                  ))}
                </datalist>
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
        )}

            {props.slackLinks.length > 0 ? (
              <div className="space-y-2 border-t border-foreground/5 pt-3">
            <p className="text-xs font-semibold text-foreground">
              Vínculos manuales
            </p>
            <ul className="divide-y divide-foreground/5">
              {props.slackLinks.map((link) => {
                const target = props.linkTargets.find(
                  (item) => item.personId === link.personId,
                );
                return (
                  <li
                    key={link.slackUserId}
                    className="flex items-center justify-between gap-2 py-1.5"
                  >
                    <span className="min-w-0 flex-1 truncate text-xs text-foreground">
                      <span className="font-mono text-[11px] text-muted-foreground">
                        {link.slackUserId}
                      </span>
                      {" → "}
                      {target?.displayName ?? link.personId}
                    </span>
                    <button
                      type="button"
                      onClick={() => handleUnlink(link.slackUserId)}
                      disabled={pending}
                      aria-label={`Quitar vínculo de ${link.slackUserId}`}
                      className="rounded-full px-2 text-xs text-muted-foreground hover:text-destructive"
                    >
                      Quitar vínculo
                    </button>
                  </li>
                );
              })}
              </ul>
            </div>
            ) : null}
          </div>
        </details>
      </div>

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
          {exportFullByColumn.join(" · ")}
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
              {windowColumns.map((column) => (
                <th
                  key={`export-head-${column.date}`}
                  style={{
                    textAlign: "left",
                    padding: "10px 12px",
                    backgroundColor: "#f3f4f6",
                    color: "#111111",
                    border: "1px solid #e5e7eb",
                    fontWeight: 600,
                  }}
                >
                  {capitalizeEs(column.weekday)} · {column.label} ({column.date})
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {Array.from({ length: exportRowCount }).map((_, index) => {
              const striped = index % 2 === 1;
              return (
                <tr
                  key={`export-row-${index}`}
                  style={{ backgroundColor: striped ? "#f9fafb" : "#ffffff" }}
                >
                  {exportNamesByColumn.map((names, columnIndex) => (
                    <td
                      key={`export-cell-${columnIndex}`}
                      style={{
                        padding: "9px 12px",
                        border: "1px solid #e5e7eb",
                        color: "#111111",
                        wordBreak: "break-word",
                        whiteSpace: "normal",
                      }}
                    >
                      {names[index] ?? ""}
                    </td>
                  ))}
                </tr>
              );
            })}
            {hasExportOnDuty ? (
              <tr style={{ backgroundColor: "#E0F2FE" }}>
                {windowColumns.map((column, columnIndex) => {
                  const names = exportOnDutyByColumn[columnIndex] ?? [];
                  return (
                    <td
                      key={`export-onduty-${column.date}`}
                      style={{
                        padding: "9px 12px",
                        border: "1px solid #7dd3fc",
                        color: "#111111",
                        fontWeight: 600,
                        wordBreak: "break-word",
                        whiteSpace: "normal",
                      }}
                    >
                      {names.length > 0 ? `Supervisor: ${names.join(", ")}` : ""}
                    </td>
                  );
                })}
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
          {windowColumns
            .map(
              (_, index) =>
                `${exportShortByColumn[index]} (${exportNamesByColumn[index]?.length ?? 0})`,
            )
            .join(" · ")}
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
              {roster
                .map((section) => `${section.label} ${section.people.length}`)
                .join(" · ")}
              .{" "}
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
