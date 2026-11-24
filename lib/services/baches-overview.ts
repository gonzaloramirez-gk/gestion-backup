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
 *    10 min (`BACHE_MIN_SECONDS`) — ÚNICO piso desde rework-baches T4.1:
 *    `tasks.gap_threshold_seconds` quedó deprecado (R1.3) y ya no eleva el
 *    umbral. Acá se filtra ADEMÁS la cobertura cross-task y cross-source
 *    (`isCoveredByWindows`): si la persona trabajaba en OTRA iniciativa
 *    durante la ventana (planilla o plataforma, cualquier schema), es un
 *    cambio, no un bache — si no, los minutos se inflan y el orden DESC
 *    miente (phantoms A→B→A, capa 1).
 * 3. El scope es por la `users.celula` del OWNER (`GlobalMember.celula`),
 *    NUNCA por el creador de la tarea. El supervisor fuerza su propia
 *    célula; la PM agrupa todas.
 */

import {
  BACHE_MIN_SECONDS,
  EXCESS_PERIODS_SEC,
  SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  accumulateCortitoBucketsByMemberDate,
  clampedExcessJustificationSeconds,
  clampedJustificationSeconds,
  parseBacheDaySeconds,
  type ExcessBucket,
  type ExcessGapRange,
  type ExcessPeriod,
  type MeetingWindowMs,
  type PauseCutReason,
} from "@/lib/domain/baches";
import { summarizeBacheTotals } from "@/lib/domain/bache-summary";
import { addDays, eachDateInRange, isISODate, toArgTime, todayISO } from "@/lib/domain/date";
import { platformDayExcessGapRanges } from "@/lib/domain/delivery-daily";
import { normalizeGapHM } from "@/lib/domain/gap-justification-keys";
import { artDateMidnightMs, buildNetGaps, collapseSameStartSessions, isIdleSpan, msToArtDaySeconds, toInterval, unionCoverage, unionCoverNames, type ExternalWorkInterval } from "@/lib/domain/seguimiento";
import type { TaskGapDetail, TaskSheetRowSpan } from "@/lib/domain";
import type { InitiativeDeliveryRow } from "@/lib/db/schema";
import {
  listDeliveriesByRange,
  listDeliveriesByRangeForUsernames,
  listDeliveryActorUsernames,
  listInitiativeToleranceSeconds,
} from "@/lib/db/repos/initiatives-switch";
import { listMembersGlobalWithPerson, type GlobalMember } from "@/lib/db/repos/members-switch";
import { listMeetingsByPersonsAndDates } from "@/lib/db/repos/meetings-switch";
import { listProductivityIntervalsByDateRange } from "@/lib/db/repos/productivity-hours-switch";
import { endOfProductivityDayIso } from "@/lib/domain/productivity-hours";
import { listSheetRowSpansByTaskIds } from "@/lib/db/repos/task-sheets-switch";
import { withReadCache } from "@/lib/db/read-cache";
import { listTasks } from "@/lib/db/repos/tasks-switch";
import { getUserById } from "@/lib/db/repos/users-switch";
import { computeSheetExcessBuckets } from "@/lib/services/gap-excess";
import { loadCaptchaWorkByPersonByDate } from "@/lib/services/captcha-coverage";
import {
  buildActiveJustificationIndex,
  gapJustificationKey,
  gapJustificationKeyOf,
  getActiveExcessForRange,
  getActiveForRange,
  type GapJustification,
} from "@/lib/db/repos/gap-justifications-switch";
import { loadAllExternalWorkByPersonByDate, preloadRpcMatches, type RpcMatch } from "@/lib/services/seguimiento";
import {
  buildBusyIndex,
  buildGapDetails,
  buildIntraBacheDetails,
  resolveIntraToleranceSeconds,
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
  /** Duración efectiva en segundos (post-almuerzo/breaks, post-reuniones). */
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
   * Origen canónico Supabase (2026-09-14): "self" = en-tarea (tarea abierta
   * net>=10min), "gap" = entre-tareas (espera neta>=10min). Solo Supabase lo
   * setea (viene de `buildNetGaps` kind); planilla queda undefined (su
   * `buildGapDetails` no taggea intra vs inter — ver docs/architecture.md).
   * La UI pinta "En tarea"/"Entre tareas" solo cuando está definido.
   */
  kind?: "self" | "gap";
  /**
   * Cortes UI anti-sesgo (2026-09-14, SOLO render): tramos netos del self que
   * cruza una pausa ("HH:MM", misma matemática del split). La fila sigue
   * siendo UNA entrada contada (totales intactos); la vista pinta el header
   * ("corta en almuerzo" / "corta en break …") + subfilas por tramo. Ausente
   * en gap (ya partidos) o self sin cruce. Cada pieza lleva `cuts`; el padre
   * lleva `cuts` para el header sin navegar piezas.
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
 * `baches[]`: contaminaría conteos y netos). No suma a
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

/**
 * Exceso acumulado de una (fecha, período) — rework-baches T4.2. `seconds` ya
 * viene capeado a 1 h por (persona, tarea, fecha, período) (R2) y solo se
 * exponen los períodos con exceso > 0.
 */
export type BacheExcessPeriod = {
  /** YYYY-MM-DD (fecha de la ventana). */
  date: string
  period: ExcessPeriod
  /** Segundos de exceso del período (post-tope). */
  seconds: number
  /**
   * Segundos del período cubiertos por justificaciones. Es lo que permite que
   * el neto del día (y el top de baches del PM) descuente el exceso justificado;
   * sin este dato, `summarizeBacheTotals` recibe 0 y el exceso justificado se
   * cuenta como pendiente.
   */
  justifiedSeconds: number
};

export type BacheTaskEntry = {
  taskId: string;
  taskTitle: string;
  /**
   * memberId de la fila de planilla que alimentó la entrada (SOLO planilla;
   * plataforma ancla por personId en `BachePersonEntry.key`). Es el ancla del
   * diálogo de justificación abierto desde la vista de baches ("Justificar"
   * por ventana). Primer member que aportó la entrada — el fan-out de una
   * misma persona en la MISMA tarea ya viene mergeado por persona.
   */
  memberId?: string;
  /**
   * Raw: bache + exceso (R6.1). Incluye lo justificado (igual que antes).
   */
  totalSeconds: number;
  /** Raw: cantidad de ventanas de BACHE (el exceso NO cambia el conteo, R6.3). */
  bacheCount: number;
  /** Segundos en ventanas con justificación activa. */
  justifiedSeconds: number;
  /** Ventanas TOTALMENTE justificadas (aporte == ventana; spec baches-partial-justify 2026-09-21). */
  justifiedCount: number;
  /** Ventanas PARCIALMENTE justificadas (aporte > 0 pero < ventana; siguen pendientes). */
  partialCount: number;
  /**
   * Segundos de EXCESO acumulados (post-tope por período, R2). Un bache no
   * aporta exceso (R4.2/R4.3): este número sale solo de huecos sub-10-min.
   */
  excessSeconds: number;
  /**
   * Exceso justificado (segundos). Siempre 0 hasta que Fase 5 mapee el anclaje
   * `anchor_kind='excess'` de la 083; el neto YA lo resta (R6.2).
   */
  justifiedExcessSeconds: number;
  /** Detalle por fecha + período (alimenta la sección de exceso de la vista). */
  excessByPeriod: BacheExcessPeriod[];
  /** Neto pendiente = bache pendiente + exceso pendiente (R6.2, clamp ≥ 0). */
  netSeconds: number;
  /**
   * Neto pendiente: ventanas NO cubiertas al 100 %. Lo justificado excluye
   * SOLO los full (los parciales cuentan 1, porque siguen bache). El exceso no
   * suma conteos (R6.3).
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
  /** Foto de Google (people.picture) — ausente = iniciales (PersonAvatar). */
  picture?: string | null;
  /** Raw: bache + exceso (R6.1), incluidas las justificadas. */
  totalSeconds: number;
  /** Raw: cantidad de ventanas de BACHE (el exceso no cambia el conteo, R6.3). */
  bacheCount: number;
  /** Segundos en ventanas con justificación activa. */
  justifiedSeconds: number;
  /** Ventanas TOTALMENTE justificadas (aporte == ventana; spec baches-partial-justify 2026-09-21). */
  justifiedCount: number;
  /** Ventanas PARCIALMENTE justificadas (aporte > 0 pero < ventana; siguen pendientes). */
  partialCount: number;
  /** Segundos de exceso acumulados (suma de sus tareas, post-tope, R2). */
  excessSeconds: number;
  /** Exceso justificado (0 hasta Fase 5; el neto ya lo resta, R6.2). */
  justifiedExcessSeconds: number;
  /** Neto pendiente = suma de los netos de sus tareas (bache + exceso). */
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
  /** Raw: bache + exceso (R6.1), incluidas las justificadas. */
  totalSeconds: number;
  /** Raw: cantidad de ventanas de BACHE (el exceso no cambia el conteo, R6.3). */
  bacheCount: number;
  /** Segundos en ventanas con justificación activa. */
  justifiedSeconds: number;
  /** Ventanas TOTALMENTE justificadas (aporte == ventana; spec baches-partial-justify 2026-09-21). */
  justifiedCount: number;
  /** Ventanas PARCIALMENTE justificadas (aporte > 0 pero < ventana; siguen pendientes). */
  partialCount: number;
  /** Segundos de exceso acumulados (suma de sus personas, post-tope, R2). */
  excessSeconds: number;
  /** Exceso justificado (0 hasta Fase 5; el neto ya lo resta, R6.2). */
  justifiedExcessSeconds: number;
  /** Neto pendiente = suma de los netos visibles (bache + exceso). */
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
  // Tope de rango TAMBIÉN para el preset `mes` (mismo criterio visible que el
  // personalizado): un mes calendario tiene ≤ 31 días, así que NUNCA recorta un
  // mes normal — pero una URL armada a mano con `?ref` en un mes futuro lejano
  // no puede materializar un rango arbitrario. `monthRangeOfISO` acota a un mes
  // calendario, de modo que este clamp solo actúa como red de seguridad.
  const clampedHasta = hasta > addDays(desde, BACHES_CUSTOM_MAX_DAYS - 1)
    ? addDays(desde, BACHES_CUSTOM_MAX_DAYS - 1)
    : hasta;
  return { desde, hasta: clampedHasta, periodo, ref, rangeError: null };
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
  /**
   * Huecos del modelo de EXCESO de la iniciativa, por fecha (rework-baches
   * F6.5, R9.1): tramos netos con su hueco padre, extraídos con el MISMO
   * canónico que el bache (`platformDayExcessGapRanges`). La agregación los
   * convierte en buckets por (persona, tarea, fecha, período) aplicando el gate
   * por hueco (R4.3) y la cobertura cross-iniciativa, igual que planilla.
   */
  excessGaps?: Array<{ date: string; gaps: ExcessGapRange[] }>;
  /**
   * Bordes EXACTOS (ms UTC) de las ventanas de `baches`, por identidad
   * `date|from|to`. Permiten prorratear cobertura con precisión de segundos
   * sin ensuciar `BacheItem` ni el payload del cliente.
   */
  exactWindows?: Array<{ date: string; from: string; to: string; fromMs: number; toMs: number }>;
};

export type BachesOverviewInput = {
  /**
   * Tareas de planilla en scope. `maxGapToleranceSeconds` es el máximo
   * tolerable por tarea (migración 081) y la ÚNICA base del modelo de exceso
   * (R1.1); `gap_threshold_seconds` ya NO se lee (deprecado, R1.3).
   */
  tasks: Array<{ id: string; title: string; maxGapToleranceSeconds: number }>;
  members: Array<
    Pick<GlobalMember, "id" | "name" | "displayName" | "personId" | "celula"> & {
      /** people.picture (Google) — opcional para fixtures/llamadas viejas. */
      picture?: string | null;
    }
  >;
  rowsByTask: ReadonlyMap<string, readonly TaskSheetRowSpan[]>;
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
   * Justificaciones de VENTANA del rango (normalmente `getActiveForRange`).
   * Solo las `active` descuentan del neto pero el bache sigue listado como
   * registro marcado; el índice se construye UNA vez en la agregación.
   */
  justifications?: GapJustification[];
  /**
   * Justificaciones de EXCESO del rango (`getActiveExcessForRange`, 083).
   * Anclan por (persona, tarea, fecha, período) y descuentan el exceso
   * pendiente del neto (R7.4/R6.2) sin tocar el bache justificado.
   */
  excessJustifications?: GapJustification[];
  /**
   * Máximo tolerable por schema de plataforma (085, UNA carga del catálogo
   * por el caller async): el exceso de cada tarea `supabase:<schema>` se
   * acumula con su tolerancia propia. Ausente por schema = constante legacy
   * (los callers puros/tests que no la pasan no cambian números).
   */
  supabaseTolerances?: ReadonlyMap<string, number>;
  /**
   * Cobertura externa de CAPTCHA por (persona, fecha) en segundos-del-día ART.
   * Fuente de primer nivel para los baches de PLATAFORMA (decisión usuario
   * 2026-10-20): reusa `loadCaptchaWorkByPersonByDate` (sesiones ≥10 min) y se
   * prorratea por solape real. No aplica al path de planilla (su paridad se
   * mantiene por tarea/superficie).
   */
  captchaCoverage?: ReadonlyArray<{
    personKey: string;
    date: string;
    startSec: number;
    endSec: number;
    name: string;
  }>;
  /**
   * Cobertura externa de PLATAFORMA ya resuelta por el loader compartido
   * (`loadAllExternalWorkByPersonByDate`): otros schemas + planilla + captcha,
   * cada tramo etiquetado con su `taskId` para excluir la propia iniciativa.
   * Si viaja, reemplaza al mapa ad-hoc `coverage + captcha`.
   */
  platformCoverage?: ReadonlyArray<{
    personKey: string;
    date: string;
    startSec: number;
    endSec: number;
    name: string;
    taskId: string;
  }>;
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
 *
 * Fuente ÚNICA: el criterio vive en la capa compartida
 * (`@/lib/domain/bache-summary`, seguimiento-baches-consistency R6). Se
 * re-exporta acá para no romper el símbolo público de este módulo.
 */
export { isBacheFullyJustified } from "@/lib/domain/bache-summary";

/**
 * Agrega baches persona → tarea → detalle con cobertura cross-task.
 *
 * Por tarea se reutiliza `buildGapDetails` (umbrales + almuerzo/breaks +
 * reuniones + merge de lote + intra-tarea ≥ 15 min) y cada ventana se
 * descarta si pisa trabajo de la MISMA persona+fecha en OTRA tarea.
 */
export function aggregateBachesOverview(input: BachesOverviewInput): BacheCelulaGroup[] {
  const {
    tasks,
    members,
    rowsByTask,
    busy,
    scopeCelulas,
    supabaseBaches = [],
    justifications = [],
    excessJustifications = [],
    supabaseTolerances,
    captchaCoverage = [],
    platformCoverage: resolvedPlatformCoverage = [],
  } = input;
  const memberById = new Map(members.map((member) => [member.id, member]));
  // Foto de Google por personId (primer member con picture) — avatar de las
  // personas de plataforma mostradas en esta vista.
  const personPictureById = new Map<string, string>();
  for (const member of members) {
    if (member.personId && member.picture && !personPictureById.has(member.personId)) {
      personPictureById.set(member.personId, member.picture);
    }
  }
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
    if (row.anchorKind === "excess") continue;
    const key = gapJustificationKeyOf(row);
    stackedMinutesByAnchor.set(key, (stackedMinutesByAnchor.get(key) ?? 0) + Math.max(0, Math.round(Number(row.minutes))));
  }
  // Exceso justificado por ancla (persona, tarea, fecha, período): la MISMA
  // resolución de persona que el resto del overview (`personId` de la fila, o
  // el personKey derivado del member). Suma apilada, capeada al bucket al
  // descontar del neto (R7.4/R6.2).
  const excessJustifiedByAnchor = new Map<string, number>();
  for (const row of excessJustifications) {
    if (row.status !== "active" || row.anchorKind !== "excess") continue;
    if (!row.excessDate || !row.excessPeriod) continue;
    const personKey = row.personId ?? personKeyOf(row.memberId);
    if (!personKey) continue;
    const key = `${personKey}|${row.taskId}|${row.excessDate}|${row.excessPeriod}`;
    excessJustifiedByAnchor.set(key, (excessJustifiedByAnchor.get(key) ?? 0) + Math.max(0, Math.round(Number(row.minutes))));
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

  type TaskAcc = {
    taskId: string;
    taskTitle: string;
    /** Ancla de planilla (primer member que aportó la entrada; ver BacheTaskEntry). */
    memberId?: string;
    baches: BacheItem[];
    switches: BacheSwitch[];
    /** Exceso por fecha (buckets por período, ya capeados a 1 h, R2). */
    excessByDate: Map<string, ExcessBucket[]>;
  };
  type PersonAcc = {
    key: string;
    displayName: string;
    /** people.picture (Google) — ausente = iniciales. */
    picture?: string | null;
    celula: string | null;
    tasks: Map<string, TaskAcc>;
  };
  const persons = new Map<string, PersonAcc>();

  // Nombres display por taskId para el `coveredBy` de los switches: títulos de
  // planilla (`tasks`) + títulos de iniciativa Supabase (entradas del merge).
  const taskTitleById = new Map<string, string>();
  for (const task of tasks) taskTitleById.set(task.id, task.title);
  for (const supa of supabaseBaches) taskTitleById.set(supa.taskId, supa.taskTitle);
  /**
   * Cobertura de PLATAFORMA = cross-source + captcha (decisión usuario
   * 2026-10-20). Si el caller pasó `platformCoverage` (loader compartido con
   * timeline/modal), se usa TAL CUAL: mismos tramos y mismos segundos. Si no
   * (callers puros/tests), se cae al mapa ad-hoc `coverage + captcha`.
   */
  const platformCoverage = new Map<string, Array<{ taskId: string; startSec: number; endSec: number }>>();
  if (resolvedPlatformCoverage.length > 0) {
    for (const entry of resolvedPlatformCoverage) {
      if (!taskTitleById.has(entry.taskId)) taskTitleById.set(entry.taskId, entry.name);
      const key = `${entry.personKey}|${entry.date}`;
      const list = platformCoverage.get(key);
      const window = { taskId: entry.taskId, startSec: entry.startSec, endSec: entry.endSec };
      if (list) list.push(window);
      else platformCoverage.set(key, [window]);
    }
  } else {
    for (const [key, windows] of coverage) platformCoverage.set(key, [...windows]);
    for (const entry of captchaCoverage) {
      const taskId = `captcha:${entry.personKey}`;
      if (!taskTitleById.has(taskId)) taskTitleById.set(taskId, entry.name);
      const key = `${entry.personKey}|${entry.date}`;
      const list = platformCoverage.get(key);
      const window = { taskId, startSec: entry.startSec, endSec: entry.endSec };
      if (list) list.push(window);
      else platformCoverage.set(key, [window]);
    }
  }

  const taskEntryOf = (
    acc: PersonAcc,
    taskId: string,
    taskTitle: string,
    memberId?: string,
  ): TaskAcc => {
    let entry = acc.tasks.get(taskId);
    if (!entry) {
      entry = { taskId, taskTitle, baches: [], switches: [], excessByDate: new Map() };
      acc.tasks.set(taskId, entry);
    }
    if (memberId && !entry.memberId) entry.memberId = memberId;
    return entry;
  };

  /**
   * Fusión de buckets de exceso de la MISMA (fecha, período) cuando dos
   * members distintos mapean a la misma persona (roster ambiguo). Sin tope
   * desde 2026-11-19: la suma es directa.
   */
  const mergeExcessBuckets = (
    current: ExcessBucket[] | undefined,
    incoming: ExcessBucket[],
  ): ExcessBucket[] =>
    EXCESS_PERIODS_SEC.map((period) => ({
      period: period.period,
      excessSeconds:
        (current?.find((bucket) => bucket.period === period.period)?.excessSeconds ?? 0) +
        (incoming.find((bucket) => bucket.period === period.period)?.excessSeconds ?? 0),
    }));

  /**
   * Nombres de las ventanas que cubren [fromSec, toSec] (segundos-del-día ART).
   * FUENTE ÚNICA del predicado: proyecta TODAS las ventanas del día (la propia
   * + las externas) a ms sobre la medianoche ART y delega en `unionCoverNames`
   * — el MISMO veredicto que la timeline (`buildDayTimeline`), la lista del
   * diálogo (`buildSingleModalGaps`) y los stats del reporte (`coverNamesOf`):
   * overlap exacto O ventana display truncada + idle-filter. Sin reimplementar
   * la regla. Deduplica por nombre preservando el orden de aparición.
   * `ownWindows` (default = mismas `windows`) es el contexto del día para el
   * filtro de idle-spans. Lista vacía = nadie cubre.
   */
  const coveredByNames = (
    windows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }>,
    fromSec: number,
    toSec: number,
    date: string,
    ownWindows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }> = windows,
  ): string[] => {
    const midnight = artDateMidnightMs(date);
    if (midnight === null) {
      // Fecha inválida (no pasa en los reportes): overlap estricto en segundos.
      const names: string[] = [];
      for (const window of windows) {
        if (!(window.startSec < toSec && window.endSec > fromSec)) continue;
        const label = taskTitleById.get(window.taskId) ?? window.taskId;
        if (!names.includes(label)) names.push(label);
      }
      return names;
    }
    const toMs = (window: { taskId: string; startSec: number; endSec: number }): ExternalWorkInterval => ({
      startMs: midnight + window.startSec * 1000,
      endMs: midnight + window.endSec * 1000,
      initiativeName: taskTitleById.get(window.taskId) ?? window.taskId,
    });
    return unionCoverNames(
      midnight + fromSec * 1000,
      midnight + toSec * 1000,
      windows.map(toMs),
      ownWindows.map((window) => ({
        startMs: midnight + window.startSec * 1000,
        endMs: midnight + window.endSec * 1000,
      })),
    );
  };

  /**
   * Cobertura PRORRATEADA de [fromSec, toSec] (decisión usuario 2026-10-20):
   * tramos cubiertos reales + segundos. Misma proyección a ms y mismo filtro
   * de idle-spans que `coveredByNames` (vía `unionCoverage`), pero conserva el
   * detalle por tramo para restar solo el solape y listar switches exactos.
   */
  const proratedCoverage = (
    windows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }>,
    fromSec: number,
    toSec: number,
    date: string,
    ownWindows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }> = windows,
  ) => {
    const midnight = artDateMidnightMs(date);
    if (midnight === null) {
      return {
        covered: [] as Array<{ fromSec: number; toSec: number; seconds: number; names: string[] }>,
        uncovered: [] as Array<{ fromSec: number; toSec: number; seconds: number; names: string[] }>,
        coveredSeconds: 0,
        names: [] as string[],
      };
    }
    const split = unionCoverage(
      midnight + fromSec * 1000,
      midnight + toSec * 1000,
      windows.map((window) => ({
        startMs: midnight + window.startSec * 1000,
        endMs: midnight + window.endSec * 1000,
        initiativeName: taskTitleById.get(window.taskId) ?? window.taskId,
      })),
      ownWindows.map((window) => ({
        startMs: midnight + window.startSec * 1000,
        endMs: midnight + window.endSec * 1000,
      })),
    );
    return {
      covered: split.covered.map((part) => ({
        fromSec: (part.fromMs - midnight) / 1000,
        toSec: (part.toMs - midnight) / 1000,
        seconds: part.seconds,
        names: [...part.names],
      })),
      uncovered: split.uncovered.map((part) => ({
        fromSec: (part.fromMs - midnight) / 1000,
        toSec: (part.toMs - midnight) / 1000,
        seconds: part.seconds,
        names: [] as string[],
      })),
      coveredSeconds: split.coveredSeconds,
      names: split.names,
    };
  };
  /** HH:MM ART de un segundo-del-día (ventana de switch). */
  const hmOfSeconds = (seconds: number): string => {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600) % 24;
    const m = Math.floor((total % 3600) / 60);
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
  };
  /**
   * Prorratea un bache de plataforma (ventana HH:MM + segundos netos + piezas
   * de render). Devuelve el remanente, las piezas NO cubiertas y los tramos
   * cubiertos. Sin piezas resta el solape de la ventana; con piezas recalcula
   * los subtramos para que las subfilas sigan sumando el remanente exacto.
   */
  const prorateBache = (
    bache: BacheItem,
    coverEntries: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }>,
    dayWindows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }>,
    exact?: { fromMs: number; toMs: number },
    ownWindows: ReadonlyArray<{ taskId: string; startSec: number; endSec: number }> = dayWindows,
  ): {
    remainingSeconds: number;
    pieces: BacheItem["pieces"];
    covered: Array<{ fromSec: number; toSec: number; seconds: number; names: string[] }>;
  } => {
    const midnight = artDateMidnightMs(bache.date);
    const secOf = (ms: number | undefined, hm: string): number =>
      ms !== undefined && midnight !== null ? (ms - midnight) / 1000 : (parseBacheDaySeconds(hm) ?? NaN);
    const fromSec = secOf(exact?.fromMs, bache.from);
    const toSec = secOf(exact?.toMs, bache.to);
    if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || coverEntries.length === 0) {
      return { remainingSeconds: bache.seconds, pieces: bache.pieces, covered: [] };
    }
    const split = proratedCoverage(coverEntries, fromSec, toSec, bache.date, ownWindows);
    // Con bordes EXACTOS, el neto se calcula sobre la ventana completa (sin
    // arrastrar el redondeo HH:MM de las piezas). Las piezas siguen siendo el
    // detalle de display.
    const exactRemaining = exact
      ? Math.max(0, bache.seconds - Math.min(bache.seconds, split.coveredSeconds))
      : null;
    if (!bache.pieces || bache.pieces.length === 0) {
      return {
        remainingSeconds: exactRemaining ?? Math.max(0, bache.seconds - Math.min(bache.seconds, split.coveredSeconds)),
        pieces: bache.pieces,
        covered: split.covered,
      };
    }
    const uncoveredPieces: NonNullable<BacheItem["pieces"]> = [];
    let remainingSeconds = 0;
    for (const piece of bache.pieces) {
      const pieceFrom = secOf(undefined, piece.from);
      const pieceTo = secOf(undefined, piece.to);
      if (!Number.isFinite(pieceFrom) || !Number.isFinite(pieceTo)) {
        uncoveredPieces.push(piece);
        remainingSeconds += piece.seconds;
        continue;
      }
      const pieceSplit = proratedCoverage(coverEntries, pieceFrom, pieceTo, bache.date, ownWindows);
      for (const part of pieceSplit.uncovered) {
        if (part.seconds <= 0) continue;
        uncoveredPieces.push({
          from: hmOfSeconds(part.fromSec),
          to: hmOfSeconds(part.toSec),
          seconds: part.seconds,
          ...(piece.cuts ? { cuts: piece.cuts } : null),
        });
        remainingSeconds += part.seconds;
      }
    }
    return {
      remainingSeconds: exactRemaining ?? remainingSeconds,
      pieces: uncoveredPieces.length > 0 ? uncoveredPieces : undefined,
      covered: split.covered,
    };
  };

  // Exceso de PLATAFORMA (modelo bache-overtime-in-tarea 2026-09-30, R9.1): los
  // MISMOS huecos que el bache de la iniciativa (extraídos con el canónico),
  // pasados por el MISMO acumulador cortito que planilla — piso M (`G <= M`
  // transición, `M < G < 600` cortito = `G` completo), gate por hueco (R4.3) y
  // cobertura cross-iniciativa (un hueco cubierto es un switch, no tiempo
  // muerto) idénticos. El tope de 1 h es por (persona, tarea, fecha, período) (D1).
  //
  // `buildSupabaseBaches` emite UNA entrada por (persona, día, schema), así que
  // se agrupa por (persona, tarea) ANTES de acumular: el acumulador recibe
  // TODAS las fechas de la tupla juntas y su cap sigue siendo por fecha. Sin
  // agrupar, cada día reemplazaba el mapa de fechas del anterior y el overview
  // perdía todos los días menos uno en rangos multi-día (el rango default de
  // las vistas es la semana).
  const supabaseGapsByPersonTask = new Map<
    string,
    { personKey: string; taskId: string; gapsByDate: Map<string, ExcessGapRange[]> }
  >();
  for (const supa of supabaseBaches) {
    if (!supa.excessGaps || supa.excessGaps.length === 0) continue;
    const groupKey = `${supa.personKey}|${supa.taskId}`;
    let group = supabaseGapsByPersonTask.get(groupKey);
    if (!group) {
      group = { personKey: supa.personKey, taskId: supa.taskId, gapsByDate: new Map() };
      supabaseGapsByPersonTask.set(groupKey, group);
    }
    for (const entry of supa.excessGaps) {
      const previous = group.gapsByDate.get(entry.date);
      group.gapsByDate.set(entry.date, previous ? [...previous, ...entry.gaps] : [...entry.gaps]);
    }
  }

  const supabaseExcessByPerson = new Map<string, Map<string, Map<string, ExcessBucket[]>>>();
  for (const group of supabaseGapsByPersonTask.values()) {
    // Tolerancia propia del schema (085): `supabase:<schema>` → segundos del
    // catálogo; sin entrada = constante legacy (paridad con tolerancias
    // iguales, R9.1).
    const schemaId = group.taskId.startsWith("supabase:")
      ? group.taskId.slice("supabase:".length)
      : group.taskId;
    const toleranceSeconds = supabaseTolerances?.get(schemaId) ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS;
    const bucketsByDate = accumulateCortitoBucketsByMemberDate(
      new Map([[group.personKey, group.gapsByDate]]),
      {
        maxToleranceSeconds: toleranceSeconds,
        isCovered: (_personKey, date, fromSec, toSec) => {
          const coverEntries = (platformCoverage.get(`${group.personKey}|${date}`) ?? []).filter(
            (window) => window.taskId !== group.taskId,
          );
          return coverEntries.length > 0 && coveredByNames(coverEntries, fromSec, toSec, date).length > 0;
        },
      },
    ).get(group.personKey);
    if (!bucketsByDate || bucketsByDate.size === 0) continue;
    let byTask = supabaseExcessByPerson.get(group.personKey);
    if (!byTask) {
      byTask = new Map();
      supabaseExcessByPerson.set(group.personKey, byTask);
    }
    byTask.set(group.taskId, bucketsByDate);
  }

  for (const task of tasks) {
    const rows = rowsByTask.get(task.id) ?? [];
    if (rows.length === 0) continue;
    // Piso ÚNICO de 10 min (regla de negocio, rework-baches T4.1 / R1.3): el
    // umbral legacy por tarea (`gap_threshold_seconds`) dejó de elevar el piso
    // de lectura. La base configurable por tarea ahora es
    // `maxGapToleranceSeconds`, y alimenta el modelo de EXCESO (no el conteo
    // de baches). Sin capar por día (la agregación cuenta TODAS las ventanas
    // como el writer de stats; el tope de 5 es solo de servido en la vista de
    // planilla).
    //
    // Extracción con piso 0 (T4.2): el MISMO extractor canónico sirve a los
    // baches (huecos ≥ 10 min, filtrados abajo) y al exceso (huecos sub-10-min
    // partidos por pieza) — una sola pasada, una sola matemática de pausas,
    // reuniones y lote.
    const details = buildGapDetails(rows, 0, busy, Infinity, 0);
    // Intra (baches-overtime-in-tarea 2026-09-30): D=fin−inicio por fila
    // dedupeda product-aware; remanente = net − M; 0 < rem < 600 cortito (vía
    // el fold de exceso), rem >= 600 bache (rem = net − M, con M=180 arranca en
    // D=780). El fold mergea los rangos intra sin tocar el acumulador y el R4
    // bloquea el inter que pisa un intra-bache padre. Lunch/break/meeting
    // intactos; el overview LISTA el intra-bache con su cobertura/justificación.
    const intraTolerance = resolveIntraToleranceSeconds(task.maxGapToleranceSeconds);
    const intraBaches = buildIntraBacheDetails(rows, intraTolerance, busy);
    // Exceso por (miembro, fecha) de ESTA tarea: INTER cortito `M<G<600` (G
    // completo) + INTRA cortito `net−M`, acumulados por período y capeados a
    // 1 h (R2–R5). El hueco cubierto por otra iniciativa es un switch.
    const excessByMemberDate = computeSheetExcessBuckets({
      gapsByMemberDate: details,
      intraRows: rows,
      busyByMemberDate: busy,
      maxToleranceSeconds: task.maxGapToleranceSeconds,
      isCovered: (memberId, date, fromSec, toSec) => {
        const personKey = personKeyOf(memberId);
        if (!personKey) return false;
        const dayWindows = coverage.get(`${personKey}|${date}`) ?? [];
        const coverEntries = dayWindows.filter((window) => window.taskId !== task.id);
        return coverEntries.length > 0 && coveredByNames(coverEntries, fromSec, toSec, date, dayWindows).length > 0;
      },
    });
    // Crea/recupera la persona en scope y vuelca su exceso del (miembro, día) →
    // entrada de la tarea. Una persona con SOLO exceso (sin baches) también
    // queda listada: el sub-10-min es lo que este modelo vuelve visible (R9.2).
    const ensurePerson = (memberId: string): string | null => {
      const member = memberById.get(memberId);
      if (!member || !inScope(member.celula)) return null;
      const personKey = member.personId ?? `member:${member.id}`;
      let acc = persons.get(personKey);
      if (!acc) {
        acc = {
          key: personKey,
          displayName: member.displayName ?? member.name,
          celula: member.celula,
          ...(member.picture ? { picture: member.picture } : null),
          tasks: new Map(),
        };
        persons.set(personKey, acc);
      }
      if (member.picture && !acc.picture) acc.picture = member.picture;
      const excessOfMember = excessByMemberDate.get(memberId);
      if (excessOfMember) {
        const entry = taskEntryOf(acc, task.id, task.title, memberId);
        for (const [date, buckets] of excessOfMember) {
          entry.excessByDate.set(date, mergeExcessBuckets(entry.excessByDate.get(date), buckets));
        }
      }
      return personKey;
    };
    // Vuelca un bache (inter o intra) a la tarea de la persona: cobertura
    // PRORRATEADA (2026-10-20) → el tramo cubierto va a switches y el remanente
    // sigue como bache con justificación R-STACK (suma de parciales,
    // minutes-aware, capeada a los seconds de la ventana).
    const pushBacheWindow = (
      memberId: string,
      personKey: string,
      date: string,
      gap: TaskGapDetail,
      dayWindows: Array<{ taskId: string; startSec: number; endSec: number }>,
      coverEntries: Array<{ taskId: string; startSec: number; endSec: number }>,
      minRemainingSeconds: number,
    ): void => {
      const acc = persons.get(personKey);
      if (!acc) return;
      const fromSec = secondsOfDay(gap.from);
      const toSec = secondsOfDay(gap.to);
      let remainingSeconds = gap.seconds;
      if (Number.isFinite(fromSec) && Number.isFinite(toSec) && coverEntries.length > 0) {
        const split = proratedCoverage(
          coverEntries,
          fromSec,
          toSec,
          date,
          dayWindows.filter((window) => window.taskId === task.id),
        );
        remainingSeconds = Math.max(0, gap.seconds - Math.min(gap.seconds, split.coveredSeconds));
        const parts = split.covered.filter((part) => part.seconds > 0).sort((a, b) => a.fromSec - b.fromSec);
        const coveredTotal = parts.reduce((sum, part) => sum + part.seconds, 0);
        if (parts.length > 0 && coveredTotal >= 60) {
          const names: string[] = [];
          for (const part of parts) for (const name of part.names) if (!names.includes(name)) names.push(name);
          taskEntryOf(acc, task.id, task.title, memberId).switches.push({
            date,
            from: hmOfSeconds(parts[0]!.fromSec),
            to: hmOfSeconds(parts[parts.length - 1]!.toSec),
            seconds: coveredTotal,
            coveredBy: names,
          });
        }
      }
      if (remainingSeconds < minRemainingSeconds) return;
      const justification = matchSheetsJustification(task.id, memberId, date, gap.from, gap.to);
      const stackedMinutes = stackedMinutesSheets(task.id, memberId, date, gap.from, gap.to);
      const justifiedSeconds = justification
        ? Math.min(
            remainingSeconds,
            clampedJustificationSeconds(stackedMinutes, justification.windowFrom, justification.windowTo),
          )
        : 0;
      taskEntryOf(acc, task.id, task.title, memberId).baches.push({
        date,
        from: gap.from,
        to: gap.to,
        seconds: remainingSeconds,
        justified: justification !== undefined,
        justificationMotive: justification?.motive ?? null,
        ...(justification ? { justifiedSeconds } : null),
      });
    };
    const memberIdsToEmit = new Set<string>(excessByMemberDate.keys());
    for (const memberId of details.keys()) memberIdsToEmit.add(memberId);
    for (const memberId of intraBaches.keys()) memberIdsToEmit.add(memberId);
    for (const memberId of memberIdsToEmit) {
      const personKey = ensurePerson(memberId);
      if (!personKey) continue;
      const interByDate = details.get(memberId);
      if (interByDate) {
        for (const [date, gaps] of interByDate) {
          const dayWindows = coverage.get(`${personKey}|${date}`) ?? [];
          const coverEntries = dayWindows.filter((window) => window.taskId !== task.id);
          for (const gap of gaps) {
            // Hueco sub-10-min: no es bache (su aporte, si lo hay, es exceso).
            // El conteo de baches NO cambia por el exceso (R6.3).
            if (gap.seconds < BACHE_MIN_SECONDS) continue;
            pushBacheWindow(memberId, personKey, date, gap, dayWindows, coverEntries, BACHE_MIN_SECONDS);
          }
        }
      }
      // Intra-bache (rem >= 600): SIEMPRE se lista (aunque su neto D−M quede
      // por debajo de 10 min, ej. 437 s): es bache clasificado, no residual.
      const intraByDate = intraBaches.get(memberId);
      if (intraByDate) {
        for (const [date, gaps] of intraByDate) {
          const dayWindows = coverage.get(`${personKey}|${date}`) ?? [];
          const coverEntries = dayWindows.filter((window) => window.taskId !== task.id);
          for (const gap of gaps) pushBacheWindow(memberId, personKey, date, gap, dayWindows, coverEntries, 1);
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
  // Las entradas SIN baches NI exceso se saltean: existen solo por su
  // `coverage` (ya volcada arriba al mapa de cobertura) y crearían
  // personas/tareas vacías. Una persona con SOLO exceso de plataforma SÍ entra
  // (R9.2: el sub-10-min es exactamente lo que el modelo vuelve visible).
  //
  // `buildSupabaseBaches` emite UNA entrada por (persona, día, schema), pero
  // `supabaseExcessByPerson` guarda el mapa COMPLETO de fechas de la
  // (persona, tarea). Mergear ese mapa en CADA entrada lo aplicaría N veces
  // (N = días de actividad): cada fecha quedaría `bucket × N`, recortada a 1 h.
  // El tope disimula el día saturado, pero infla el día PARCIAL (el normal en
  // la semana). Por eso el merge corre UNA sola vez por (persona, tarea).
  const mergedPlatformExcess = new Set<string>();
  for (const supa of supabaseBaches) {
    const excessOfEntry = supabaseExcessByPerson.get(supa.personKey)?.get(supa.taskId);
    if (supa.baches.length === 0 && !excessOfEntry) continue;
    let acc = persons.get(supa.personKey);
    if (!acc) {
      if (!inScope(supa.celula)) continue;
      acc = {
        key: supa.personKey,
        displayName: supa.displayName,
        celula: supa.celula,
        ...(personPictureById.get(supa.personKey)
          ? { picture: personPictureById.get(supa.personKey) ?? null }
          : null),
        tasks: new Map(),
      };
      persons.set(supa.personKey, acc);
    }
    if (!acc.picture) {
      const picture = personPictureById.get(supa.personKey);
      if (picture) acc.picture = picture;
    }
    // Exceso de la iniciativa (rework-baches F6.5): buckets ya acumulados con
    // el gate por hueco y la cobertura cross-iniciativa; se mergean al mismo
    // mapa de la tarea que el exceso de planilla (tope compartido si dos
    // members del roster mapean a la misma persona). El mapa de fechas se
    // aplica UNA sola vez por (persona, tarea): las demás entradas del mismo
    // par (otros días) solo aportan sus baches — el mapa ya viene completo.
    if (excessOfEntry) {
      const mergeKey = `${supa.personKey}|${supa.taskId}`;
      if (!mergedPlatformExcess.has(mergeKey)) {
        mergedPlatformExcess.add(mergeKey);
        const entry = taskEntryOf(acc, supa.taskId, supa.taskTitle);
        for (const [date, buckets] of excessOfEntry) {
          entry.excessByDate.set(date, mergeExcessBuckets(entry.excessByDate.get(date), buckets));
        }
      }
    }
    // Cada ventana se marca contra el MISMO índice de activas (anclaje por
    // persona); la justificada sigue listada pero descuenta solo su aporte
    // minutes-aware (igual que planilla y que el PM clampado). Cobertura
    // PRORRATEADA (2026-10-20): el tramo real cubierto por la MISMA
    // persona+fecha en OTRA iniciativa (cualquier fuente, CAPTCHA incluida)
    // viaja a `switches`; el remanente sigue como bache.
    const marked: BacheItem[] = [];
    const exactByKey = new Map(
      (supa.exactWindows ?? []).map((window) => [`${window.date}|${window.from}|${window.to}`, window]),
    );
    for (const bache of supa.baches) {
      const dayWindows = platformCoverage.get(`${supa.personKey}|${bache.date}`) ?? [];
      const coverEntries = dayWindows.filter((window) => window.taskId !== supa.taskId);
      // from/to Supabase viajan "HH:MM" (minuto exacto, segundos truncados en
      // origen): misma unidad que el resto, con esa precisión heredada.
      // `?? NaN` para reusar el mismo patrón de guarda que planilla.
      const fromSec = parseBacheDaySeconds(bache.from) ?? NaN;
      const toSec = parseBacheDaySeconds(bache.to) ?? NaN;
      let remainingSeconds = bache.seconds;
      let remainingPieces = bache.pieces;
      if (Number.isFinite(fromSec) && Number.isFinite(toSec) && coverEntries.length > 0) {
        const prorated = prorateBache(
          bache,
          coverEntries,
          dayWindows,
          exactByKey.get(`${bache.date}|${bache.from}|${bache.to}`),
          dayWindows.filter((window) => window.taskId === supa.taskId),
        );
        remainingSeconds = prorated.remainingSeconds;
        remainingPieces = prorated.pieces;
        const parts = prorated.covered.filter((part) => part.seconds > 0).sort((a, b) => a.fromSec - b.fromSec);
        const coveredTotal = parts.reduce((sum, part) => sum + part.seconds, 0);
        if (parts.length > 0 && coveredTotal >= 60) {
          const names: string[] = [];
          for (const part of parts) for (const name of part.names) if (!names.includes(name)) names.push(name);
          taskEntryOf(acc, supa.taskId, supa.taskTitle).switches.push({
            date: bache.date,
            from: hmOfSeconds(parts[0]!.fromSec),
            to: hmOfSeconds(parts[parts.length - 1]!.toSec),
            seconds: coveredTotal,
            coveredBy: names,
          });
        }
      }
      // Remanente < 10 min: ya no es bache (mismo piso que el canónico).
      if (remainingSeconds < BACHE_MIN_SECONDS) continue;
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
            remainingSeconds,
            clampedJustificationSeconds(stackedMinutes, justification.windowFrom, justification.windowTo),
          )
        : 0;
      marked.push({
        ...bache,
        seconds: remainingSeconds,
        ...(remainingPieces ? { pieces: remainingPieces } : null),
        justified: justification !== undefined,
        justificationMotive: justification?.motive ?? null,
        ...(justification ? { justifiedSeconds } : null),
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
      .filter((entry) => entry.baches.length > 0 || entry.switches.length > 0 || entry.excessByDate.size > 0)
      .map((entry): BacheTaskEntry => {
        const baches = [...entry.baches].sort((a, b) =>
          a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date),
        );
        const switches = [...entry.switches].sort((a, b) =>
          a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date),
        );
        // Exceso del (persona, tarea): buckets por (fecha, período) ya capeados
        // a 1 h (R2). Cronológicos por fecha y, dentro del día, mañana → tarde
        // (orden natural de `EXCESS_PERIODS_SEC`).
        const excessByPeriod: BacheExcessPeriod[] = [...entry.excessByDate.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .flatMap(([date, buckets]) =>
            buckets
              .filter((bucket) => bucket.excessSeconds > 0)
              .map((bucket) => {
                // Exceso justificado POR BUCKET (R7.4): el apilado capeado a los
                // segundos del bucket (clamp O2, ≥ 0). Se guarda en el bucket
                // para que el neto por día pueda descontarlo; el bache
                // justificado no se toca (independencia bache ↔ exceso).
                const stacked =
                  excessJustifiedByAnchor.get(`${acc.key}|${entry.taskId}|${date}|${bucket.period}`) ?? 0
                return {
                  date,
                  period: bucket.period,
                  seconds: bucket.excessSeconds,
                  justifiedSeconds: clampedExcessJustificationSeconds(stacked, bucket.excessSeconds),
                }
              }),
          );
        // Total de la tarea = suma de los bucket ya calculados, para no repetir
        // la matemática en dos lugares.
        const justifiedExcessSeconds = excessByPeriod.reduce(
          (sum, bucket) => sum + bucket.justifiedSeconds,
          0,
        );
        // Net canónico ÚNICO (seguimiento-baches-consistency R6): extracción
        // MECÁNICA de la matemática que vivía inline acá (minutos-aware, piso
        // `BACHE_MIN_SECONDS`, neto = bache pendiente + exceso pendiente) hacia
        // `@/lib/domain/bache-summary` — mismos números, cero copia divergente.
        const totals = summarizeBacheTotals({ baches, excessByPeriod, justifiedExcessSeconds });
        return {
          taskId: entry.taskId,
          taskTitle: entry.taskTitle,
          ...(entry.memberId ? { memberId: entry.memberId } : null),
          // Total del día = bache + exceso (R6.1).
          totalSeconds: totals.bacheSeconds + totals.excessSeconds,
          bacheCount: totals.bacheCount,
          justifiedSeconds: totals.justifiedSeconds,
          justifiedCount: totals.justifiedCount,
          partialCount: totals.partialCount,
          excessSeconds: totals.excessSeconds,
          justifiedExcessSeconds: totals.justifiedExcessSeconds,
          excessByPeriod,
          // Neto = bache pendiente + exceso pendiente, clamp ≥ 0 (R6.2).
          netSeconds: totals.netSeconds,
          netCount: totals.netCount,
          baches,
          switches,
          switchCount: switches.length,
          switchSeconds: switches.reduce((sum, item) => sum + item.seconds, 0),
        };
      })
      // El ranking ordena por NETO pendiente (lo justificado descuenta pero
      // la fila sigue visible como registro).
      .sort((a, b) => b.netSeconds - a.netSeconds || b.netCount - a.netCount);
    if (tasks.length === 0) continue;
    const totalSeconds = tasks.reduce((sum, task) => sum + task.totalSeconds, 0);
    const bacheCount = tasks.reduce((sum, task) => sum + task.bacheCount, 0);
    const justifiedSeconds = tasks.reduce((sum, task) => sum + task.justifiedSeconds, 0);
    const justifiedCount = tasks.reduce((sum, task) => sum + task.justifiedCount, 0);
    const partialCount = tasks.reduce((sum, task) => sum + task.partialCount, 0);
    const excessSeconds = tasks.reduce((sum, task) => sum + task.excessSeconds, 0);
    const justifiedExcessSeconds = tasks.reduce((sum, task) => sum + task.justifiedExcessSeconds, 0);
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
      ...(acc.picture ? { picture: acc.picture } : null),
      totalSeconds,
      bacheCount,
      justifiedSeconds,
      justifiedCount,
      partialCount,
      excessSeconds,
      justifiedExcessSeconds,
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
    return {
      celula,
      totalSeconds,
      bacheCount,
      justifiedSeconds,
      justifiedCount,
      partialCount,
      excessSeconds: persons.reduce((sum, person) => sum + person.excessSeconds, 0),
      justifiedExcessSeconds: persons.reduce((sum, person) => sum + person.justifiedExcessSeconds, 0),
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
  return [
    {
      celula: null,
      totalSeconds,
      bacheCount,
      justifiedSeconds,
      justifiedCount,
      partialCount,
      excessSeconds: persons.reduce((sum, person) => sum + person.excessSeconds, 0),
      justifiedExcessSeconds: persons.reduce((sum, person) => sum + person.justifiedExcessSeconds, 0),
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

/**
 * Carga + agrega el overview canónico de baches para un scope de células.
 * Exportado para que las superficies que necesitan el resultado crudo (el
 * dashboard PM) reusen EXACTAMENTE el mismo motor que `/pm/seguimiento/baches`
 * y `/members/baches`: una sola carga, cero segundo motor.
 */
export async function loadBachesOverview(
  desde: string,
  hasta: string,
  scopeCelulas: string[] | null,
  opts?: {
    /**
     * Entregas del rango [desde, hasta] YA cargadas por el caller (el dashboard
     * PM las trae para sus propios KPIs). Evita el `listDeliveriesByRange`
     * duplicado; mismo repo/args → MISMO resultado que resolverlas acá.
     * La caché ignora este preload: el resultado no depende de él.
     */
    preloadedDeliveries?: InitiativeDeliveryRow[]
  },
): Promise<BacheCelulaGroup[]> {
  // El preload solo cambia CÓMO se leen las entregas (mismo repo/args → mismo
  // resultado), así que no entra en la clave de la caché.
  return withReadCache("loadBachesOverview", [desde, hasta, scopeCelulas], () =>
    loadBachesOverviewUncached(desde, hasta, scopeCelulas, opts?.preloadedDeliveries),
  )
}

async function loadBachesOverviewUncached(
  desde: string,
  hasta: string,
  scopeCelulas: string[] | null,
  preloadedDeliveries?: InitiativeDeliveryRow[],
): Promise<BacheCelulaGroup[]> {
  // listTasks (repo, sin cache de React): cada request ve el roster real.
  // Los queries de metadata (justificaciones y tolerancias) siguen UNA vez por
  // rango: son livianos y su clave/filtro ya acota por fecha. Las ENTREGAS, en
  // cambio, son el query más pesado (medido: 288.717 filas para un mes) y por
  // eso van DENTRO del loop, acotadas al chunk (≤7 días ≈ 1/5 de las filas).
  const [tasks, members, justifications, excessJustifications, supabaseTolerances] = await Promise.all([
    listTasks(),
    listMembersGlobalWithPerson(),
    // Activas de VENTANA del rango (sheets + Supabase) — UNA query; la
    // agregación matchea en memoria por clave de anclaje.
    getActiveForRange(desde, hasta),
    // Activas de EXCESO del rango (083) — UNA query; descuentan el neto (R7.4).
    getActiveExcessForRange(desde, hasta),
    // Tolerancias del catálogo de plataforma (085) — UNA query; el exceso de
    // cada schema se acumula con la suya (sin N+1).
    listInitiativeToleranceSeconds(),
  ]);
  const active = tasks.filter((task) => !task.archivedAt);
  // PRECOMPUTO GLOBAL de matches RPC→persona (UNA sola vez por rango): resolver
  // el matcher es lo único que NO se puede hacer por chunk sin pagar N+1 (cada
  // `preloadRpcMatches` pega a la BD y no hay caché a nivel módulo). El
  // resultado depende SOLO del conjunto de usernames, no de la ventana de
  // fechas, así que se recolecta del rango entero y se pasa resuelto a cada
  // chunk. Las entregas que se materializan en RAM — el costo real — siguen
  // acotadas al chunk.
  const actors = await listDeliveryActorUsernames(desde, hasta)
  const matches: ReadonlyMap<string, RpcMatch> =
    actors.length === 0 ? new Map() : await preloadRpcMatches(actors)
  // Scope pushdown: con scope acotado (supervisor = SU célula) se filtran los
  // datos PESADOS a esa célula ANTES de los motores. La paridad se mantiene
  // porque el cómputo de baches es POR PERSONA (la cobertura cross-task y
  // cross-source nunca cruza personas) y la emisión ya gatea por
  // `inScope(member.celula)` (`ensurePerson`), así que un member fuera de scope
  // nunca aportaba una salida propia. Se incluyen los members que COMPARTEN
  // personId con un member en scope: una persona puede estar en varias células,
  // y sus filas fuera de scope cubren baches de la MISMA persona dentro de scope
  // (mismo personKey → la cobertura sí depende de ellas).
  let scopedMemberIds: Set<string> | null = null
  let scopedPersonIds: Set<string> | null = null
  let scopedActorUsernames: string[] | null = null
  if (scopeCelulas !== null && bachesScopePushdownEnabled()) {
    scopedPersonIds = new Set<string>()
    for (const member of members) {
      if (member.celula !== null && scopeCelulas.includes(member.celula) && member.personId) {
        scopedPersonIds.add(member.personId)
      }
    }
    scopedMemberIds = new Set<string>()
    for (const member of members) {
      const inCelula = member.celula !== null && scopeCelulas.includes(member.celula)
      const sharesPerson = member.personId !== null && scopedPersonIds.has(member.personId)
      if (inCelula || sharesPerson) scopedMemberIds.add(member.id)
    }
    if (scopedMemberIds.size === 0) return []
    // Scope pushdown de ENTREGAS: con los usernames en scope, la lectura por
    // chunk usa `idx_initiative_deliveries_user_date` (solo esas filas) en vez
    // de materializar la proyección de toda la empresa para después filtrar.
    scopedActorUsernames = actors
      .filter((actor) => {
        const match = matches.get(actor.rpcUsername.trim().toLowerCase())
        return match?.status === "matched" && scopedPersonIds!.has(match.personId)
      })
      .map((actor) => actor.rpcUsername)
  }
  const memberFilter = scopedMemberIds ? [...scopedMemberIds] : undefined

  const allDates = eachDateInRange(desde, hasta);
  const chunks = chunkDates(allDates, bachesChunkDays());
  // Cobertura CAPTCHA de PLATAFORMA (decisión usuario 2026-10-20): UNA carga
  // para todo el rango, misma fuente que /seguimiento (`loadCaptchaWorkByPersonByDate`:
  // sesiones ≥10 min, puente ≤120 s, identidad por email corporativo/vínculo
  // manual). Se proyecta a segundos-del-día ART y se pasa al motor puro.
  const captchaPersonIds = new Set<string>();
  for (const member of members) if (member.personId) captchaPersonIds.add(member.personId);
  for (const match of matches.values()) {
    if (match.status === "matched") captchaPersonIds.add(match.personId);
  }
  const captchaWork = await loadCaptchaWorkByPersonByDate(desde, hasta, captchaPersonIds);
  const captchaCoverage: Array<{
    personKey: string;
    date: string;
    startSec: number;
    endSec: number;
    name: string;
  }> = [];
  for (const [date, byPerson] of captchaWork) {
    for (const [personKey, intervals] of byPerson) {
      for (const interval of intervals) {
        const startSec = msToArtDaySeconds(interval.startMs);
        const endSec = msToArtDaySeconds(interval.endMs);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
        captchaCoverage.push({
          personKey,
          date,
          startSec,
          endSec,
          name: interval.initiativeName?.trim() ? interval.initiativeName : "Captcha",
        });
      }
    }
  }
  // Cobertura externa UNIFICADA (misma fuente que timeline/modal): otros
  // schemas + planilla + captcha, una sola carga para todo el rango. El motor
  // puro excluye la propia iniciativa por `taskId` (`supabase:<schema>`).
  const allExternalWork = await loadAllExternalWorkByPersonByDate(
    desde,
    hasta,
    captchaPersonIds,
    new Map(matches),
    preloadedDeliveries ?? undefined,
    members,
  );
  const platformCoverage: Array<{
    personKey: string;
    date: string;
    startSec: number;
    endSec: number;
    name: string;
    taskId: string;
  }> = [];
  for (const [date, byPerson] of allExternalWork) {
    for (const [personKey, intervals] of byPerson) {
      for (const interval of intervals) {
        const startSec = msToArtDaySeconds(interval.startMs);
        const endSec = msToArtDaySeconds(interval.endMs);
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue;
        platformCoverage.push({
          personKey,
          date,
          startSec,
          endSec,
          name: interval.initiativeName?.trim() ? interval.initiativeName : "otra iniciativa",
          taskId: interval.schemaId ? `supabase:${interval.schemaId}` : "external",
        });
      }
    }
  }
  // Un solo chunk (lo normal en semana e incluso en un mes de 31 días) NO
  // mergea nada: devuelve EXACTAMENTE el resultado del motor de siempre. La
  // paridad bit a bit de este caso es la propiedad dura que cubren los tests.
  const groupsByChunk: BacheCelulaGroup[][] = [];
  for (const chunk of chunks) {
    const chunkDesde = chunk[0] ?? desde;
    const chunkHasta = chunk[chunk.length - 1] ?? hasta;
    // Entregas SOLO de este chunk. Con pushdown ON la lectura ya viene acotada
    // por username (`idx_initiative_deliveries_user_date`): solo las entregas de
    // las personas en scope. Si el caller ya preloadió el rango entero (dashboard
    // PM), se PARTICIONA en memoria por `art_date` en vez de re-consultar; sin
    // preload ni pushdown, una query acotada al chunk.
    const rawDeliveries = preloadedDeliveries
      ? pickDeliveriesInRange(preloadedDeliveries, chunkDesde, chunkHasta)
      : scopedActorUsernames
        ? await listDeliveriesByRangeForUsernames(chunkDesde, chunkHasta, scopedActorUsernames)
        : await listDeliveriesByRange(chunkDesde, chunkHasta);
    // Cinto y tirantes del scope: con el pushdown por username ya no queda nada
    // que recortar (no-op); en el path de `preloadedDeliveries` (dashboard PM)
    // sí descarta las entregas de personas fuera de scope antes de
    // `buildSupabaseBaches` para no gastar CPU en lo que no se muestra.
    const deliveries = scopedPersonIds
      ? rawDeliveries.filter((delivery) => {
          const match = matches.get(delivery.rpc_username.trim().toLowerCase());
          return match?.status === "matched" && scopedPersonIds!.has(match.personId);
        })
      : rawDeliveries;
    // Baches Supabase del chunk: cada entrada es de UN (persona, día, schema)
    // y `buildSupabaseBaches` emite por `art_date|schema_id`, así que construir
    // con las entregas del chunk es equivalente a construir el rango entero y
    // filtrar después (menos memoria viva). Reuniones acotadas a los días del
    // chunk; los matches ya vienen resueltos del rango entero.
    const supabaseBaches = await buildSupabaseBaches(deliveries, members, chunkDesde, chunkHasta, matches, supabaseTolerances);
    const rowsByTask = new Map<string, TaskSheetRowSpan[]>();
    if (chunk.length > 0 && active.length > 0) {
      // UNA query por chunk (`task_id IN (…) AND date IN (…)` acotada a los
      // días del chunk): el array de cada tarea mantiene el orden
      // (task_id, member_id, date, sort_order) que la agregación espera.
      // `memberFilter` empuja el scope a la base (mismas filas/orden, solo se
      // excluyen members fuera de scope).
      const spans = await listSheetRowSpansByTaskIds(
        active.map((task) => task.id),
        chunk,
        memberFilter,
      );
      for (const span of spans) {
        const list = rowsByTask.get(span.taskId);
        if (list) list.push(span);
        else rowsByTask.set(span.taskId, [span]);
      }
    }
    // Sin `.flat()` que duplique el rango entero: `buildBusyIndex` solo necesita
    // memberId+date, y su `dates` queda acotado a los días del chunk.
    const chunkRows: TaskSheetRowSpan[] = [];
    for (const list of rowsByTask.values()) chunkRows.push(...list);
    const busy = chunkRows.length > 0 ? await buildBusyIndex(chunkRows) : new Map<string, BusyInterval[]>();
    groupsByChunk.push(
      aggregateBachesOverview({
        tasks: active.map((task) => ({
          id: task.id,
          title: task.title,
          maxGapToleranceSeconds: task.maxGapToleranceSeconds,
        })),
        members,
        rowsByTask,
        busy,
        scopeCelulas,
        // Ya acotadas al chunk: `buildSupabaseBaches` se construyó con las
        // entregas de este rango, así que NO hace falta filtrarlas por fecha.
        supabaseBaches,
        captchaCoverage,
        platformCoverage,
        // Justificaciones del RANGO COMPLETO en cada chunk: la clave de anclaje
        // incluye la fecha (`gapJustificationKey`), así que el índice por chunk
        // solo matchea ventanas del día; para chunks disjuntos por fecha el
        // resultado es idéntico al de pasarlas una vez por el rango entero.
        justifications,
        excessJustifications,
        supabaseTolerances,
      }),
    );
  }
  if (groupsByChunk.length <= 1) return groupsByChunk[0] ?? [];
  return mergeBacheGroups(groupsByChunk);
}

/**
 * Días por chunk del overview. Con 31 días (mes completo, el tope del rango)
 * son 5 chunks; el pico de memoria por iteración cae ~7x. 7 días además
 * alinea los lotes con la semana de trabajo, aunque la agregación es
 * fecha-disjunta y no depende del borde semanal.
 *
 * `OVERVIEW_CHUNK_DAYS` permite a los tests forzar el troceado (p. ej. `1`
 * para un chunk por día) sin tocar el default de producción.
 */
export function bachesChunkDays(): number {
  const raw = process.env.OVERVIEW_CHUNK_DAYS
  if (raw === undefined || raw === "") return BACHES_CHUNK_DAYS;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : BACHES_CHUNK_DAYS;
}

/** Default de producción (días por chunk) cuando no hay override. */
export const BACHES_CHUNK_DAYS = 7;

/**
 * Scope pushdown on/off. Default ON; `BACHES_SCOPE_PUSHDOWN=0` lo desactiva.
 * Es SOLO rendimiento: el resultado es idéntico (lo cubre el test de paridad
 * que compara pushdown ON contra el camino de rango completo con el mismo
 * scope). Existe para poder probar esa igualdad.
 */
export function bachesScopePushdownEnabled(): boolean {
  return process.env.BACHES_SCOPE_PUSHDOWN !== "0"
}

/** Parte fechas ya ordenadas en bloques disjuntos de a lo sumo `size`. */
function chunkDates(dates: string[], size: number): string[][] {
  if (dates.length === 0) return [];
  const out: string[][] = [];
  for (let i = 0; i < dates.length; i += size) out.push(dates.slice(i, i + size));
  return out;
}

/**
 * Índice del período en el orden natural canónico (`EXCESS_PERIODS_SEC`:
 * morning → afternoon). El merge ordenaba con `localeCompare`, que da
 * "afternoon" antes que "morning" — orden distinto al que produce el motor sin
 * chunkear (y al que ve la UI). El rank restaura la paridad bit a bit dentro
 * de un mismo día.
 */
function excessPeriodRank(period: ExcessPeriod): number {
  const rank = EXCESS_PERIODS_SEC.findIndex((entry) => entry.period === period);
  return rank === -1 ? EXCESS_PERIODS_SEC.length : rank;
}

/**
 * Entregas del preload que caen dentro de [desde, hasta] por `art_date`.
 * El caller que preloadió ya pagó la lectura del rango entero; particionar el
 * array en memoria es barato y evita re-consultar la BD por chunk. `art_date`
 * es la MISMAS clave que usa `listDeliveriesByRange` para acotar el rango.
 */
function pickDeliveriesInRange(
  deliveries: InitiativeDeliveryRow[],
  desde: string,
  hasta: string,
): InitiativeDeliveryRow[] {
  const out: InitiativeDeliveryRow[] = [];
  for (const delivery of deliveries) {
    if (delivery.art_date >= desde && delivery.art_date <= hasta) out.push(delivery);
  }
  return out;
}

/**
 * Merge de los `BacheCelulaGroup[]` de chunks FECHA-DISJUNTOS.
 *
 * Los chunks son disjuntos por fecha y la agregación es por
 * (persona, tarea, fecha) — nunca cruza días —, así que el merge es una
 * reconstrucción exacta:
 * - Se concatenan los arrays de detalle (`baches` ya vienen cronológicos
 *   dentro de cada chunk; como los días no se solapan, la concatenación en
 *   orden de chunk preserva el orden cronológico global). Igual con
 *   `switches` y `excessByPeriod`.
 * - Los campos aditivos se suman EXCEPTO los derivados de un clamp por
 *   (persona, tarea, fecha, período): `netSeconds` de una tarea es
 *   `bacheNet + max(0, exceso − excesoJustificado)`. El `max(0, …)` no es
 *   aditivo, así que la tarea NO suma su `netSeconds`: se RE-EJECUTA el fold
 *   canónico (`summarizeBacheTotals`) sobre los baches y buckets mergeados.
 *   `justifiedExcessSeconds` sí es aditivo: se calcula con un clamp POR BUCKET
 *   (`clampedExcessJustificationSeconds`), y los buckets son por fecha, así
 *   que sumar los aportes de chunks distintos es exacto.
 * - Después se re-aplican los MISMOS comparadores del motor: tareas DESC por
 *   neto de bache → personas DESC por neto → grupos con "Sin célula" al final.
 */
export function mergeBacheGroups(chunks: BacheCelulaGroup[][]): BacheCelulaGroup[] {
  type TaskAcc = BacheTaskEntry;
  type PersonAcc = {
    key: string;
    displayName: string;
    /** people.picture (Google) — ausente = iniciales. */
    picture?: string | null;
    tasks: Map<string, TaskAcc>;
  };
  const personsByCelula = new Map<string | null, Map<string, PersonAcc>>();

  for (const groups of chunks) {
    for (const group of groups) {
      for (const person of group.persons) {
        let byKey = personsByCelula.get(group.celula);
        if (!byKey) {
          byKey = new Map();
          personsByCelula.set(group.celula, byKey);
        }
        let personAcc = byKey.get(person.key);
        if (!personAcc) {
          personAcc = {
            key: person.key,
            displayName: person.displayName,
            ...(person.picture ? { picture: person.picture } : null),
            tasks: new Map(),
          };
          byKey.set(person.key, personAcc);
        }
        for (const task of person.tasks) {
          const existing = personAcc.tasks.get(task.taskId);
          if (!existing) {
            // Copia profunda de los arrays: el merge no muta la salida de los
            // chunks (contrato puro, testeable).
            personAcc.tasks.set(task.taskId, {
              ...task,
              baches: [...task.baches],
              switches: [...task.switches],
              excessByPeriod: [...task.excessByPeriod],
            });
            continue;
          }
          existing.baches.push(...task.baches);
          existing.switches.push(...task.switches);
          existing.excessByPeriod.push(...task.excessByPeriod);
          // Solo los aditivos; el neto se re-deriva abajo.
          existing.justifiedExcessSeconds += task.justifiedExcessSeconds;
        }
      }
    }
  }

  const result: BacheCelulaGroup[] = [];
  for (const [celula, byKey] of personsByCelula) {
    const persons: BachePersonEntry[] = [];
    for (const personAcc of byKey.values()) {
      const tasks = [...personAcc.tasks.values()]
        .map((task): BacheTaskEntry => {
          // Mismos comparadores que el motor: baches y switches cronológicos;
          // exceso por fecha y, dentro del día, orden natural del período.
          task.baches.sort((a, b) =>
            a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date),
          );
          task.switches.sort((a, b) =>
            a.date === b.date ? a.from.localeCompare(b.from) : a.date.localeCompare(b.date),
          );
          task.excessByPeriod.sort((a, b) =>
            a.date === b.date
              ? excessPeriodRank(a.period) - excessPeriodRank(b.period)
              : a.date.localeCompare(b.date),
          );
          const totals = summarizeBacheTotals({
            baches: task.baches,
            excessByPeriod: task.excessByPeriod,
            justifiedExcessSeconds: task.justifiedExcessSeconds,
          });
          return {
            ...task,
            totalSeconds: totals.bacheSeconds + totals.excessSeconds,
            bacheCount: totals.bacheCount,
            justifiedSeconds: totals.justifiedSeconds,
            justifiedCount: totals.justifiedCount,
            partialCount: totals.partialCount,
            excessSeconds: totals.excessSeconds,
            justifiedExcessSeconds: totals.justifiedExcessSeconds,
            netSeconds: totals.netSeconds,
            netCount: totals.netCount,
            switchCount: task.switches.length,
            switchSeconds: task.switches.reduce((sum, item) => sum + item.seconds, 0),
          };
        })
        .sort((a, b) => b.netSeconds - a.netSeconds || b.netCount - a.netCount);
      if (tasks.length === 0) continue;
      persons.push({
        key: personAcc.key,
        displayName: personAcc.displayName,
        ...(personAcc.picture ? { picture: personAcc.picture } : null),
        totalSeconds: tasks.reduce((sum, task) => sum + task.totalSeconds, 0),
        bacheCount: tasks.reduce((sum, task) => sum + task.bacheCount, 0),
        justifiedSeconds: tasks.reduce((sum, task) => sum + task.justifiedSeconds, 0),
        justifiedCount: tasks.reduce((sum, task) => sum + task.justifiedCount, 0),
        partialCount: tasks.reduce((sum, task) => sum + task.partialCount, 0),
        excessSeconds: tasks.reduce((sum, task) => sum + task.excessSeconds, 0),
        justifiedExcessSeconds: tasks.reduce((sum, task) => sum + task.justifiedExcessSeconds, 0),
        netSeconds: tasks.reduce((sum, task) => sum + task.netSeconds, 0),
        netCount: tasks.reduce((sum, task) => sum + task.netCount, 0),
        switchCount: tasks.reduce((sum, task) => sum + task.switchCount, 0),
        switchSeconds: tasks.reduce((sum, task) => sum + task.switchSeconds, 0),
        tasks,
      });
    }
    if (persons.length === 0) continue;
    persons.sort((a, b) => b.netSeconds - a.netSeconds || b.netCount - a.netCount);
    result.push({
      celula,
      totalSeconds: persons.reduce((sum, person) => sum + person.totalSeconds, 0),
      bacheCount: persons.reduce((sum, person) => sum + person.bacheCount, 0),
      justifiedSeconds: persons.reduce((sum, person) => sum + person.justifiedSeconds, 0),
      justifiedCount: persons.reduce((sum, person) => sum + person.justifiedCount, 0),
      partialCount: persons.reduce((sum, person) => sum + person.partialCount, 0),
      excessSeconds: persons.reduce((sum, person) => sum + person.excessSeconds, 0),
      justifiedExcessSeconds: persons.reduce((sum, person) => sum + person.justifiedExcessSeconds, 0),
      netSeconds: persons.reduce((sum, person) => sum + person.netSeconds, 0),
      netCount: persons.reduce((sum, person) => sum + person.netCount, 0),
      switchCount: persons.reduce((sum, person) => sum + person.switchCount, 0),
      switchSeconds: persons.reduce((sum, person) => sum + person.switchSeconds, 0),
      persons,
    });
  }
  // Peor neto primero; "Sin célula" siempre al final (comparador del motor).
  result.sort((a, b) => {
    if (a.celula === null && b.celula !== null) return 1;
    if (b.celula === null && a.celula !== null) return -1;
    return b.netSeconds - a.netSeconds || b.netCount - a.netCount;
  });
  return result;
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
 * `resolvedMatches` (opcional): mapa ya resuelto por el caller para el rango
 * entero. Se usa cuando la función corre por chunk — resolver por chunk sería
 * N+1 contra la BD. Ausente, se resuelve acá desde los usernames de
 * `deliveries` (comportamiento original).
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
  resolvedMatches?: ReadonlyMap<string, RpcMatch>,
  supabaseTolerances?: ReadonlyMap<string, number>,
): Promise<SupabaseBacheEntry[]> {
  if (deliveries.length === 0) return [];

  // Colapso de sesiones con el MISMO arranque derivado (2026-10-15): la
  // plataforma puede emitir dos task_id para una misma sesión (cada duración
  // medida desde el mismo arranque). Sin colapso, el self-bache de la franja
  // se cuenta dos veces (caso ext_reynoale / iniciativa 5c4394e4). Aplica a
  // cobertura, idle-spans e intervalos por día+schema (misma fuente de filas).
  const scoped = collapseSameStartSessions(deliveries);

  const memberByPerson = new Map<string, GlobalMember>();
  for (const member of members) {
    if (!member.personId || memberByPerson.has(member.personId)) continue;
    memberByPerson.set(member.personId, member);
  }

  // Matcher bulk: una sola pasada por username distinto (misma semántica).
  // Con matches ya resueltos por el caller se evita el round-trip por chunk.
  let matches: ReadonlyMap<string, RpcMatch>;
  if (resolvedMatches) {
    matches = resolvedMatches;
  } else {
    const uniqueUsernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>();
    for (const delivery of scoped) {
      const key = delivery.rpc_username.trim().toLowerCase();
      if (!uniqueUsernames.has(key)) {
        uniqueUsernames.set(key, { rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name });
      }
    }
    matches = await preloadRpcMatches([...uniqueUsernames.values()]);
  }

  const byPerson = new Map<string, InitiativeDeliveryRow[]>();
  for (const delivery of scoped) {
    const match = matches.get(delivery.rpc_username.trim().toLowerCase());
    if (!match || match.status !== "matched") continue;
    const list = byPerson.get(match.personId);
    if (list) list.push(delivery);
    else byPerson.set(match.personId, [delivery]);
  }

  const out: SupabaseBacheEntry[] = [];
  // Reuniones por (persona, fecha) en UNA query (exclusión total 2026-09-16):
  // un bache con reunión de Calendar no cuenta ni en sheet ni en plataforma.
  // Orden: pausas (splitter lunch+breaks) → meeting (busy).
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
  // Horas de productividad declaradas (migración 124): mismo tratamiento que una
  // reunión de Calendar. Un intervalo abierto cuenta hasta AHORA (la vista live
  // refleja el modo apenas se enciende) y nunca pasa del fin de su día ART.
  const productivityByPersonDay = new Map<string, MeetingWindowMs[]>();
  try {
    const personIds = [...byPerson.keys()];
    if (personIds.length > 0) {
      const intervals = await listProductivityIntervalsByDateRange(desde, hasta, personIds);
      const nowMs = Date.now();
      for (const interval of intervals) {
        const fromMs = Date.parse(interval.startedAt);
        if (!Number.isFinite(fromMs)) continue;
        const endOfDayMs = Date.parse(endOfProductivityDayIso(interval.startedDate));
        const toMs = interval.endedAt
          ? Math.min(Date.parse(interval.endedAt), Number.isFinite(endOfDayMs) ? endOfDayMs : nowMs)
          : Math.min(nowMs, Number.isFinite(endOfDayMs) ? endOfDayMs : nowMs);
        if (!Number.isFinite(toMs) || !(toMs > fromMs)) continue;
        const key = `${interval.personId}|${interval.startedDate}`;
        const list = productivityByPersonDay.get(key);
        if (list) list.push({ fromMs, toMs });
        else productivityByPersonDay.set(key, [{ fromMs, toMs }]);
      }
    }
  } catch {
    // Best-effort: sin horas declaradas, los baches quedan como antes.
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
      // (splitGapByWindows lunch+breaks) + idle-spans + busy de reuniones
      // (pausas primero en el splitter, meeting después sobre piezas
      // post-split).
      const intervals = rows
        .map((r) => {
          const iv = toInterval(r.submitted_at, r.duration_seconds, (r as { session_submits_ms?: readonly number[] }).session_submits_ms)
          if (!iv) return null
          // Key/nombre para la transición canónica (en este grupo todos
          // comparten schema: nunca hay rotación intra-grupo, pero el
          // passthrough queda cableado para la UI sin tocar totales).
          return { ...iv, key: r.schema_id, source: "supabase", initiativeName: r.initiative_name ?? null }
        })
        .filter((iv): iv is { startMs: number; endMs: number; key: string; source: string; initiativeName: string | null; sessionSubmitsMs?: readonly number[] } => iv !== null)
        .sort((a, b) => a.startMs - b.startMs);
      const busy = busyByPersonDay.get(`${personId}|${artDay}`) ?? [];
      const productivity = productivityByPersonDay.get(`${personId}|${artDay}`) ?? [];
      // Tolerancia intra de la iniciativa (085): bache/cortito = remanente
      // `net − M`; los primeros M segundos son trabajo. Ausente = constante
      // legacy de plataforma (paridad con tolerancias iguales).
      const toleranceSeconds =
        supabaseTolerances?.get(schemaId) ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS;
      const net = buildNetGaps(intervals, {
        thresholdSeconds: BACHE_MIN_SECONDS,
        intraToleranceSeconds: toleranceSeconds,
        ...(busy.length > 0 ? { busy } : null),
        ...(productivity.length > 0 ? { productivity } : null),
      });
      // Exceso del día en ESTA iniciativa (rework-baches F6.5, R9.1): MISMOS
      // intervalos y busy que el bache, extraídos con el canónico compartido
      // (`platformDayExcessGapRanges`). La agregación los convierte en buckets
      // con el gate por hueco (R4.3) y la cobertura cross-iniciativa.
      const excessGaps = platformDayExcessGapRanges(intervals, busy, toleranceSeconds, [], productivity);
      const baches = net.counted.map((gap): BacheItem => ({
        date: artDay,
        // toArgTime → "HH:MM" ART; la fecha ya viaja en `date`.
        from: toArgTime(new Date(gap.fromMs)),
        to: toArgTime(new Date(gap.toMs)),
        seconds: gap.seconds,
        // Sin índice acá (vive en la agregación): se marca al mergear.
        justified: false,
        justificationMotive: null,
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
        // Cortes UI (una sola entrada contada): el self que cruza una pausa
        // expone sus tramos netos + motivos para el header
        // ("corta en almuerzo" / "corta en break …").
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
        exactWindows: net.counted.map((gap) => ({
          date: artDay,
          from: toArgTime(new Date(gap.fromMs)),
          to: toArgTime(new Date(gap.toMs)),
          fromMs: gap.fromMs,
          toMs: gap.toMs,
        })),
        // Ventanas de trabajo propias NO-idle (cubren baches de OTRAS tareas
        // en el merge; la propia se excluye por taskId).
        coverage: coverageBySchema.get(schemaId) ?? [],
        // Huecos del modelo de exceso del día (ver `SupabaseBacheEntry`).
        excessGaps: [{ date: artDay, gaps: excessGaps }],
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

