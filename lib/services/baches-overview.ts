/**
 * Baches / Inactividad — overview por persona → tarea → detalle.
 *
 * Vistas SOLO visuales: la capa de datos ya existe y se reutiliza sin
 * reinventarla.
 *
 * Correctness (experiencia de producción previa + baches-unificados 2026-09-14):
 * 1. Las ventanas se RECALCULAN en vivo desde `task_sheet_rows` con
 *    `buildGapDetails` (shim sobre el splitter canónico `splitGapByWindows`,
 *    misma lógica que el sync). NUNCA se lee `gap_windows_json` persistido
 *    (queda viejo hasta el próximo sync). Supabase delega directo a
 *    `buildNetGaps` (piso `thresholdSeconds` 10 min canónico, raw preservado,
 *    neto justificado). Persona vía `preloadRpcMatches` compartido.
 * 2. Un bache NO es un hueco crudo: `buildGapDetails` ya resta almuerzo
 *    (12:55–14:05) y reuniones (busy index) y aplica el piso global de
 *    10 min (`BACHE_MIN_SECONDS`) + `tasks.gap_threshold_seconds`. Acá se
 *    filtra ADEMÁS la cobertura cross-task y cross-source
 *    (`isCoveredByWindows`): si la persona trabajaba en OTRA iniciativa
 *    durante la ventana (planilla o plataforma, cualquier schema), es un
 *    cambio, no un bache — si no, los minutos se inflan y el orden DESC
 *    miente (phantoms A→B→A, capa 1).
 * 3. El scope es por la `users.celula` del OWNER (`GlobalMember.celula`),
 *    NUNCA por el creador de la tarea. El supervisor fuerza su propia
 *    célula; la PM agrupa todas.
 */

import { applyFlexBreaks, BACHE_MIN_SECONDS, clampedJustificationSeconds, parseBacheDaySeconds, type MeetingWindowMs, type PauseCutReason } from "@/lib/domain/baches";
// Re-export de compat (la implementación vive en dominio, client-safe): los
// llamadores existentes (`getBacheWindowsCore`, tests) siguen importando la
// fuente única desde acá sin cambios.
export { applyFlexBreaks } from "@/lib/domain/baches";
import { addDays, eachDateInRange, isISODate, toArgTime, todayISO } from "@/lib/domain/date";
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys";
import { buildNetGaps, isIdleSpan, msToArtDaySeconds, toInterval } from "@/lib/domain/seguimiento";
import type { TaskSheetRow } from "@/lib/domain";
import type { InitiativeDeliveryRow } from "@/lib/db/schema";
import { listDeliveriesByRange } from "@/lib/db/repos/initiatives";
import { listMembersGlobalWithPerson, type GlobalMember } from "@/lib/db/repos/members";
import { listMeetingsByPersonsAndDates } from "@/lib/db/repos/meetings";
import { listSheetRowsByDates } from "@/lib/db/repos/task-sheets";
import { listTasks } from "@/lib/db/repos/tasks";
import { getUserById } from "@/lib/db/repos/users";
import {
  buildActiveJustificationIndex,
  gapJustificationKey,
  gapJustificationKeyOf,
  getActiveForRange,
  type GapJustification,
} from "@/lib/db/repos/gap-justifications";
import { preloadRpcMatches } from "@/lib/services/seguimiento";
import {
  buildBusyIndex,
  buildGapDetails,
  isCoveredByWindows,
  secondsOfDay,
  type BusyInterval,
} from "@/lib/services/task-sheets";

export type BachePeriodo = "semana" | "mes" | "personalizado";

export type BacheRange = {
  desde: string;
  hasta: string;
  periodo: BachePeriodo;
  /** Fecha ancla (respeta el ref válido o hoy). En personalizado = hasta aplicado. */
  ref: string;
  /** Error de validación del rango personalizado (null cuando es válido). */
  rangeError: string | null;
};

/**
 * Tope del rango personalizado: la vista pinta una sección por día y el
 * loader consulta fecha por fecha — la misma cota que `resolveDateRange`
 * (`SEGUIMIENTO_RANGE_MAX_DAYS`).
 */
export const BACHES_CUSTOM_MAX_DAYS = 31;

/** Un bache individual, ya con fecha + ventana wall-clock ART. */
export type BacheItem = {
  /** YYYY-MM-DD (fecha de task_sheet_rows, wall-clock local). */
  date: string;
  /** "YYYY-MM-DD HH:MM:SS" — inicio (fin de la tarea anterior). */
  from: string;
  /** "YYYY-MM-DD HH:MM:SS" — fin (inicio/fin de la tarea siguiente). */
  to: string;
  /** Duración efectiva en segundos (post-almuerzo, post-reuniones; lunch-only). */
  seconds: number;
  /**
   * True cuando una justificación ACTIVA ancla a esta ventana exacta. El
   * bache sigue listado como registro (con su motivo) pero NO cuenta en
   * los netos (`netSeconds`/`netCount`). Solo `active` descuenta; las
   * `voided` nunca llegan al índice.
   */
  justified: boolean;
  /** Motivo de la justificación activa (null cuando no está justificado). */
  justificationMotive: string | null;
  /**
   * Aporte justificado de ESTA ventana en segundos (minutes-aware 2026-09-14):
   * min(sum*60, net de SU ventana) capeado a `seconds` (misma matemática del
   * PM clampado), donde sum es la SUMA apilada de todas las filas activas de
   * la clave (regla R-STACK "Se suman", 2026-09-21). El booleano `justified`
   * sigue para el badge/contéo; `justifiedSeconds` es lo que resta en
   * `netSeconds`. Ausente = 0.
   */
  justifiedSeconds?: number;
  /**
   * True cuando el bache consumió el permitido flexible de su franja
   * (regla 2026-09-16: primeros 15 min por ventana, una sola vez por
   * franja/persona/día/tarea). El bache sigue listado como registro con su
   * badge pero `autoBreakSeconds` resta en `netSeconds`. Los parciales
   * (autoBreakSeconds < seconds) siguen contando en `netCount` porque resta
   * bache; solo los 100 % cubiertos se excluyen del conteo.
   */
  autoBreak: boolean;
  /**
   * Segundos automáticos de ESTA ventana: min(900, segundos-en-ventana
   * netos de almuerzo) capeado a `seconds`. Ausente = 0.
   */
  autoBreakSeconds?: number;
  /**
   * Origen canónico Supabase (2026-09-14): "self" = en-tarea (tarea abierta
   * net>=10min), "gap" = entre-tareas (espera neta>=10min). Solo Supabase lo
   * setea (viene de `buildNetGaps` kind); planilla queda undefined (su
   * `buildGapDetails` no taggea intra vs inter — ver docs/architecture.md).
   * La UI pinta "En tarea"/"Entre tareas" solo cuando está definido.
   */
  kind?: "self" | "gap";
  /**
   * Cortes UI anti-sesgo almuerzo (2026-09-14, SOLO render; lunch-only desde
   * la regla flexible 2026-09-16): tramos netos del self que cruza el
   * almuerzo ("HH:MM", misma matemática del split). La fila sigue siendo UNA
   * entrada contada (totales intactos); la vista pinta el header ("corta en
   * almuerzo") + subfilas por tramo. Ausente en gap (ya partidos) o self sin
   * cruce. Cada pieza lleva `cuts`; el padre lleva `cuts` para el header sin
   * navegar piezas. El break flexible NO corta piezas: va con badge propio.
   */
  pieces?: Array<{ from: string; to: string; seconds: number; cuts?: PauseCutReason[] }>;
  /** Motivos de la pausa que cortó el self (para el header). */
  cuts?: PauseCutReason[];
  /**
   * Transición A→B del gap inter (rotación 2026-09-14, informativa): nombres
   * display + isRotation (el destino ya apareció en el día) + crossSource
   * (planilla↔Supabase). Solo Supabase la setea (viene de `buildNetGaps`
   * transition); planilla queda undefined. La UI la etiqueta
   * "Rotación: X → Y" (+ "vuelve a X") y "Planilla → Supabase" sin tocar
   * totales.
   */
  fromInitiative?: string | null;
  toInitiative?: string | null;
  isRotation?: boolean;
  crossSource?: boolean;
};

/**
 * Cambio de iniciativa / cobertura (hueco que NO es bache): la ventana pisaba
 * trabajo de la MISMA persona en otra iniciativa (planilla o plataforma). Es
 * lo CONTRARIO de un bache, así que vive en una estructura separada (nunca en
 * `baches[]`: contaminaría conteos, netos y el break flexible). No suma a
 * ningún total; solo explica POR QUÉ ese hueco no cuenta.
 */
export type BacheSwitch = {
  /** YYYY-MM-DD (fecha de la ventana). */
  date: string;
  /** Inicio (mismo formato que `BacheItem.from`: wall completo o "HH:MM"). */
  from: string;
  /** Fin (mismo formato que `BacheItem.to`). */
  to: string;
  /** Duración cruda de la ventana cubierta en segundos. */
  seconds: number;
  /**
   * Nombres display de las iniciativas/tareas que cubrieron la ventana
   * (deduplicados, orden de aparición). Puede haber 2+ si el hueco lo
   * cubrieron varias a la vez.
   */
  coveredBy: string[];
};

export type BacheTaskEntry = {
  taskId: string;
  taskTitle: string;
  /** Raw: suma de TODAS las ventanas (incluidas justificadas y break automático). */
  totalSeconds: number;
  /** Raw: cantidad de ventanas (incluidas justificadas y break automático). */
  bacheCount: number;
  /** Segundos en ventanas con justificación activa. */
  justifiedSeconds: number;
  /** Ventanas TOTALMENTE justificadas (aporte == ventana; spec baches-partial-justify 2026-09-21). */
  justifiedCount: number;
  /** Ventanas PARCIALMENTE justificadas (aporte > 0 pero < ventana; siguen pendientes). */
  partialCount: number;
  /** Segundos de break automático (regla flexible 2026-09-16). */
  autoBreakSeconds: number;
  /** Ventanas que consumieron el permitido flexible. */
  autoBreakCount: number;
  /** Neto pendiente = totalSeconds − justifiedSeconds − autoBreakSeconds (lo que ordena). */
  netSeconds: number;
  /**
   * Neto pendiente: ventanas NO cubiertas al 100 %. Lo justificado excluye
   * SOLO los full (los parciales cuentan 1, porque siguen bache); el break
   * automático excluye SOLO los ítems 100 % cubiertos.
   */
  netCount: number;
  /** Cronológicos (fecha ASC, inicio ASC) — se leen como timeline. */
  baches: BacheItem[];
  /** Huecos cubiertos por trabajo en otra iniciativa (NO son baches). */
  switches: BacheSwitch[];
  /** Ventanas cubiertas por otra iniciativa (solo informativo, no totaliza). */
  switchCount: number;
  /** Segundos cubiertos por otra iniciativa (solo informativo, no totaliza). */
  switchSeconds: number;
};

export type BachePersonEntry = {
  /** personId global, o `member:<memberId>` sin link a persona. */
  key: string;
  displayName: string;
  /** Raw: suma de TODAS las ventanas (incluidas justificadas y break automático). */
  totalSeconds: number;
  /** Raw: cantidad de ventanas (incluidas justificadas y break automático). */
  bacheCount: number;
  /** Segundos en ventanas con justificación activa. */
  justifiedSeconds: number;
  /** Ventanas TOTALMENTE justificadas (aporte == ventana; spec baches-partial-justify 2026-09-21). */
  justifiedCount: number;
  /** Ventanas PARCIALMENTE justificadas (aporte > 0 pero < ventana; siguen pendientes). */
  partialCount: number;
  /** Segundos de break automático (regla flexible 2026-09-16). */
  autoBreakSeconds: number;
  /** Ventanas que consumieron el permitido flexible. */
  autoBreakCount: number;
  /** Neto pendiente = totalSeconds − justifiedSeconds − autoBreakSeconds (lo que ordena). */
  netSeconds: number;
  /** Neto pendiente: ventanas NO cubiertas al 100 % (parciales cuentan 1). */
  netCount: number;
  /** Ventanas cubiertas por otra iniciativa (solo informativo, no totaliza). */
  switchCount: number;
  /** Segundos cubiertos por otra iniciativa (solo informativo, no totaliza). */
  switchSeconds: number;
  /** Ordenados DESC por neto. */
  tasks: BacheTaskEntry[];
};

export type BacheCelulaGroup = {
  /** Null = miembros cuya owner no tiene célula ("Sin célula"). */
  celula: string | null;
  /** Raw: suma de TODAS las ventanas (incluidas justificadas y break automático). */
  totalSeconds: number;
  /** Raw: cantidad de ventanas (incluidas justificadas y break automático). */
  bacheCount: number;
  /** Segundos en ventanas con justificación activa. */
  justifiedSeconds: number;
  /** Ventanas TOTALMENTE justificadas (aporte == ventana; spec baches-partial-justify 2026-09-21). */
  justifiedCount: number;
  /** Ventanas PARCIALMENTE justificadas (aporte > 0 pero < ventana; siguen pendientes). */
  partialCount: number;
  /** Segundos de break automático (regla flexible 2026-09-16). */
  autoBreakSeconds: number;
  /** Ventanas que consumieron el permitido flexible. */
  autoBreakCount: number;
  /** Neto pendiente = totalSeconds − justifiedSeconds − autoBreakSeconds (lo que ordena). */
  netSeconds: number;
  /** Neto pendiente: ventanas NO cubiertas al 100 % (parciales cuentan 1). */
  netCount: number;
  /** Ventanas cubiertas por otra iniciativa (solo informativo, no totaliza). */
  switchCount: number;
  /** Segundos cubiertos por otra iniciativa (solo informativo, no totaliza). */
  switchSeconds: number;
  /** Ordenados DESC por neto de bache. */
  persons: BachePersonEntry[];
};

// ---------------------------------------------------------------------------
// Rango Semana / Mes (puro, TZ-safe: el calendario es ART sin DST)
// ---------------------------------------------------------------------------

/** Lunes (ART) de la semana que contiene a `dateISO`. */
export function mondayOfISO(dateISO: string): string {
  const [year, month, day] = dateISO.split("-").map(Number);
  // Mediodía ART == 15:00 UTC: nunca pisa un borde de día, el weekday es ART.
  const weekday = new Date(Date.UTC(year, month - 1, day, 15, 0, 0)).getUTCDay();
  return addDays(dateISO, -((weekday + 6) % 7));
}

/** Semana completa lunes→domingo del ancla. */
export function weekRangeOfISO(ref: string): { desde: string; hasta: string } {
  const monday = mondayOfISO(ref);
  return { desde: monday, hasta: addDays(monday, 6) };
}

/** Mes calendario completo del ancla. */
export function monthRangeOfISO(ref: string): { desde: string; hasta: string } {
  const [year, month] = ref.split("-").map(Number);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const mm = String(month).padStart(2, "0");
  return {
    desde: `${year}-${mm}-01`,
    hasta: `${year}-${mm}-${String(lastDay).padStart(2, "0")}`,
  };
}

/**
 * ?periodo=semana|mes + ?ref=YYYY-MM-DD → rango cerrado. Default: semana
 * actual. `ref` inválido/ausente → hoy ART.
 *
 * ?periodo=personalizado + ?desde=&?hasta= → rango explícito (server-first
 * vía GET, misma convención que `SeguimientoFilters` + `resolveDateRange`).
 * Los presets semana/mes ignoran desde/hasta: mapean a desde/hasta
 * exactamente como antes, la agregación no cambia. El rango personalizado:
 * - desde > hasta → error inline (se devuelve tal cual; `eachDateInRange`
 *   da vacío y la vista pinta solo el error, nunca `alert`).
 * - hasta futuro → clamp a hoy; largo > BACHES_CUSTOM_MAX_DAYS → clamp a
 *   31 días desde `desde`. El clamp se refleja en los valores devueltos
 *   (etiqueta + inputs muestran lo aplicado, sin sorpresas).
 * - una sola fecha válida → día único (como `resolveDateRange`); ninguna →
 *   semana actual + error que lo explica.
 */
export function resolveBachesRange(params: {
  periodo?: string;
  ref?: string;
  desde?: string;
  hasta?: string;
}): BacheRange {
  if (params.periodo === "personalizado") return resolveCustomBachesRange(params);
  const periodo: BachePeriodo = params.periodo === "mes" ? "mes" : "semana";
  const ref = params.ref && isISODate(params.ref) ? params.ref : todayISO();
  const { desde, hasta } = periodo === "mes" ? monthRangeOfISO(ref) : weekRangeOfISO(ref);
  return { desde, hasta, periodo, ref, rangeError: null };
}

function resolveCustomBachesRange(params: { desde?: string; hasta?: string }): BacheRange {
  const today = todayISO();
  const rawDesde = params.desde && isISODate(params.desde) ? params.desde : null;
  const rawHasta = params.hasta && isISODate(params.hasta) ? params.hasta : null;
  if (!rawDesde && !rawHasta) {
    const { desde, hasta } = weekRangeOfISO(today);
    return {
      desde,
      hasta,
      periodo: "personalizado",
      ref: today,
      rangeError: "Elegí un desde y un hasta válidos. Se muestra la semana actual.",
    };
  }
  const desde = rawDesde ?? rawHasta as string;
  const hasta = rawHasta ?? rawDesde as string;
  if (desde > hasta) {
    return {
      desde,
      hasta,
      periodo: "personalizado",
      ref: hasta,
      rangeError: "La fecha desde debe ser anterior o igual a la fecha hasta.",
    };
  }
  // Clamps sanos (visibles: se devuelven aplicados).
  const clampedHasta =
    hasta > today ? today : hasta > addDays(desde, BACHES_CUSTOM_MAX_DAYS - 1)
      ? addDays(desde, BACHES_CUSTOM_MAX_DAYS - 1)
      : hasta;
  if (desde > clampedHasta) {
    return {
      desde,
      hasta: clampedHasta,
      periodo: "personalizado",
      ref: clampedHasta,
      rangeError: "La fecha desde debe ser anterior o igual a la fecha hasta.",
    };
  }
  return { desde, hasta: clampedHasta, periodo: "personalizado", ref: clampedHasta, rangeError: null };
}

/**
 * ?celula=<nombre> de la vista PM: solo vale una célula conocida
 * (`listCelulas`). Desconocida, vacía o ausente → null = "Todas las
 * células" (nunca una página vacía por un valor erróneo).
 */
export function resolveBachesCelula(
  celulaParam: string | undefined,
  knownCelulas: string[],
): string | null {
  if (!celulaParam) return null;
  return knownCelulas.includes(celulaParam) ? celulaParam : null;
}

// ---------------------------------------------------------------------------
// Agregación pura (testeable sin BD)
// ---------------------------------------------------------------------------

/**
 * Bache de plataforma (Supabase) ya precomputado por `loadBachesOverview`:
 * una entrada por (persona, iniciativa). Se mergea al MISMO mapa de personas
 * que los baches de planilla (clave `personId`), así el scope por célula, el
 * orden DESC y los subtotales salen sin lógica duplicada.
 */
export type SupabaseBacheEntry = {
  /** personId global (matcheado con `preloadRpcMatches`). */
  personKey: string;
  displayName: string;
  /** Célula resuelta del roster; null = "Sin célula". */
  celula: string | null;
  /** `supabase:<schemaId>` — namespaced: nunca colisiona con taskIds de planilla. */
  taskId: string;
  taskTitle: string;
  baches: BacheItem[];
  /**
   * Ventanas de TRABAJO de la persona en ESTA iniciativa, por fecha
   * (phantoms A→B→A, capa 1): intervalos crudos de entrega (ms UTC →
   * segundos-del-día ART), SIN los idle-spans (inactividad probada no es
   * trabajo y no cubre). `buildSupabaseBaches` siempre la setea; ausente =
   * sin cobertura (comportamiento legacy). El `taskId` para el filtro vive
   * en la entrada (se excluye la propia iniciativa, como en planilla).
   */
  coverage?: Array<{ date: string; startSec: number; endSec: number }>;
};

export type BachesOverviewInput = {
  tasks: Array<{ id: string; title: string; gapThresholdSeconds: number }>;
  members: Array<Pick<GlobalMember, "id" | "name" | "displayName" | "personId" | "celula">>;
  rowsByTask: ReadonlyMap<string, TaskSheetRow[]>;
  busy: ReadonlyMap<string, BusyInterval[]>;
  /**
   * Células en scope. Null = todas (PM). Array = solo esas (el supervisor
   * pasa SU propia célula forzada).
   */
  scopeCelulas: string[] | null;
  /**
   * Baches de plataforma (Supabase) precomputados. Opcional: la agregación
   * pura sigue funcionando sin BD (sheets-only).
   */
  supabaseBaches?: SupabaseBacheEntry[];
  /**
   * Justificaciones del rango (normalmente `getActiveForRange`). Solo las
   * `active` descuentan del neto pero el bache sigue listado como registro
   * marcado; el índice se construye UNA vez en la agregación.
   */
  justifications?: GapJustification[];
};

// ---------------------------------------------------------------------------
// Agregación pura (testeable sin BD)
// ---------------------------------------------------------------------------

/**
 * Ventana TOTALMENTE justificada (spec baches-partial-justify 2026-09-21):
 * el aporte minutes-aware cubre la ventana entera. El parcial
 * (`justified && !full`) sigue listado, descuenta segundos igual y cuenta en
 * `partialCount` — nunca en `justifiedCount`. Legacy sin `justifiedSeconds`
 * conserva el fallback boolean (cubre = full).
 */
export function isBacheFullyJustified(bache: Pick<BacheItem, "seconds" | "justified" | "justifiedSeconds">): boolean {
  if (!bache.justified) return false;
  const covered = Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0));
  return covered >= bache.seconds;
}

/**
 * Agrega baches persona → tarea → detalle con cobertura cross-task.
 *
 * Por tarea se reutiliza `buildGapDetails` (umbrales + almuerzo + reuniones
 * + merge de lote + intra-tarea ≥ 15 min) y cada ventana se descarta si pisa
 * trabajo de la MISMA persona+fecha en OTRA tarea. El break flexible se
 * aplica por-gap al final (una vez por ventana/persona/día/tarea).
 */
export function aggregateBachesOverview(input: BachesOverviewInput): BacheCelulaGroup[] {
  const { tasks, members, rowsByTask, busy, scopeCelulas, supabaseBaches = [], justifications = [] } = input;
  const memberById = new Map(members.map((member) => [member.id, member]));
  const personKeyOf = (memberId: string): string | null => {
    const member = memberById.get(memberId);
    if (!member) return null;
    return member.personId ?? `member:${member.id}`;
  };
  const inScope = (celula: string | null): boolean =>
    scopeCelulas === null ? true : celula !== null && scopeCelulas.includes(celula);

  // Justificaciones activas del rango, indexadas UNA vez por clave de
  // anclaje (sin N+1). Solo `active` descuenta — `getActiveForRange` ya
  // filtra por status y `buildActiveJustificationIndex` lo reasegura para
  // llamadores puros que pasen filas mixtas.
  const justificationIndex = buildActiveJustificationIndex(justifications);
  // Suma apilada por clave de anclaje (spec baches-partial-justify
  // 2026-09-21, regla R-STACK "Se suman"): `buildActiveJustificationIndex`
  // es last-wins (UNA fila por clave) y sirve para presencia/motivo, pero el
  // APORTE usa la SUMA de todas las filas activas de la clave, capeada al
  // neto en cada ventana (igual que `buildJustifiedMinutesMap` en los
  // diálogos y que el PM clampado). Solo `active` suma — el `if` reasegura
  // para llamadores puros que pasen filas mixtas.
  const stackedMinutesByAnchor = new Map<string, number>();
  for (const row of justifications) {
    if (row.status !== "active") continue;
    const key = gapJustificationKeyOf(row);
    stackedMinutesByAnchor.set(key, (stackedMinutesByAnchor.get(key) ?? 0) + Math.max(0, Math.round(Number(row.minutes))));
  }
  /**
   * Match de una ventana de PLANILLA: la justificación sheets ancla por
   * `memberId` crudo (nunca por `personKey`). El fallback `member:<id>`
   * cubre anclajes legacy que guardaron la clave derivada.
   */
  const matchSheetsJustification = (
    taskId: string,
    memberId: string,
    date: string,
    from: string,
    to: string,
  ): GapJustification | undefined => {
    const windowFrom = normalizeGapHM(from);
    const windowTo = normalizeGapHM(to);
    return (
      justificationIndex.get(gapJustificationKey(taskId, memberId, date, windowFrom, windowTo)) ??
      justificationIndex.get(gapJustificationKey(taskId, `member:${memberId}`, date, windowFrom, windowTo))
    );
  };
  /**
   * Match de una ventana de PLATAFORMA: la justificación Supabase ancla por
   * `personId` (member_id ""), con el taskId namespaced `supabase:<schema>`.
   * `from`/`to` acá ya son "HH:MM" (toArgTime); la normalización es
   * idempotente y comparte LA MISMA que el pintado barra ↔ justificación.
   */
  const matchSupabaseJustification = (
    taskId: string,
    personKey: string,
    date: string,
    from: string,
    to: string,
  ): GapJustification | undefined =>
    justificationIndex.get(
      gapJustificationKey(taskId, "", date, normalizeGapHM(from), normalizeGapHM(to), personKey),
    );
  /**
   * Suma apilada de una ventana de PLANILLA (mismo doble lookup que
   * `matchSheetsJustification`: clave cruda + fallback legacy `member:<id>`).
   */
  const stackedMinutesSheets = (
    taskId: string,
    memberId: string,
    date: string,
    from: string,
    to: string,
  ): number => {
    const windowFrom = normalizeGapHM(from);
    const windowTo = normalizeGapHM(to);
    return (
      (stackedMinutesByAnchor.get(gapJustificationKey(taskId, memberId, date, windowFrom, windowTo)) ?? 0) +
      (stackedMinutesByAnchor.get(gapJustificationKey(taskId, `member:${memberId}`, date, windowFrom, windowTo)) ?? 0)
    );
  };
  /**
   * Suma apilada de una ventana de PLATAFORMA (mismo anclaje por persona
   * que `matchSupabaseJustification`).
   */
  const stackedMinutesSupabase = (
    taskId: string,
    personKey: string,
    date: string,
    from: string,
    to: string,
  ): number =>
    stackedMinutesByAnchor.get(
      gapJustificationKey(taskId, "", date, normalizeGapHM(from), normalizeGapHM(to), personKey),
    ) ?? 0;

  // Cobertura cross-task por persona+fecha desde las filas CRUDAS (sin
  // mergear: para el chequeo de overlap, crudas o mergeadas dan lo mismo).
  const coverage = new Map<string, Array<{ taskId: string; startSec: number; endSec: number }>>();
  for (const [taskId, rows] of rowsByTask) {
    for (const row of rows) {
      if (!row.timestampStart || !row.timestampEnd) continue;
      const personKey = personKeyOf(row.memberId);
      if (!personKey) continue;
      const startSec = secondsOfDay(row.timestampStart);
      const endSec = secondsOfDay(row.timestampEnd);
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
      const key = `${personKey}|${row.date}`;
      const list = coverage.get(key);
      const window = { taskId, startSec, endSec };
      if (list) list.push(window);
      else coverage.set(key, [window]);
    }
  }

  // Cobertura cross-source (phantoms A→B→A, capa 1): las ventanas de trabajo
  // Supabase (todas las schemas, por persona+fecha) entran al MISMO mapa con
  // `taskId: "supabase:<schemaId>"` — el filtro existente (`taskId !== task.id`)
  // excluye la propia e incluye las demás, en ambas direcciones (planilla ve
  // trabajo Supabase y viceversa). Alcance SOLO por personId: las keys
  // `member:<id>` de planilla nunca matchean personIds Supabase (sub-cobertura
  // segura en ese borde, documentada, sin matchs forzados).
  for (const supa of supabaseBaches) {
    for (const cov of supa.coverage ?? []) {
      if (!Number.isFinite(cov.startSec) || !Number.isFinite(cov.endSec) || cov.endSec <= cov.startSec) continue;
      const key = `${supa.personKey}|${cov.date}`;
      const list = coverage.get(key);
      const window = { taskId: supa.taskId, startSec: cov.startSec, endSec: cov.endSec };
      if (list) list.push(window);
      else coverage.set(key, [window]);
    }
  }

  type PersonAcc = {
    key: string;
    displayName: string;
    celula: string | null;
    tasks: Map<string, { taskId: string; taskTitle: string; baches: BacheItem[]; switches: BacheSwitch[] }>;
  };
  const persons = new Map<string, PersonAcc>();

  // Nombres display por taskId para el `coveredBy` de los switches: títulos de
  // planilla (`tasks`) + títulos de iniciativa Supabase (entradas del merge).
  const taskTitleById = new Map<string, string>();
  for (const task of tasks) taskTitleById.set(task.id, task.title);
  for (const supa of supabaseBaches) taskTitleById.set(supa.taskId, supa.taskTitle);

  const taskEntryOf = (
    acc: PersonAcc,
    taskId: string,
    taskTitle: string,
  ): { taskId: string; taskTitle: string; baches: BacheItem[]; switches: BacheSwitch[] } => {
    let entry = acc.tasks.get(taskId);
    if (!entry) {
      entry = { taskId, taskTitle, baches: [], switches: [] };
      acc.tasks.set(taskId, entry);
    }
    return entry;
  };

  /**
   * Nombres de las ventanas que cubren [fromSec, toSec]: reutiliza
   * `isCoveredByWindows` POR VENTANA (misma semántica exacta de overlap
   * estricto de interiores, sin duplicar la regla) y deduplica por nombre
   * preservando el orden de aparición. Lista vacía = nadie cubre.
   */
  const coveredByNames = (
    windows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }>,
    fromSec: number,
    toSec: number,
  ): string[] => {
    const names: string[] = [];
    for (const window of windows) {
      if (!isCoveredByWindows(fromSec, toSec, [{ startSec: window.startSec, endSec: window.endSec }])) continue;
      const label = taskTitleById.get(window.taskId) ?? window.taskId;
      if (!names.includes(label)) names.push(label);
    }
    return names;
  };

  for (const task of tasks) {
    const rows = rowsByTask.get(task.id) ?? [];
    if (rows.length === 0) continue;
    // Piso global de 10 min (regla de negocio): el umbral por tarea solo
    // aplica cuando es MAYOR — misma fórmula que el sync. Sin capar por día
    // (la agregación cuenta TODAS las ventanas como el writer de stats; el
    // tope de 5 es solo de servido en la vista de planilla).
    const threshold = Math.max(Number(task.gapThresholdSeconds ?? 120), BACHE_MIN_SECONDS);
    const details = buildGapDetails(rows, threshold, busy, Infinity);
    for (const [memberId, byDate] of details) {
      const member = memberById.get(memberId);
      if (!member || !inScope(member.celula)) continue;
      const personKey = member.personId ?? `member:${member.id}`;
      let acc = persons.get(personKey);
      if (!acc) {
        acc = {
          key: personKey,
          displayName: member.displayName ?? member.name,
          celula: member.celula,
          tasks: new Map(),
        };
        persons.set(personKey, acc);
      }
      for (const [date, gaps] of byDate) {
        const coverEntries = (coverage.get(`${personKey}|${date}`) ?? []).filter(
          (window) => window.taskId !== task.id,
        );
        for (const gap of gaps) {
          const fromSec = secondsOfDay(gap.from);
          const toSec = secondsOfDay(gap.to);
          if (Number.isFinite(fromSec) && Number.isFinite(toSec) && coverEntries.length > 0) {
            const coveredBy = coveredByNames(coverEntries, fromSec, toSec);
            if (coveredBy.length > 0) {
              // Cambio de iniciativa, no bache: va a la colección separada
              // (fuera de `baches[]`: ningún total ni el flex lo tocan).
              taskEntryOf(acc, task.id, task.title).switches.push({
                date,
                from: gap.from,
                to: gap.to,
                seconds: gap.seconds,
                coveredBy,
              });
              continue;
            }
          }
          const justification = matchSheetsJustification(task.id, memberId, date, gap.from, gap.to);
          // Apilado de parciales (regla R-STACK "Se suman"): el aporte es la
          // SUMA de todas las filas activas de la clave, no la última fila
          // (igual que los diálogos vía `buildJustifiedMinutesMap`). Minutes-aware
          // (igual que el PM clampado): cada ventana aporta min(sum*60, net de
          // SU ventana) capeado a sus seconds (el neto puro sin meetings puede
          // sobrestimar 1' en ese borde; el total del día lo contiene). El
          // diálogo ya era exacto por ventana (neto vivo).
          const stackedMinutes = stackedMinutesSheets(task.id, memberId, date, gap.from, gap.to);
          const justifiedSeconds = justification
            ? Math.min(
                gap.seconds,
                clampedJustificationSeconds(stackedMinutes, justification.windowFrom, justification.windowTo),
              )
            : 0;
          taskEntryOf(acc, task.id, task.title).baches.push({
            date,
            from: gap.from,
            to: gap.to,
            seconds: gap.seconds,
            justified: justification !== undefined,
            justificationMotive: justification?.motive ?? null,
            ...(justification ? { justifiedSeconds } : null),
            // El break flexible se resuelve al final por (tarea, fecha).
            autoBreak: false,
          });
        }
      }
    }
  }

  // Baches de plataforma (Supabase) precomputados: se mergean al MISMO mapa de
  // personas (clave personId), así el scope por célula, el orden DESC y los
  // subtotales reutilizan la lógica de planilla sin duplicarla. Si la persona
  // ya tiene baches de planilla, la entrada se reusa; si no, entra solo cuando
  // su célula está en scope (el supervisor nunca ve fuera de su célula).
  //
  // Las entradas SIN baches se saltean: existen solo por su `coverage` (ya
  // volcada arriba al mapa de cobertura) y crearían personas/tareas vacías.
  for (const supa of supabaseBaches) {
    if (supa.baches.length === 0) continue;
    let acc = persons.get(supa.personKey);
    if (!acc) {
      if (!inScope(supa.celula)) continue;
      acc = {
        key: supa.personKey,
        displayName: supa.displayName,
        celula: supa.celula,
        tasks: new Map(),
      };
      persons.set(supa.personKey, acc);
    }
    // Cada ventana se marca contra el MISMO índice de activas (anclaje por
    // persona); la justificada sigue listada pero descuenta solo su aporte
    // minutes-aware (igual que planilla y que el PM clampado). Antes: mismo
    // chequeo de cobertura que planilla (phantoms A→B→A, capa 1) — el bache
    // que pisa trabajo de la MISMA persona+fecha en OTRA iniciativa (cualquier
    // fuente) es un cambio, no un bache: se descarta entero, sin prorrateo
    // (misma semántica exacta: overlap estricto de interiores, el borde no
    // cubre) y viaja a `switches` (visible en el front, fuera de los totales).
    const marked: BacheItem[] = [];
    for (const bache of supa.baches) {
      const coverEntries = (coverage.get(`${supa.personKey}|${bache.date}`) ?? []).filter(
        (window) => window.taskId !== supa.taskId,
      );
      // from/to Supabase viajan "HH:MM" (minuto exacto, segundos truncados en
      // origen): misma unidad que el resto, con esa precisión heredada.
      // `?? NaN` para reusar el mismo patrón de guarda que planilla.
      const fromSec = parseBacheDaySeconds(bache.from) ?? NaN;
      const toSec = parseBacheDaySeconds(bache.to) ?? NaN;
      if (Number.isFinite(fromSec) && Number.isFinite(toSec) && coverEntries.length > 0) {
        const coveredBy = coveredByNames(coverEntries, fromSec, toSec);
        if (coveredBy.length > 0) {
          taskEntryOf(acc, supa.taskId, supa.taskTitle).switches.push({
            date: bache.date,
            from: bache.from,
            to: bache.to,
            seconds: bache.seconds,
            coveredBy,
          });
          continue;
        }
      }
      const justification = matchSupabaseJustification(
        supa.taskId,
        supa.personKey,
        bache.date,
        bache.from,
        bache.to,
      );
      // Apilado de parciales (regla R-STACK "Se suman"): igual que planilla —
      // el aporte es la SUMA de la clave, capeada al neto de la ventana.
      const stackedMinutes = stackedMinutesSupabase(
        supa.taskId,
        supa.personKey,
        bache.date,
        bache.from,
        bache.to,
      );
      const justifiedSeconds = justification
        ? Math.min(
            bache.seconds,
            clampedJustificationSeconds(stackedMinutes, justification.windowFrom, justification.windowTo),
          )
        : 0;
      marked.push({
        ...bache,
        justified: justification !== undefined,
        justificationMotive: justification?.motive ?? null,
        ...(justification ? { justifiedSeconds } : null),
        // El break flexible se resuelve al final por (tarea, fecha).
        autoBreak: false,
      });
    }
    if (marked.length > 0) {
      taskEntryOf(acc, supa.taskId, supa.taskTitle).baches.push(...marked);
    }
  }

  const byCelula = new Map<string | null, BachePersonEntry[]>();
  for (const acc of persons.values()) {
    const tasks = [...acc.tasks.values()]
      // Una tarea entra si tiene baches O solo-cambios: el caso "no hay bache
      // pero ¿por qué?" (todo cubierto por otra iniciativa) también debe verse.
      .filter((entry) => entry.baches.length > 0 || entry.switches.length > 0)
      .map((entry): BacheTaskEntry => {
        const baches = [...entry.baches].sort((a, b) =>
          a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date),
        );
        // Break flexible (una vez por ventana/persona/día/tarea): marca el
        // primer bache eligible de cada franja ANTES de totalizar. Los switches
        // NUNCA pasan por acá (no son gaps vivos).
        applyFlexBreaks(baches);
        const switches = [...entry.switches].sort((a, b) =>
          a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date),
        );
        const totalSeconds = baches.reduce((sum, bache) => sum + bache.seconds, 0);
        // Minutes-aware (2026-09-14, igual que el PM clampado): cada ventana
        // descuenta min(wall*60, net de SU ventana) capeado a sus seconds, no la
        // ventana completa por boolean. El diálogo ya era exacto por ventana y
        // se mantiene. justifiedCount es FULL-only (parciales → partialCount,
        // spec baches-partial-justify 2026-09-21); el neto del
        // break flexible excluye SOLO los 100 % cubiertos (parciales cuentan).
        const justifiedSeconds = baches.reduce(
          (sum, bache) => sum + Math.min(bache.seconds, bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0)),
          0,
        );
        const justifiedCount = baches.reduce((sum, bache) => sum + (isBacheFullyJustified(bache) ? 1 : 0), 0);
        const partialCount = baches.reduce(
          (sum, bache) => sum + (bache.justified && !isBacheFullyJustified(bache) ? 1 : 0),
          0,
        );
        const autoBreakSeconds = baches.reduce(
          (sum, bache) => sum + Math.min(bache.seconds, bache.autoBreak ? (bache.autoBreakSeconds ?? bache.seconds) : 0),
          0,
        );
        const autoBreakCount = baches.reduce((sum, bache) => sum + (bache.autoBreak ? 1 : 0), 0);
        // Neto pendiente = SOLO lo que cuenta. Por ventana se recorta lo
        // absorbido (justificado + break, cada uno capeado a sus seconds) y se
        // aplica el MISMO piso del sistema (`BACHE_MIN_SECONDS`): un residuo
        // menor a 10 min NO es bache, así que no suma ni cuenta — evita que un
        // hueco de 15 min con 15 de break deje 17 s contando como bache. Los
        // agregados de persona/célula/global suman estos netos, así que la
        // cadena entera queda consistente con la lista que ve el usuario
        // (misma vista para supervisor y PM).
        const residualSeconds = (bache: BacheItem): number => {
          const justified = Math.min(
            bache.seconds,
            bache.justifiedSeconds ?? (bache.justified ? bache.seconds : 0),
          );
          const autoBreak = Math.min(
            bache.seconds,
            bache.autoBreak ? (bache.autoBreakSeconds ?? bache.seconds) : 0,
          );
          return Math.max(0, bache.seconds - Math.min(bache.seconds, justified + autoBreak));
        };
        const countedResiduals = baches
          .map((bache) => residualSeconds(bache))
          .filter((seconds) => seconds >= BACHE_MIN_SECONDS);
        return {
          taskId: entry.taskId,
          taskTitle: entry.taskTitle,
          totalSeconds,
          bacheCount: baches.length,
          justifiedSeconds,
          justifiedCount,
          partialCount,
          autoBreakSeconds,
          autoBreakCount,
          netSeconds: countedResiduals.reduce((sum, seconds) => sum + seconds, 0),
          netCount: countedResiduals.length,
          baches,
          switches,
          switchCount: switches.length,
          switchSeconds: switches.reduce((sum, item) => sum + item.seconds, 0),
        };
      })
      // El ranking ordena por NETO pendiente (lo justificado y el break
      // automático descuentan pero la fila sigue visible como registro).
      .sort((a, b) => b.netSeconds - a.netSeconds || b.netCount - a.netCount);
    if (tasks.length === 0) continue;
    const totalSeconds = tasks.reduce((sum, task) => sum + task.totalSeconds, 0);
    const bacheCount = tasks.reduce((sum, task) => sum + task.bacheCount, 0);
    const justifiedSeconds = tasks.reduce((sum, task) => sum + task.justifiedSeconds, 0);
    const justifiedCount = tasks.reduce((sum, task) => sum + task.justifiedCount, 0);
    const partialCount = tasks.reduce((sum, task) => sum + task.partialCount, 0);
    const autoBreakSeconds = tasks.reduce((sum, task) => sum + task.autoBreakSeconds, 0);
    const autoBreakCount = tasks.reduce((sum, task) => sum + task.autoBreakCount, 0);
    // Neto de la persona = SUMA de los netos de sus tareas (no la fórmula):
    // la fórmula sobre los crudos incluiría los residuos por debajo del piso
    // que la lista no muestra, y el encabezado no cuadraría con los días.
    const netSeconds = tasks.reduce((sum, task) => sum + task.netSeconds, 0);
    const netCount = tasks.reduce((sum, task) => sum + task.netCount, 0);
    // Switches: solo informativo (no entran en ningún neto ni conteo).
    const switchCount = tasks.reduce((sum, task) => sum + task.switchCount, 0);
    const switchSeconds = tasks.reduce((sum, task) => sum + task.switchSeconds, 0);
    const person: BachePersonEntry = {
      key: acc.key,
      displayName: acc.displayName,
      totalSeconds,
      bacheCount,
      justifiedSeconds,
      justifiedCount,
      partialCount,
      autoBreakSeconds,
      autoBreakCount,
      netSeconds,
      netCount,
      switchCount,
      switchSeconds,
      tasks,
    };
    const list = byCelula.get(acc.celula);
    if (list) list.push(person);
    else byCelula.set(acc.celula, [person]);
  }

  const groups: BacheCelulaGroup[] = [...byCelula.entries()].map(([celula, groupPersons]) => {
    const persons = [...groupPersons].sort((a, b) => b.netSeconds - a.netSeconds || b.netCount - a.netCount);
    const totalSeconds = persons.reduce((sum, person) => sum + person.totalSeconds, 0);
    const bacheCount = persons.reduce((sum, person) => sum + person.bacheCount, 0);
    const justifiedSeconds = persons.reduce((sum, person) => sum + person.justifiedSeconds, 0);
    const justifiedCount = persons.reduce((sum, person) => sum + person.justifiedCount, 0);
    const partialCount = persons.reduce((sum, person) => sum + person.partialCount, 0);
    const autoBreakSeconds = persons.reduce((sum, person) => sum + person.autoBreakSeconds, 0);
    const autoBreakCount = persons.reduce((sum, person) => sum + person.autoBreakCount, 0);
    return {
      celula,
      totalSeconds,
      bacheCount,
      justifiedSeconds,
      justifiedCount,
      partialCount,
      autoBreakSeconds,
      autoBreakCount,
      // Mismo criterio que persona/tarea: la suma de los netos visibles.
      netSeconds: persons.reduce((sum, person) => sum + person.netSeconds, 0),
      netCount: persons.reduce((sum, person) => sum + person.netCount, 0),
      switchCount: persons.reduce((sum, person) => sum + person.switchCount, 0),
      switchSeconds: persons.reduce((sum, person) => sum + person.switchSeconds, 0),
      persons,
    };
  });
  // Peor neto primero; "Sin célula" siempre al final.
  groups.sort((a, b) => {
    if (a.celula === null && b.celula !== null) return 1;
    if (b.celula === null && a.celula !== null) return -1;
    return b.netSeconds - a.netSeconds || b.netCount - a.netCount;
  });
  return groups;
}

/**
 * Vista PM — grupos visibles según el filtro de célula:
 * - Con célula elegida: filtro por célula (preserva el agrupado y subtotales).
 * - "Todas las células" (celula null): ranking PLANO global en UN grupo
 *   sintético (celula null), ordenado DESC por neto y luego
 *   netCount. Sin personas devuelve [] para que la vista pinte el empty.
 */
export function selectPmBachesGroups(
  allGroups: BacheCelulaGroup[],
  celula: string | null,
): BacheCelulaGroup[] {
  if (celula) return allGroups.filter((group) => group.celula === celula);
  const persons = allGroups
    .flatMap((group) => group.persons)
    .sort((a, b) => b.netSeconds - a.netSeconds || b.netCount - a.netCount);
  if (persons.length === 0) return [];
  const totalSeconds = persons.reduce((sum, person) => sum + person.totalSeconds, 0);
  const bacheCount = persons.reduce((sum, person) => sum + person.bacheCount, 0);
  const justifiedSeconds = persons.reduce((sum, person) => sum + person.justifiedSeconds, 0);
  const justifiedCount = persons.reduce((sum, person) => sum + person.justifiedCount, 0);
  const partialCount = persons.reduce((sum, person) => sum + person.partialCount, 0);
  const autoBreakSeconds = persons.reduce((sum, person) => sum + person.autoBreakSeconds, 0);
  const autoBreakCount = persons.reduce((sum, person) => sum + person.autoBreakCount, 0);
  return [
    {
      celula: null,
      totalSeconds,
      bacheCount,
      justifiedSeconds,
      justifiedCount,
      partialCount,
      autoBreakSeconds,
      autoBreakCount,
      // Mismo criterio que persona/tarea: la suma de los netos visibles.
      netSeconds: persons.reduce((sum, person) => sum + person.netSeconds, 0),
      netCount: persons.reduce((sum, person) => sum + person.netCount, 0),
      switchCount: persons.reduce((sum, person) => sum + person.switchCount, 0),
      switchSeconds: persons.reduce((sum, person) => sum + person.switchSeconds, 0),
      persons,
    },
  ];
}

// ---------------------------------------------------------------------------
// Entradas con BD (recompute en vivo desde task_sheet_rows)
// ---------------------------------------------------------------------------

async function loadBachesOverview(
  desde: string,
  hasta: string,
  scopeCelulas: string[] | null,
): Promise<BacheCelulaGroup[]> {
  // listTasks (repo, sin cache de React): cada request ve el roster real.
  const [tasks, members, deliveries, justifications] = await Promise.all([
    listTasks(),
    listMembersGlobalWithPerson(),
    listDeliveriesByRange(desde, hasta),
    // Activas del rango (sheets + Supabase) — UNA query; la agregación
    // matchea en memoria por clave de anclaje.
    getActiveForRange(desde, hasta),
  ]);
  const active = tasks.filter((task) => !task.archivedAt);
  const dates = eachDateInRange(desde, hasta);
  const rowsByTask = new Map<string, TaskSheetRow[]>();
  if (dates.length > 0 && active.length > 0) {
    const loaded = await Promise.all(
      active.map(async (task) => ({ id: task.id, rows: await listSheetRowsByDates(task.id, dates) })),
    );
    for (const { id, rows } of loaded) rowsByTask.set(id, rows);
  }
  const allRows = [...rowsByTask.values()].flat();
  const busy = allRows.length > 0 ? await buildBusyIndex(allRows) : new Map();
  const supabaseBaches = await buildSupabaseBaches(deliveries, members, desde, hasta);
  return aggregateBachesOverview({
    tasks: active.map((task) => ({
      id: task.id,
      title: task.title,
      gapThresholdSeconds: task.gapThresholdSeconds,
    })),
    members,
    rowsByTask,
    busy,
    scopeCelulas,
    supabaseBaches,
    justifications,
  });
}

/**
 * Baches de SUPABASE (plataforma): misma semántica que el dashboard PM
 * (`buildDayTimeline` + huecos ≥ `BACHE_MIN_SECONDS`, almuerzo ya descontado),
 * precomputados como entradas por (persona, iniciativa) para mergearlos al
 * overview de planilla. Cada entrada además expone su TRABAJO no-idle por
 * fecha (`coverage`, en segundos ART) para el chequeo cross-source de
 * phantoms en el merge (capa 1).
 *
 * Identidad y célula: `preloadRpcMatches` resuelve `rpc_username` → personId
 * (manual → email exacto → canónico) y el roster aporta displayName + célula
 * con la regla "primer member por personId" (mismo criterio que el dashboard
 * PM). Sin member que linkee la persona → celula null ("Sin célula" en la PM,
 * fuera del scope de un supervisor).
 *
 * Limitación conocida: si el mismo humano tiene un member con `person_id`
 * NULL (link ambiguo por homónimos) y además entregas Supabase matcheadas, se
 * ven como dos entradas (una `member:<id>` de planilla y otra personId de
 * plataforma). No se reestructura el roster para fusionarlas.
 */
async function buildSupabaseBaches(
  deliveries: InitiativeDeliveryRow[],
  members: GlobalMember[],
  desde: string,
  hasta: string,
): Promise<SupabaseBacheEntry[]> {
  if (deliveries.length === 0) return [];

  const memberByPerson = new Map<string, GlobalMember>();
  for (const member of members) {
    if (!member.personId || memberByPerson.has(member.personId)) continue;
    memberByPerson.set(member.personId, member);
  }

  // Matcher bulk: una sola pasada por username distinto (misma semántica).
  const uniqueUsernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>();
  for (const delivery of deliveries) {
    const key = delivery.rpc_username.trim().toLowerCase();
    if (!uniqueUsernames.has(key)) {
      uniqueUsernames.set(key, { rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name });
    }
  }
  const matches = await preloadRpcMatches([...uniqueUsernames.values()]);

  const byPerson = new Map<string, InitiativeDeliveryRow[]>();
  for (const delivery of deliveries) {
    const match = matches.get(delivery.rpc_username.trim().toLowerCase());
    if (!match || match.status !== "matched") continue;
    const list = byPerson.get(match.personId);
    if (list) list.push(delivery);
    else byPerson.set(match.personId, [delivery]);
  }

  const out: SupabaseBacheEntry[] = [];
  // Reuniones por (persona, fecha) en UNA query (exclusión total 2026-09-16):
  // un bache con reunión de Calendar no cuenta ni en sheet ni en plataforma.
  // Orden: lunch (splitter) → meeting (busy) → flex (agregado, sobrevivientes).
  const busyByPersonDay = new Map<string, MeetingWindowMs[]>();
  try {
    const personIds = [...byPerson.keys()];
    const dateArts = [...new Set([...byPerson.values()].flatMap((rows) => rows.map((r) => r.art_date)))].filter(
      (d) => d >= desde && d <= hasta,
    );
    if (personIds.length > 0 && dateArts.length > 0) {
      const meetings = await listMeetingsByPersonsAndDates(personIds, dateArts);
      for (const m of meetings) {
        const fromMs = new Date(m.start).getTime();
        const toMs = new Date(m.end).getTime();
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) continue;
        const key = `${m.personId}|${m.dateArt}`;
        const list = busyByPersonDay.get(key);
        if (list) list.push({ fromMs, toMs });
        else busyByPersonDay.set(key, [{ fromMs, toMs }]);
      }
    }
  } catch {
    // Best-effort: sin reuniones, los baches quedan como antes.
  }
  for (const [personId, personDeliveries] of byPerson) {
    const member = memberByPerson.get(personId);
    const displayName = member?.displayName ?? member?.name ?? personId;
    const celula = member?.celula ?? null;

    // Contexto del día (TODAS las schemas, capa 1): intervalos crudos con su
    // schema para detectar idle-spans. Un idle (≥60 min cubriendo almuerzo sin
    // heartbeat) es inactividad PROBADA, no trabajo: NO cubre baches de otros
    // schemas (si no, escondería inactividad real). Los self-baches (tareas
    // largas no-idle) SÍ cubren — igual que las filas intra de planilla, que
    // entran crudas al mapa.
    type DayWorkInterval = { startMs: number; endMs: number; schemaId: string };
    const dayIntervals = new Map<string, DayWorkInterval[]>();
    for (const delivery of personDeliveries) {
      const iv = toInterval(delivery.submitted_at, delivery.duration_seconds);
      if (!iv) continue;
      const item = { ...iv, schemaId: delivery.schema_id };
      const list = dayIntervals.get(delivery.art_date);
      if (list) list.push(item);
      else dayIntervals.set(delivery.art_date, [item]);
    }
    const idleOfDay = new Map<string, Set<DayWorkInterval>>();
    for (const [artDay, items] of dayIntervals) {
      const idle = new Set<DayWorkInterval>();
      for (const item of items) {
        if (isIdleSpan(item, items)) idle.add(item);
      }
      idleOfDay.set(artDay, idle);
    }

    // Por (día ART, schema): la timeline del día en ESA iniciativa.
    const byDaySchema = new Map<string, InitiativeDeliveryRow[]>();
    for (const delivery of personDeliveries) {
      const key = `${delivery.art_date}|${delivery.schema_id}`;
      const list = byDaySchema.get(key);
      if (list) list.push(delivery);
      else byDaySchema.set(key, [delivery]);
    }

    // Cobertura por schema: ventanas NO-idle del día en segundos-del-día ART
    // (¡ms UTC → wall ART, nunca segundos UTC!). La propia iniciativa se
    // excluye por taskId en el merge; el resto cubre.
    const coverageBySchema = new Map<string, Array<{ date: string; startSec: number; endSec: number }>>();
    for (const [artDay, items] of dayIntervals) {
      const idle = idleOfDay.get(artDay) ?? new Set<DayWorkInterval>();
      for (const item of items) {
        if (idle.has(item)) continue;
        const startSec = msToArtDaySeconds(item.startMs);
        const endSec = msToArtDaySeconds(item.endMs);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
        const list = coverageBySchema.get(item.schemaId);
        const cov = { date: artDay, startSec, endSec };
        if (list) list.push(cov);
        else coverageBySchema.set(item.schemaId, [cov]);
      }
    }

    for (const [key, rows] of byDaySchema) {
      const [artDay, schemaId] = key.split("|");
      // Cinto y tirantes: el repo ya filtra por rango; la ventana también debe
      // caer dentro de [desde, hasta].
      if (artDay < desde || artDay > hasta) continue;
      // Canónico (baches-unificados): buildNetGaps con piso 10 min (raw
      // preservado, counted para totales). Misma matemática que Sheets
      // (splitGapByWindows) + idle-spans + busy de reuniones (lunch primero
      // en el splitter, meeting después sobre piezas post-lunch, flex al
      // final en el agregado sobre sobrevivientes).
      const intervals = rows
        .map((r) => {
          const iv = toInterval(r.submitted_at, r.duration_seconds)
          if (!iv) return null
          // Key/nombre para la transición canónica (en este grupo todos
          // comparten schema: nunca hay rotación intra-grupo, pero el
          // passthrough queda cableado para la UI sin tocar totales).
          return { ...iv, key: r.schema_id, source: "supabase", initiativeName: r.initiative_name ?? null }
        })
        .filter((iv): iv is { startMs: number; endMs: number; key: string; source: string; initiativeName: string | null } => iv !== null)
        .sort((a, b) => a.startMs - b.startMs);
      const busy = busyByPersonDay.get(`${personId}|${artDay}`) ?? [];
      const net = buildNetGaps(intervals, {
        thresholdSeconds: BACHE_MIN_SECONDS,
        ...(busy.length > 0 ? { busy } : null),
      });
      const baches = net.counted.map((gap): BacheItem => ({
        date: artDay,
        // toArgTime → "HH:MM" ART; la fecha ya viaja en `date`.
        from: toArgTime(new Date(gap.fromMs)),
        to: toArgTime(new Date(gap.toMs)),
        seconds: gap.seconds,
        // Sin índice acá (vive en la agregación): se marca al mergear.
        justified: false,
        justificationMotive: null,
        // El break flexible se resuelve en la agregación por (tarea, fecha).
        autoBreak: false,
        // Origen visible (self = en-tarea, gap = entre-tareas): viaja hasta
        // la UI para el badge; las piezas heredan la etiqueta del padre.
        kind: gap.kind,
        // Transición A→B (rotación/crossover, informativa): viaja hasta la
        // UI para "Rotación: X → Y" + "Planilla → Supabase" (totales intactos).
        ...(gap.transition
          ? {
              fromInitiative: gap.transition.fromInitiative,
              toInitiative: gap.transition.toInitiative,
              isRotation: gap.transition.isRotation,
              crossSource: gap.transition.crossSource,
            }
          : null),
        // Cortes UI (una sola entrada contada): el self que cruza el
        // almuerzo expone sus tramos netos + motivos para el header
        // ("corta en almuerzo").
        ...(gap.kind === "self" && gap.pieces && gap.pieces.length > 1
          ? {
              pieces: gap.pieces.map((p) => ({
                from: toArgTime(new Date(p.fromMs)),
                to: toArgTime(new Date(p.toMs)),
                seconds: p.seconds,
                cuts: [...p.cuts],
              })),
              ...(gap.cuts && gap.cuts.length > 0 ? { cuts: [...gap.cuts] } : { cuts: [...(gap.pieces[0]?.cuts ?? [])] }),
            }
          : null),
      }));
      // Entrada SIEMPRE (aunque no tenga baches): su `coverage` es la que cubre
      // baches de OTRA tarea de la misma persona+fecha (capa 1 cross-source). Un
      // día de trabajo denso en la iniciativa (sin baches propios) igual tapa el
      // hueco de planilla: si se descartara acá, ese hueco volvería como phantom
      // en el overview mientras el writer de stats ya lo había descartado. El
      // merge ignora las entradas sin baches (no crea personas/tareas vacías).
      out.push({
        personKey: personId,
        displayName,
        celula,
        taskId: `supabase:${schemaId}`,
        taskTitle: rows[0]?.initiative_name ?? schemaId,
        baches,
        // Ventanas de trabajo propias NO-idle (cubren baches de OTRAS tareas
        // en el merge; la propia se excluye por taskId).
        coverage: coverageBySchema.get(schemaId) ?? [],
      });
    }
  }
  return out;
}

/**
 * Overview del supervisor, forzado a SU `users.celula`. Sin célula → vacío
 * con flag (la página pinta el empty amable, nunca crashea).
 */
export async function getSupervisorBachesOverview(
  userId: string,
  desde: string,
  hasta: string,
): Promise<{ celula: string | null; groups: BacheCelulaGroup[] }> {
  const user = await getUserById(userId);
  const celula = user?.celula && user.celula.trim().length > 0 ? user.celula : null;
  if (!celula) return { celula: null, groups: [] };
  return { celula, groups: await loadBachesOverview(desde, hasta, [celula]) };
}

/** Overview PM: todas las células, agrupadas por célula. */
export async function getPmBachesOverview(
  desde: string,
  hasta: string,
): Promise<BacheCelulaGroup[]> {
  return loadBachesOverview(desde, hasta, null);
}
