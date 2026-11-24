"use client";

import { useState } from "react";
import { ChevronDownIcon } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider, minutesSliderProps } from "@/components/ui/slider";
import { Textarea } from "@/components/ui/textarea";
import { formatArgTime, groupBachesByDay } from "@/components/feature/seguimiento/format";
import {
  BACHE_MIN_SECONDS,
  BACHE_ORIGIN_LABEL,
  bacheMinutes,
  bacheOriginOfKind,
  excessContributionSeconds,
  EXCESS_PERIOD_LABEL,
  excessPeriodOfSecondsOfDay,
  formatBacheMinutes,
  formatSecondsExact,
  type ExcessPeriod,
} from "@/lib/domain/baches";
import { msToArtDaySeconds } from "@/lib/domain/seguimiento";
import { createGapJustificationAction, voidGapJustificationAction } from "@/lib/actions/gap-justifications";
import type { BacheExcessWindow } from "@/lib/actions/pm-dashboard";
import type {
  BacheExcessPeriod,
  BacheItem,
  BacheSwitch,
  BacheTaskEntry,
} from "@/lib/services/baches-overview";

/**
 * Mínimo estructural que la sección "Exceso por período" necesita para pintar.
 * Servir tanto al `BacheExcessPeriod` de la vista (`date`/`period`/`seconds`)
 * como al bucket de exceso que devuelve `getBacheWindowsAction` en el diálogo
 * (superset con `pendingMinutes`/`justifications`/`canVoid`) mantiene una sola
 * implementación de render sin acoplar el componente a una fuente.
 */
export type ExcessPeriodSlice = {
  period: ExcessPeriod;
  seconds: number;
};

/**
 * Tooltip canónico del exceso (compartido por render-only e interactivo).
 *
 * Copy alineado al modelo baches-overtime-in-tarea (2026-09-30): el aporte es
 * el TRAMO COMPLETO (la tolerancia M es solo el PISO de clasificación, no se
 * resta) y la población incluye el remanente INTRA (`net − M` de una misma
 * fila), no solo los huecos entre filas.
 */
const EXCESS_TIP =
  "Exceso: tramos menores a 10 min por encima del máximo tolerable (M), tanto huecos entre filas como el remanente dentro de una misma fila (net − M). El aporte es el tramo COMPLETO — la tolerancia no se resta. Acumulado por período (sin tope). Suma al total; el neto descuenta lo justificado.";

/**
 * Días de una tarea para el detalle: UNIÓN de baches, cambios de iniciativa y
 * exceso por período. Un día con SOLO cambios (todo el hueco cubierto por
 * trabajo en otra iniciativa) o SOLO exceso (todo sub-10-min) también tiene
 * que verse — es el caso "no hay bache ≥10′, ¿por qué?". Los campos
 * `baches`/`totalSeconds` son los del grupo de baches (0/[] si ese día no
 * tiene ninguno), así el resto del render no cambia.
 *
 * Fuente ÚNICA: la consumen `/members/baches` y el detalle de `/seguimiento`
 * (diálogo de miembro). No duplicar esta unión en otra vista.
 */
export function taskDays(task: BacheTaskEntry): Array<{
  date: string;
  totalSeconds: number;
  baches: BacheItem[];
  switches: BacheSwitch[];
  excess: BacheExcessPeriod[];
}> {
  const bacheDays = groupBachesByDay(task.baches);
  const switchDays = new Map(groupBachesByDay(task.switches).map((day) => [day.date, day.baches] as const));
  const excessDays = new Map<string, BacheExcessPeriod[]>();
  for (const bucket of task.excessByPeriod ?? []) {
    const list = excessDays.get(bucket.date);
    if (list) list.push(bucket);
    else excessDays.set(bucket.date, [bucket]);
  }
  const dates = [
    ...new Set([...bacheDays.map((day) => day.date), ...switchDays.keys(), ...excessDays.keys()]),
  ].sort();
  return dates.map((date) => {
    const bacheDay = bacheDays.find((day) => day.date === date);
    return {
      date,
      totalSeconds: bacheDay?.totalSeconds ?? 0,
      baches: bacheDay?.baches ?? [],
      switches: switchDays.get(date) ?? [],
      excess: excessDays.get(date) ?? [],
    };
  });
}

/**
 * Sección "Exceso por período" (rework-baches Fase 7): piezas sub-10-min por
 * encima del máximo tolerable, acumuladas por período y sin tope (2026-11-19).
 * Suma al total; el neto de la tarea/persona descuenta lo
 * justificado. Formato canónico de baches (`formatBacheMinutes`), nunca
 * `formatDuration`.
 *
 * Render IDÉNTICO al bloque extraído de `baches-view.tsx`: mismos tokens,
 * clases y dark mode. Sin exceso no pinta nada (`null`), así el consumidor no
 * repite el guard.
 */
export function ExcessByPeriod({ excess }: { excess: readonly ExcessPeriodSlice[] }) {
  if (excess.length === 0) return null;
  return (
    <section
      aria-label="Exceso por período"
      title={EXCESS_TIP}
      className="mt-1.5 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p
          title={EXCESS_TIP}
          className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400"
        >
          Exceso por período
        </p>
      </div>
      <ul className="mt-1 space-y-0.5">
        {excess.map((bucket) => (
          <li
            key={bucket.period}
            className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
          >
            <span className="min-w-0 truncate">{EXCESS_PERIOD_LABEL[bucket.period]}</span>
            <span className="shrink-0 font-medium text-foreground">
              {formatBacheMinutes(bucket.seconds)} · {formatSecondsExact(bucket.seconds)}
            </span>
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Bloque INTERACTIVO compartido (D7, seguimiento-baches-consistency WU3.5)
// ---------------------------------------------------------------------------

/**
 * Clave del form de EXCESO por (fecha, período) (rework-baches Fase 7):
 * namespace `excess-…` para que el form del exceso y el de las ventanas no
 * colisionen aunque compartan estado del diálogo.
 */
export function excessBucketFormKey(date: string, period: ExcessPeriod): string {
  return `excess-${date}-${period}`;
}

/**
 * Clave del grupo "fuera de período" del audit (fix header-vs-modal
 * 2026-09-24): los gaps de exceso que empiezan fuera de 09:15–13:00 /
 * 14:00–17:00 cuentan en las libres del header pero no alimentan ningún
 * bucket — sin esta clave no aparecían en NINGÚN detalle y el header no
 * cerraba. Sufijo propio para que `ExcessJustifyList` los renderice en su
 * sección dedicada (nunca dentro de un bucket: la suma de las filas del
 * bucket sigue cerrando exactamente con su total).
 */
export const EXCESS_OUTSIDE_PERIOD_KEY_SUFFIX = "-fuera-de-periodo";

export function excessOutsidePeriodKey(artDate: string): string {
  return `excess-${artDate}${EXCESS_OUTSIDE_PERIOD_KEY_SUFFIX}`;
}

export function isExcessOutsidePeriodKey(key: string): boolean {
  return key.endsWith(EXCESS_OUTSIDE_PERIOD_KEY_SUFFIX);
}

/**
 * Filas "fuera de período" de un mapa de audit, ordenadas y ya listas para el
 * render (fuente ÚNICA para la sección dedicada). Exportado para que callers
 * que arman el audit a mano puedan reusar la MISMA extracción que el componente.
 */
export function collectOutsidePeriodGaps(
  auditByBucket: ReadonlyMap<string, readonly ExcessBucketAuditGap[]> | undefined | null,
): ExcessBucketAuditGap[] {
  if (!auditByBucket) return [];
  const out: ExcessBucketAuditGap[] = [];
  for (const [mapKey, list] of auditByBucket) {
    if (isExcessOutsidePeriodKey(mapKey)) out.push(...list);
  }
  out.sort((a, b) => (a.fromIso < b.fromIso ? -1 : a.fromIso > b.fromIso ? 1 : 0));
  return out;
}

/**
 * Términos de cierre del footer del modal (bruto + justificado + pendiente).
 *
 * El footer NO puede mostrar solo el pendiente: el usuario lee "Total X" como
 * el total de libres del día y ese número tiene que cerrar con el header
 * EXACTAMENTE. Por eso el reconcile viaja con los dos splits (justificado y
 * pendiente) de baches y exceso, y el bruto se reconstruye sumándolos. La
 * cuenta legible: `libres = baches bruto + exceso neto + fuera de período`,
 * `justificados + pendientes = libres`.
 *
 * Los cinco términos provienen del MISMO cálculo que alimenta el header
 * (`timelinePauseReconcile` en `member-timeline.tsx` o `pendingTaskDayLibres`
 * en planilla); los justificados son el espejo del split azul. Así
 * `footer.libres == header.libres` por construcción (invariante cubierta por
 * tests).
 */
export type ExcessJustifyReconcile = {
  /** Baches ≥10 min PENDIENTES (bruto − justificados). */
  pendingBacheSeconds: number;
  /** Exceso PENDIENTE (Σ aportes − justificado; el aporte es el G completo). */
  pendingExcessSeconds: number;
  /** Baches ≥10 min JUSTIFICADOS (ventana). */
  justifiedBacheSeconds: number;
  /** Exceso neto JUSTIFICADO (capeado al término exceso). */
  justifiedExcessSeconds: number;
  /** Fuera de período (neto, no justificable) — íntegro. */
  offPeriodSeconds: number;
};

/**
 * Cuenta de cierre del footer (pura, testeable): todo lo que el render necesita
 * derivado de los cinco términos del `reconcile`. El bruto de cada categoría es
 * `justificado + pendiente`; `libres` es la suma de los brutos + fuera de
 * período. Nunca puede discrepar de su propia descomposición porque el render
 * NO re-suma a mano: lee esto.
 */
export type ReconcileFooterTotals = {
  /** Total de libres = baches bruto + exceso neto + fuera de período. */
  libresSeconds: number;
  /** Total justificado (baches ventana + exceso período). */
  justifiedSeconds: number;
  /** Total pendiente (baches + exceso + fuera de período). */
  pendingSeconds: number;
  bacheTotalSeconds: number;
  bacheJustifiedSeconds: number;
  bachePendingSeconds: number;
  excessTotalSeconds: number;
  excessJustifiedSeconds: number;
  excessPendingSeconds: number;
  offPeriodSeconds: number;
};

export function reconcileFooterTotals(reconcile: ExcessJustifyReconcile): ReconcileFooterTotals {
  const bachePending = Math.max(0, reconcile.pendingBacheSeconds);
  const bacheJustified = Math.max(0, reconcile.justifiedBacheSeconds);
  const excessPending = Math.max(0, reconcile.pendingExcessSeconds);
  const excessJustified = Math.max(0, reconcile.justifiedExcessSeconds);
  const offPeriod = Math.max(0, reconcile.offPeriodSeconds);
  const bacheTotal = bacheJustified + bachePending;
  const excessTotal = excessJustified + excessPending;
  return {
    libresSeconds: bacheTotal + excessTotal + offPeriod,
    justifiedSeconds: bacheJustified + excessJustified,
    pendingSeconds: bachePending + excessPending + offPeriod,
    bacheTotalSeconds: bacheTotal,
    bacheJustifiedSeconds: bacheJustified,
    bachePendingSeconds: bachePending,
    excessTotalSeconds: excessTotal,
    excessJustifiedSeconds: excessJustified,
    excessPendingSeconds: excessPending,
    offPeriodSeconds: offPeriod,
  };
}

/**
 * Valor inicial del slider de exceso: el resto pendiente del bucket (≥ 1),
 * espejo de `defaultJustifyMinutes` para las ventanas.
 */
export function defaultExcessJustifyMinutes(bucket: Pick<BacheExcessWindow, "pendingMinutes">): number {
  return Math.max(1, bucket.pendingMinutes);
}

/** Ancla de escritura del exceso: mismo par (task/member|person) que las ventanas. */
export type ExcessJustifyAnchor = {
  taskId: string;
  memberId: string;
  personId?: string | null;
};

/**
 * Un cortito que aporta al exceso de UN bucket (usuario/día/período), para
 * auditar. Fuente: los gaps YA cargados de la timeline del usuario/día (misma
 * clasificación que el donut y que `excessAuditGroups`:
 * `excessContributionSeconds(seconds, tolerance) > 0` Y aporte visible en
 * minutos (`bacheMinutes(excessSeconds) > 0` — los que redondean a "0 min"
 * no se listan), cubiertos excluidos,
 * período canónico por inicio ART). `seconds` es la duración cruda del gap;
 * `excessSeconds` su APORTE al total del período: la fila muestra el aporte,
 * no la cruda, así la suma de las filas cierra con el total del bucket. 0
 * queries nuevas, 0 matemática nueva — solo el recorte por bucket.
 *
 * FILTRO DE FILAS CON APORTE 0 (autoritativo 2026-09-24, desplegable limpio):
 * un aporte en segundos > 0 puede redondear a "0 min" en display
 * (`bacheMinutes`, round). Esas filas no aportan nada visible y ensucian el
 * audit, así que se excluyen (`bacheMinutes(excessSeconds) <= 0` → fuera). El
 * total en minutos no cambia (sumaban 0 min), solo la lista queda limpia. Los gaps
 * que empiezan fuera de ambos períodos viajan bajo
 * `excessOutsidePeriodKey(artDate)` con `outsidePeriod: true` (cuentan en
 * libres, suman a ningún bucket) en sección propia.
 */
export type ExcessBucketAuditGap = {
  key: string;
  fromIso: string;
  toIso: string;
  seconds: number;
  /**
   * Aporte del gap al total del período: remanente `net − tope` para los
   * intra (`netted: true`) o el G completo para los huecos entre tareas.
   */
  excessSeconds: number;
  justified: boolean;
  /**
   * Origen del cortito: "self" = pausa DENTRO de una tarea (remanente intra),
   * "gap" = hueco/espera ENTRE tareas. Ausente = mapa legacy sin origen.
   */
  kind?: "self" | "gap";
  /**
   * true = el aporte es el remanente `net − M`: el tope de tarea YA está
   * descontado. Ausente = aporte = tramo completo (el tope NO se descuenta;
   * es solo el piso de clasificación).
   */
  netted?: boolean;
  /**
   * Tope de tarea (M) en segundos, presente SOLO cuando fue descontado
   * (remanente intra): el badge "En tarea" lo muestra en minutos en el hover.
   */
  topeSeconds?: number;
  /**
   * true = empieza fuera de 09:15–13:00 / 14:00–17:00: cuenta en las libres
   * del header con su aporte completo (modelo 2026-09-30) pero aporta 0 a todo
   * bucket. Opcional por compatibilidad con mapas armados a mano en tests
   * (ausente = dentro de período).
   */
  outsidePeriod?: boolean;
};

/**
 * Agrupa los gaps de exceso de UNA timeline por bucket (fecha + período)
 * (pura, testeable): misma clasificación y período que `excessAuditGroups` en
 * `seguimiento-view.tsx` (no recalcular con otra lógica). La clave es
 * `excessBucketFormKey(artDate, period)` — el consumidor la mira con la misma
 * clave del bucket de `result.data.excess`; orden cronológico por bucket.
 * Los gaps que empiezan fuera de ambos períodos viajan bajo
 * `excessOutsidePeriodKey(artDate)` con `outsidePeriod: true` (cuentan en
 * libres, suman a ningún bucket).
 *
 * FILTRO DE FILAS CON APORTE 0 (2026-09-24, desplegable limpio): igual que
 * `excessAuditGroups`, los aportes que redondean a "0 min" en display
 * (`bacheMinutes(excessSeconds) <= 0`) no se listan. El total en minutos no
 * cambia (sumaban 0), la lista queda limpia.
 */
/**
 * Piezas de audit servidas por el server (una por tramo) listas para agrupar
 * con `groupTimelineGapsByExcessBucket`. Es la vía AUTORITATIVA cuando la
 * superficie no tiene timeline cargada (o su fetch falló): mismas piezas con
 * las que el server armó los buckets.
 */
export type AuditPieceInput = {
  date: string
  fromIso: string
  toIso: string
  seconds: number
  kind: "self" | "gap"
  alreadyNetted?: boolean
  /**
   * Inicio del remanente para asignar el período (el remanente puede empezar
   * después del inicio de la tarea). Solo intra; la ventana visible sigue
   * siendo `fromIso`/`toIso`.
   */
  periodFromIso?: string
  parentNetSeconds?: number
  justified?: boolean
}

/**
 * Agrupa piezas del server por bucket (multi-fecha): cada fecha se agrupa con
 * la MISMA función de la timeline, así las dos vías no pueden divergir.
 */
export function auditPiecesByBucket(
  pieces: readonly AuditPieceInput[],
  toleranceSeconds: number,
): Map<string, ExcessBucketAuditGap[]> {
  const byDate = new Map<string, AuditPieceInput[]>()
  for (const piece of pieces) {
    const list = byDate.get(piece.date) ?? []
    list.push(piece)
    byDate.set(piece.date, list)
  }
  const merged = new Map<string, ExcessBucketAuditGap[]>()
  for (const [date, list] of byDate) {
    for (const [key, gaps] of groupTimelineGapsByExcessBucket(list, date, toleranceSeconds)) {
      merged.set(key, gaps)
    }
  }
  return merged
}

export function groupTimelineGapsByExcessBucket(
  gaps: ReadonlyArray<{
    fromIso: string;
    toIso: string;
    seconds: number;
    coveredBySwitch?: boolean | null;
    coveredByInitiative?: readonly string[] | null;
    justified?: boolean | null;
    /**
     * Neto post-pausas del hueco padre (ver `DayTimelineGap.parentNetSeconds`):
     * tramo sub-10-min de un padre bache (≥ 10 min) no lista (gate R4.3,
     * misma regla que los buckets del server). Ausente = tramo único.
     */
    parentNetSeconds?: number | null;
    /**
     * El remanente intra (`net − M` de una fila de planilla) llega con M YA
     * restado: la fila se clasifica con piso 0 (un cortito de 138 s con M=180
     * sí aporta y se lista) y el gate por hueco padre no aplica (su neto ES el
     * remanente). Mismo flag que `countCountedPauses` y el header de planilla.
     */
    alreadyNetted?: boolean | null;
    /** Origen del cortito ("self" = en tarea, "gap" = entre tareas). */
    kind?: "self" | "gap" | null;
    /**
     * Inicio del remanente para asignar el período (solo intra): el remanente
     * puede empezar después del inicio de la tarea. La ventana visible sigue
     * siendo `fromIso`/`toIso`.
     */
    periodFromIso?: string | null;
  }>,
  artDate: string,
  toleranceSeconds: number,
): Map<string, ExcessBucketAuditGap[]> {
  const byKey = new Map<string, ExcessBucketAuditGap[]>();
  for (const gap of gaps) {
    if (!gap || (gap.coveredByInitiative?.length ?? 0) > 0 || gap.coveredBySwitch === true) continue;
    const netted = gap.alreadyNetted === true;
    // El piso M se evalúa sobre el hueco PADRE (`parentNetSeconds`), no sobre
    // cada tramo: un hueco cortito (M < G < 600) aporta sus tramos COMPLETOS,
    // aunque alguno quede por debajo de M por haberlo partido una reunión o el
    // almuerzo. Mismo criterio que `cortitoRangesOfGap` (fuente de los buckets):
    // sin esto, el bucket mostraba minutos y la lista de cortitos quedaba vacía.
    const gateSeconds = gap.parentNetSeconds ?? gap.seconds;
    if (!netted && gateSeconds >= BACHE_MIN_SECONDS) continue;
    const qualifies = netted
      ? gap.seconds > 0
      : excessContributionSeconds(gateSeconds, toleranceSeconds) > 0;
    if (!qualifies) continue;
    const contribution = Math.max(0, gap.seconds);
    if (bacheMinutes(contribution) <= 0) continue;
    const startMs = new Date(gap.periodFromIso ?? gap.fromIso).getTime();
    if (!Number.isFinite(startMs)) continue;
    const period = excessPeriodOfSecondsOfDay(msToArtDaySeconds(startMs));
    const key = period ? excessBucketFormKey(artDate, period) : excessOutsidePeriodKey(artDate);
    const list = byKey.get(key) ?? [];
    list.push({
      key: `${artDate}|${period ?? "fuera-de-periodo"}|${gap.fromIso}|${gap.toIso}`,
      fromIso: gap.fromIso,
      toIso: gap.toIso,
      seconds: gap.seconds,
      excessSeconds: contribution,
      justified: gap.justified === true,
      outsidePeriod: period === null,
      ...(gap.kind === "self" || gap.kind === "gap" ? { kind: gap.kind } : null),
      ...(netted
        ? {
            netted: true,
            ...(Number.isFinite(toleranceSeconds) ? { topeSeconds: Math.max(0, Math.round(toleranceSeconds)) } : null),
          }
        : null),
    });
    byKey.set(key, list);
  }
  for (const list of byKey.values()) {
    list.sort((a, b) => (a.fromIso < b.fromIso ? -1 : a.fromIso > b.fromIso ? 1 : 0));
  }
  return byKey;
}

/**
 * "YYYY-MM-DD HH:MM[:SS]" (wall-clock ART de planilla) → ISO UTC real de ese
 * instante. Sin esto, `new Date(stamp)` de un stamp de planilla se
 * interpretaría en la zona del runtime y el período del exceso saldría
 * corrido. Fallback null (stamp ilegible): el caller lo descarta.
 */
export function sheetStampToArtIso(stamp: string): string | null {
  const m = stamp.trim().match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
  if (!m) return null;
  const ms = Date.UTC(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4]) + 3, // ART = UTC−3 fijo (sin DST)
    Number(m[5]),
    m[6] !== undefined ? Number(m[6]) : 0,
  );
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/**
 * Agrupa los gaps YA cargados de la planilla (`TaskGapDetail`: stamp ART sin
 * zona + `coveredBy`) por bucket + fuera de período. Misma clasificación que
 * `groupTimelineGapsByExcessBucket` (una sola implementación del recorte): el
 * diálogo de planilla puede así rendir el desplegable Y la sección "fuera de
 * período" sin timeline completa ni queries nuevas. Ausente un stamp legible
 * por gap → el gap se descarta (no rompe el resto).
 */
export function groupSheetGapsByExcessBucket(
  details: ReadonlyArray<{
    from: string;
    to: string;
    seconds: number;
    coveredBy?: readonly string[] | null;
    /** Origen opcional del cortito (los llamadores con intra lo pasan). */
    kind?: "self" | "gap" | null;
    /** true = remanente intra con el tope ya descontado. */
    netted?: boolean;
  }>,
  artDate: string,
  toleranceSeconds: number,
): Map<string, ExcessBucketAuditGap[]> {
  const input: Array<{
    fromIso: string;
    toIso: string;
    seconds: number;
    coveredByInitiative?: readonly string[] | null;
    kind?: "self" | "gap" | null;
    netted?: boolean;
  }> = [];
  for (const detail of details) {
    const fromIso = sheetStampToArtIso(detail.from);
    const toIso = sheetStampToArtIso(detail.to);
    if (!fromIso || !toIso) continue;
    input.push({
      fromIso,
      toIso,
      seconds: detail.seconds,
      coveredByInitiative: detail.coveredBy ?? null,
      ...(detail.kind === "self" || detail.kind === "gap" ? { kind: detail.kind } : null),
      ...(detail.netted ? { netted: true } : null),
    });
  }
  return groupTimelineGapsByExcessBucket(input, artDate, toleranceSeconds);
}

/**
 * Bloque interactivo del exceso por período, COMPARTIDO por el diálogo del PM
 * (`detail-dialogs.tsx`) y el de miembro (`member-dialog.tsx`) — una sola
 * implementación de la UI y del flujo (D7). Reusa el mismo camino que las
 * ventanas: `createGapJustificationAction` con `anchorKind='excess'` (ancla por
 * fecha + período, columnas propias 083), slider + motivo/link, inmutabilidad y
 * anular por id. El server revalida permisos (`canJustify`/`canVoid`) y capea
 * con el clamp O2 (`min(wall, bucket)`), así el pendiente nunca queda negativo.
 *
 * Datos: `result.data.excess` ya fetcheado por el diálogo (0 queries nuevas).
 * `readOnly` es el gate visual del PM; la autoridad real sigue en el server.
 * Recibe SOLO lo que necesita para pintar el bucket y un `onChanged` que
 * refresca ese MISMO fetch (sin volver a consultar).
 */
export function ExcessJustifyList({
  excess,
  anchor,
  onChanged,
  readOnly = false,
  showDate = true,
  auditByBucket,
  outsidePeriod,
  reconcile,
}: {
  excess: readonly BacheExcessWindow[];
  anchor: ExcessJustifyAnchor;
  /** Refresca el fetch vigente del diálogo (badges + buckets + switches). */
  onChanged: () => void | Promise<void>;
  /** Gate visual del PM (el server revalida `canJustify`/`canVoid`). */
  readOnly?: boolean;
  /** El diálogo de miembro muestra un solo día: oculta la columna de fecha. */
  showDate?: boolean;
  /**
   * Cortitos por bucket para auditar (usuario/día/período), ya agrupados con
   * `groupTimelineGapsByExcessBucket` desde la timeline cargada (0 queries).
   * La sección "fuera de período" sale de este MISMO mapa (clave sufijo).
   * Ausente = sin desplegable de bucket.
   */
  auditByBucket?: ReadonlyMap<string, readonly ExcessBucketAuditGap[]>;
  /**
   * Filas "fuera de período" first-class (fix R5): permite que un caller sin
   * timeline pero con los gaps YA cargados (p. ej. planilla) las rinda sin
   * construir un mapa completo. Se MERGEAN con las del `auditByBucket` (dedupe
   * por `key`), así ningún camino puede perder el término del header.
   */
  outsidePeriod?: readonly ExcessBucketAuditGap[];
  /**
   * Footer de cierre: los términos del header (bruto justificado + pendiente,
   * por categoría) para mostrar la cuenta completa ("Total … libres ·
   * justificados · pendientes" + una línea de detalle). Garantiza que el modal
   * no oculte minutos que el header cuenta y que el total cierre con él
   * (invariante header == Σ secciones). Sin él no se pinta el footer.
   */
  reconcile?: ExcessJustifyReconcile;
}) {
  // Un solo form abierto por vez (misma semántica que el diálogo del PM).
  const [openKey, setOpenKey] = useState<string | null>(null);
  // Gaps de exceso fuera de período (fix header-vs-modal 2026-09-24): viajan
  // en el MISMO mapa bajo `excessOutsidePeriodKey` (los pone
  // `groupTimelineGapsByExcessBucket`, 0 queries nuevas) y se renderizan en
  // sección propia NO interactiva — cuentan en las libres del header pero no
  // alimentan ningún bucket, así que no se justifican por acá. El prop
  // `outsidePeriod` (fix R5) permite lo MISMO a callers sin timeline: se
  // mergea por `key`.
  const outsidePeriodGaps: readonly ExcessBucketAuditGap[] = (() => {
    const byKey = new Map<string, ExcessBucketAuditGap>();
    for (const gap of collectOutsidePeriodGaps(auditByBucket)) byKey.set(gap.key, gap);
    for (const gap of outsidePeriod ?? []) byKey.set(gap.key, gap);
    return [...byKey.values()].sort((a, b) => (a.fromIso < b.fromIso ? -1 : a.fromIso > b.fromIso ? 1 : 0));
  })();
  // Total neto de la sección (regla exacta: Σ aportes, tolerancia nunca suma):
  // es el tercer término del header ("N fuera de período"), así el modal
  // rearma el pendiente sin cuentas a mano.
  const outsidePeriodSeconds = outsidePeriodGaps.reduce((sum, gap) => sum + Math.max(0, gap.excessSeconds), 0);
  // Footer de cierre (fix R5): cuenta COMPLETA del día. El total de libres es
  // la suma de los brutos (justificado + pendiente) de cada categoría, así
  // cierra con el header exactamente y el usuario ve el bruto, lo justificado
  // y el pendiente sin sumar a mano. La matemática vive en
  // `reconcileFooterTotals` (pura); el render NO re-suma.
  const reconcileTotals = reconcile ? reconcileFooterTotals(reconcile) : null;
  if (excess.length === 0 && outsidePeriodGaps.length === 0 && !reconcileTotals) return null;
  return (
    <section aria-label="Exceso por período" className="space-y-2">
      {excess.length > 0 ? (
        <>
          <h3
            title={EXCESS_TIP}
            className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400"
          >
            Exceso por período ({excess.length})
          </h3>
          <ul className="space-y-2">
            {excess.map((bucket) => {
              const key = excessBucketFormKey(bucket.date, bucket.period);
              return (
                <ExcessBucketRow
                  key={key}
                  bucket={bucket}
                  anchor={anchor}
                  onChanged={onChanged}
                  readOnly={readOnly}
                  showDate={showDate}
                  auditGaps={auditByBucket?.get(key) ?? []}
                  formOpen={openKey === key}
                  onOpenForm={() => setOpenKey(key)}
                  onCloseForm={() => setOpenKey((current) => (current === key ? null : current))}
                />
              );
            })}
          </ul>
        </>
      ) : null}
      {outsidePeriodGaps.length > 0 ? (
        <section
          aria-label="Exceso fuera de período"
          title="Cuentan en las libres del header; no aportan a ningún bucket por empezar fuera de 09:15–13:00 / 14:00–17:00"
          className="mt-3 rounded-lg border border-foreground/10 bg-muted/30 px-3 py-2"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Exceso fuera de período ({outsidePeriodGaps.length})
            </p>
            <span className="text-[10px] tracking-wide text-muted-foreground/70 uppercase">
              no suma a buckets
            </span>
          </div>
          <div className="mt-1 border-l border-foreground/10 pl-3">
            <p className="flex items-baseline justify-between gap-3 text-[10px] tracking-wide text-muted-foreground/70 uppercase">
              <span>Horario</span>
              <span title="Minutos que este tramo aporta a las libres del día">
                Aporte
              </span>
            </p>
            <ul className="mt-1 space-y-0.5">
              {outsidePeriodGaps.map((gap) => (
                <CortitoRow key={gap.key} gap={gap} scope="fuera" />
              ))}
            </ul>
          </div>
          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
            Total fuera de período:{" "}
            <span className="font-medium text-foreground">
              {formatBacheMinutes(outsidePeriodSeconds)} · {formatSecondsExact(outsidePeriodSeconds)}
            </span>
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground/80">
            Cuentan en las libres del header; no aportan a ningún bucket por empezar fuera de 09:15–13:00 /
            14:00–17:00.
          </p>
        </section>
      ) : null}
      {reconcileTotals ? (
        <footer
          aria-label="Resumen del día"
          title="Cierre de la cuenta: el total de libres del header = baches (justificados + pendientes) + exceso (justificado + pendiente) + fuera de período. Justificados + pendientes = total."
          className="mt-1.5 space-y-2 rounded-lg border border-foreground/10 bg-muted/30 px-3 py-2.5 text-xs tabular-nums text-muted-foreground"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <p className="text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
              Resumen del día
            </p>
            <span className="text-[10px] tracking-wide text-muted-foreground/70 uppercase">
              cierra con el header
            </span>
          </div>
          {/* Comparación visual de una línea: el reparto del total entre lo ya
              justificado y lo que sigue pendiente. No es un chart — es la misma
              cuenta del texto de abajo, repartida en dos tramos proporcionales
              para que el ojo compare sin leer. El texto con las cifras sigue
              debajo (y en el nombre accesible), así la lectura nunca depende
              solo del color. */}
          <ul className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <li className="flex items-center gap-1.5 text-[11px]">
              <span className="size-2 shrink-0 rounded-full bg-blue-500/60 dark:bg-blue-400/60" aria-hidden />
              <span>Justificado</span>
              <span className="font-medium text-foreground">
                {formatBacheMinutes(reconcileTotals.justifiedSeconds)}
              </span>
            </li>
            <li className="flex items-center gap-1.5 text-[11px]">
              <span
                className="size-2 shrink-0 rounded-full bg-amber-500/70 dark:bg-amber-400/70"
                aria-hidden
              />
              <span>Pendiente</span>
              <span className="font-medium text-foreground">
                {formatBacheMinutes(reconcileTotals.pendingSeconds)}
              </span>
            </li>
            <li className="flex items-center gap-1.5 text-[11px]">
              <span className="size-2 shrink-0 rounded-full bg-muted-foreground/40" aria-hidden />
              <span>Libre total</span>
              <span className="font-medium text-foreground">
                {formatBacheMinutes(reconcileTotals.libresSeconds)}
              </span>
            </li>
          </ul>
          <div
            role="img"
            aria-label={`Reparto de ${formatBacheMinutes(reconcileTotals.libresSeconds)} libres: ${formatBacheMinutes(reconcileTotals.justifiedSeconds)} justificados y ${formatBacheMinutes(reconcileTotals.pendingSeconds)} pendientes`}
            className="flex h-1.5 w-full gap-px overflow-hidden rounded-full bg-muted"
            title={`Libre ${formatBacheMinutes(reconcileTotals.libresSeconds)} · justificado ${formatBacheMinutes(reconcileTotals.justifiedSeconds)} · pendiente ${formatBacheMinutes(reconcileTotals.pendingSeconds)}`}
          >
            {reconcileTotals.justifiedSeconds > 0 ? (
              <span
                className="h-full rounded-full bg-blue-500/60 dark:bg-blue-400/60"
                style={{
                  width: `${(reconcileTotals.justifiedSeconds / reconcileTotals.libresSeconds) * 100}%`,
                }}
              />
            ) : null}
            {reconcileTotals.pendingSeconds > 0 ? (
              <span
                className="h-full rounded-full bg-amber-500/70 dark:bg-amber-400/70"
                style={{
                  width: `${(reconcileTotals.pendingSeconds / reconcileTotals.libresSeconds) * 100}%`,
                }}
              />
            ) : null}
          </div>
          <p>
            Total{" "}
            <span className="font-semibold text-foreground">
              {formatBacheMinutes(reconcileTotals.libresSeconds)}
            </span>{" "}
            libres
            {" · "}
            <span className="font-medium text-foreground">
              {formatBacheMinutes(reconcileTotals.justifiedSeconds)}
            </span>{" "}
            justificados
            {" · "}
            <span className="font-medium text-foreground">
              {formatBacheMinutes(reconcileTotals.pendingSeconds)}
            </span>{" "}
            pendientes
          </p>
        </footer>
      ) : null}
    </section>
  );
}

/**
 * Fila del desplegable "Ver cortitos" (bucket) y de la sección fuera de
 * período: badge de ORIGEN por fila (En tarea / Entre tareas) + horario +
 * minutos alineados a la derecha. El hover del badge explica el caso — con el
 * tope de tarea EN MINUTOS cuando fue descontado (remanente intra); en los
 * huecos entre tareas NO se menciona descuento (aportan el tramo completo).
 * El tooltip de la fila conserva el prefijo "Aporte N".
 */
function CortitoRow({ gap, scope }: { gap: ExcessBucketAuditGap; scope: "bucket" | "fuera" }) {
  const origin = gap.kind === "self" || gap.kind === "gap" ? bacheOriginOfKind(gap.kind) : null;
  const netted = gap.netted === true;
  const aporte = formatBacheMinutes(gap.excessSeconds);
  // Tope de tarea en minutos SOLO si fue descontado (remanente intra): los
  // huecos entre tareas no descuentan nada y no lo muestran.
  const topeLabel =
    netted && typeof gap.topeSeconds === "number" && Number.isFinite(gap.topeSeconds)
      ? formatBacheMinutes(gap.topeSeconds)
      : null;
  const capText = netted
    ? topeLabel
      ? `se descuenta el tope de tarea (${topeLabel}) y el aporte ya es el remanente`
      : "se descuenta el tope de tarea y el aporte ya es el remanente"
    : origin
      ? "aporta el tramo completo"
      : "G completo; la tolerancia NO se resta";
  const badgeTip =
    origin === "en-tarea"
      ? `Pausa dentro de una tarea abierta. Se descuenta el tope de tarea${topeLabel ? ` (${topeLabel})` : ""}: el aporte ya lo tiene restado.`
      : origin === "entre-tareas"
        ? "Espera entre una tarea y la siguiente: aporta el tramo completo."
        : undefined;
  return (
    <li
      aria-label={`Cortito ${origin ? `${BACHE_ORIGIN_LABEL[origin]} ` : ""}${formatArgTime(gap.fromIso)} → ${formatArgTime(gap.toIso)}, aporta ${aporte} ${scope === "fuera" ? "a las libres del día" : "al período"}`}
      className="flex items-center gap-2 rounded-md px-1 py-0.5 text-xs tabular-nums text-muted-foreground transition-colors hover:bg-foreground/[0.04]"
      title={`Aporte ${aporte} · ${capText}${scope === "fuera" ? "; no suma a ningún bucket" : ""}`}
    >
      {origin ? (
        <span
          title={badgeTip}
          className="shrink-0 rounded-full bg-muted px-1.5 py-px text-[10px] font-medium text-muted-foreground"
        >
          {BACHE_ORIGIN_LABEL[origin]}
        </span>
      ) : null}
      <span className="shrink-0">
        {formatArgTime(gap.fromIso)} → {formatArgTime(gap.toIso)}
      </span>
      {gap.justified ? (
        <span className="shrink-0 text-blue-600 dark:text-blue-400">· justificado</span>
      ) : null}
      <span className="ml-auto w-11 shrink-0 text-right font-medium text-foreground">{aporte}</span>
    </li>
  );
}

function ExcessBucketRow({
  bucket,
  anchor,
  onChanged,
  readOnly,
  showDate,
  auditGaps = [],
  formOpen,
  onOpenForm,
  onCloseForm,
}: {
  bucket: BacheExcessWindow;
  anchor: ExcessJustifyAnchor;
  onChanged: () => void | Promise<void>;
  readOnly: boolean;
  showDate: boolean;
  /** Cortitos del bucket (horario, duración, justificada) para auditar. */
  auditGaps?: readonly ExcessBucketAuditGap[];
  formOpen: boolean;
  onOpenForm: () => void;
  onCloseForm: () => void;
}) {
  const [voidPending, setVoidPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const total = bacheMinutes(bucket.seconds);
  const isPartial = bucket.justifiedMinutes > 0 && bucket.pendingMinutes > 0;
  const canAct = !readOnly && bucket.canJustify;
  // Estado del período en UNA palabra (scan rápido de la lista): reemplaza al
  // `42′` suelto que duplicaba el total ya visible en la línea de la cuenta.
  // Nunca decide nada: la acción la sigue gobernando `canJustify`/`canVoid`.
  const status: { label: string; title: string; className: string } =
    bucket.pendingMinutes <= 0
      ? {
          label: "Justificado",
          title: `${total}′ justificados · sin resto pendiente`,
          className: "bg-blue-500/10 text-blue-600 dark:text-blue-400",
        }
      : isPartial
        ? {
            label: `Parcial ${bucket.justifiedMinutes}/${total}′`,
            title: `${bucket.justifiedMinutes}′ de ${total}′ justificados · ${bucket.pendingMinutes}′ pendientes`,
            className: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
          }
        : {
            label: "Pendiente",
            title: `${total}′ de exceso sin justificar`,
            className: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
          };
  // Cinturón anti-filas "0 min" (2026-09-24): el agrupador ya excluye los
  // aportes que redondean a 0, pero un mapa viejo o armado a mano podría
  // traerlos — el render los filtra igual (misma regla, un solo lugar).
  // El conteo del header ("· N gaps" / "Ver cortitos (N)") sale de esta
  // misma lista, así que cuenta SOLO las filas listadas.
  const visibleAuditGaps = auditGaps.filter((gap) => bacheMinutes(gap.excessSeconds) > 0);

  async function handleVoid(justificationId: string) {
    setVoidPending(justificationId);
    setError(null);
    const result = await voidGapJustificationAction(justificationId);
    setVoidPending(null);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    onCloseForm();
    await onChanged();
  }

  return (
    <li
      className={`rounded-lg border px-3 py-2.5 ${
        bucket.pendingMinutes <= 0 ? "border-blue-500/20 bg-blue-500/5" : "border-amber-500/20 bg-amber-500/5"
      }`}
    >
      {/* Encabezado: período + conteo a la izquierda, estado a la derecha (el
          badge ya no flota sobre todo el bloque). */}
      <div className="flex items-start justify-between gap-2">
        {showDate ? (
          <span className="shrink-0 pt-0.5 text-[10px] leading-5 tabular-nums text-muted-foreground/70">
            {bucket.date}
          </span>
        ) : null}
        <p className="min-w-0 flex-1 text-sm font-medium tabular-nums text-foreground">
          {EXCESS_PERIOD_LABEL[bucket.period]}
          {visibleAuditGaps.length > 0 ? (
            <span className="font-normal text-muted-foreground">
              {" "}
              · {visibleAuditGaps.length} {visibleAuditGaps.length === 1 ? "gap" : "gaps"}
            </span>
          ) : null}
        </p>
        <span
          title={status.title}
          aria-label={status.title}
          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-medium tabular-nums ${status.className}`}
        >
          {status.label}
        </span>
      </div>
      {/* Cifra ("cuánto") y reparto ("justificados vs pendientes") en UNA línea:
          la cifra manda a la izquierda y el reparto la acompaña a la derecha,
          sin repetir el total (el número grande YA es el total del período). */}
      <div className="mt-1.5 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <p className="flex items-baseline gap-1.5">
          <span className="text-xl leading-none font-semibold tabular-nums text-foreground">
            {formatBacheMinutes(bucket.seconds)}
          </span>
          <span className="text-[11px] tracking-wide text-muted-foreground/80 uppercase">de exceso</span>
        </p>
        <p className="text-[11px] leading-4 tabular-nums text-muted-foreground/80">
          <span className="font-medium text-foreground/90">
            {bucket.justifiedMinutes} justificados · {bucket.pendingMinutes} pendientes
          </span>
        </p>
      </div>
      {visibleAuditGaps.length > 0 ? (
        <details className="group mt-2">
          {/* Navegación, no acción: sin borde y en tamaño de nota, para que no
              pese igual que el botón de justificar el período. */}
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-md px-1 py-0.5 text-[11px] text-muted-foreground tabular-nums transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none">
            <ChevronDownIcon
              className="size-3.5 shrink-0 transition-transform group-open:rotate-180"
              aria-hidden
            />
            <span>
              Ver cortitos ({visibleAuditGaps.length})
            </span>
          </summary>
          <div className="mt-1 border-l border-foreground/10 pl-3">
            <p className="flex items-baseline justify-between gap-3 text-[10px] tracking-wide text-muted-foreground/70 uppercase">
              <span>Horario</span>
              <span title="Minutos que este tramo aporta al período. En tarea = remanente neto − tope (el tope YA está descontado). Entre tareas = tramo completo (el tope NO se descuenta; es solo el piso de clasificación).">
                Aporte
              </span>
            </p>
            <ul className="mt-1 space-y-0.5">
              {visibleAuditGaps.map((gap) => (
                <CortitoRow key={gap.key} gap={gap} scope="bucket" />
              ))}
            </ul>
          </div>
        </details>
      ) : null}
      {bucket.justifications.length > 0 ? (
        <ul className="mt-1.5 space-y-1.5">
          {bucket.justifications.map((item) => (
            <li key={item.id} className="rounded-lg border border-blue-500/20 bg-blue-500/5 px-2.5 py-1.5">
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
                {!readOnly && bucket.canVoid ? (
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
      {error ? <p className="mt-1 text-xs text-destructive">{error}</p> : null}
      {canAct && !formOpen ? (
        <div className="mt-2 flex justify-end">
          {/* Alcance DEL PERÍODO: `outline` para que la acción del período pese
              menos que el `Justificar bache` de la ventana, que es la decisión
              más fina (una sola ventana). El verbo va fuerte y el alcance en
              muted: se lee "Justificar pendientes" de un vistazo. */}
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={onOpenForm}
          >
            {isPartial ? (
              `Justificar restante (${bucket.pendingMinutes}′)`
            ) : (
              <>
                Justificar<span className="font-normal text-muted-foreground"> pendientes</span>
              </>
            )}
          </Button>
        </div>
      ) : null}
      {canAct && formOpen ? (
        <ExcessJustifyForm
          bucket={bucket}
          anchor={anchor}
          onCancel={onCloseForm}
          onJustified={async () => {
            onCloseForm();
            await onChanged();
          }}
        />
      ) : null}
    </li>
  );
}

/**
 * Form de justificación del exceso: mismo slider + motivo/link + reglas que el
 * form del PM (se movió VERBATIM del bloque inline para compartirlo). Se monta
 * solo mientras está abierto, así cerrarlo resetea el campo sin efectos.
 */
function ExcessJustifyForm({
  bucket,
  anchor,
  onCancel,
  onJustified,
}: {
  bucket: BacheExcessWindow;
  anchor: ExcessJustifyAnchor;
  onCancel: () => void;
  onJustified: () => void | Promise<void>;
}) {
  const key = excessBucketFormKey(bucket.date, bucket.period);
  const total = bacheMinutes(bucket.seconds);
  const pending = bucket.pendingMinutes;
  const [selMinutes, setSelMinutes] = useState<number>(defaultExcessJustifyMinutes(bucket));
  const [motive, setMotive] = useState("");
  const [link, setLink] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const sel = Math.min(Math.max(1, selMinutes), Math.max(1, pending));

  async function submit() {
    if (!motive.trim()) {
      setError("El motivo no puede estar vacío.");
      return;
    }
    const minutes = Math.min(Math.max(1, selMinutes), Math.max(1, pending));
    setSubmitting(true);
    setError(null);
    const result = await createGapJustificationAction({
      taskId: anchor.taskId,
      memberId: anchor.memberId,
      personId: anchor.personId ?? null,
      gapDate: bucket.date,
      minutes,
      motive: motive.trim(),
      link: link.trim() ? link.trim() : null,
      anchorKind: "excess",
      excessPeriod: bucket.period,
    });
    setSubmitting(false);
    if (!result.ok) {
      setError(result.error);
      return;
    }
    await onJustified();
  }

  return (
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
            {...minutesSliderProps(selMinutes, pending, setSelMinutes)}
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
          value={motive}
          onChange={(event) => setMotive(event.target.value)}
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
          value={link}
          onChange={(event) => setLink(event.target.value)}
          placeholder="https://…"
          inputMode="url"
          className="h-8 text-sm"
        />
      </div>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" size="sm" disabled={submitting} onClick={onCancel}>
          Cancelar
        </Button>
        <Button type="button" size="sm" disabled={submitting} onClick={submit}>
          {submitting ? "Enviando…" : "Enviar"}
        </Button>
      </div>
    </div>
  );
}
