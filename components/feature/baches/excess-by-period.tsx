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
  bacheMinutes,
  excessContributionSeconds,
  EXCESS_PERIOD_LABEL,
  excessPeriodOfSecondsOfDay,
  formatBacheMinutes,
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

/** Tooltip canónico del exceso (compartido por render-only e interactivo). */
const EXCESS_TIP =
  "Exceso: huecos menores a 10 min por encima del máximo tolerable, acumulados por período (tope 1 h). Suma al total; el neto descuenta lo justificado.";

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
 * encima del máximo tolerable, acumuladas por período (tope 1 h) y ya
 * capeadas. Suma al total; el neto de la tarea/persona descuenta lo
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
    <div
      title={EXCESS_TIP}
      className="mt-1.5 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2"
    >
      <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
        Exceso por período
      </p>
      <ul className="mt-1 space-y-0.5">
        {excess.map((bucket) => (
          <li
            key={bucket.period}
            className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
          >
            <span>{EXCESS_PERIOD_LABEL[bucket.period]}</span>
            <span className="font-medium text-foreground">
              {formatBacheMinutes(bucket.seconds)} · {bucket.seconds} s
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-1 text-[11px] text-muted-foreground/80">
        Huecos &lt;10 min por encima del máximo tolerable; suman al total y el neto
        descuenta lo justificado.
      </p>
    </div>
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
  /** Exceso neto PENDIENTE (Σ pieza − tol. − justificado). */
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
 * Detalle de una categoría del footer: `"45 min"` o, con justificado,
 * `"45 min (25 justificados + 20 pendientes)"`. Una sola línea por categoría,
 * legible en dark mode y mobile.
 */
function reconcileCategoryDetail(totalSeconds: number, justifiedSeconds: number, pendingSeconds: number): string {
  const total = formatBacheMinutes(totalSeconds);
  if (justifiedSeconds <= 0) return total;
  return `${total} (${formatBacheMinutes(justifiedSeconds)} justificados + ${formatBacheMinutes(pendingSeconds)} pendientes)`;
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
 * (`bacheMinutes`, round — ej. 20 s de aporte se lee "3 min − 3 min tol. =
 * 0 min"). Esas filas no aportan nada visible y ensucian el audit, así que
 * se excluyen (`bacheMinutes(excessSeconds) <= 0` → fuera). El total en
 * minutos no cambia (sumaban 0 min), solo la lista queda limpia. Los gaps
 * que empiezan fuera de ambos períodos viajan bajo
 * `excessOutsidePeriodKey(artDate)` con `outsidePeriod: true` (cuentan en
 * libres, suman a ningún bucket) en sección propia.
 */
export type ExcessBucketAuditGap = {
  key: string;
  fromIso: string;
  toIso: string;
  seconds: number;
  /** Aporte del gap al total del período (seconds − tolerancia, en segundos). */
  excessSeconds: number;
  justified: boolean;
  /**
   * true = empieza fuera de 09:15–13:00 / 14:00–17:00: cuenta en las libres
   * del header en NETO (`excessSeconds = seconds − tolerancia`, regla exacta
   * 2026-09-24) pero aporta 0 a todo bucket. Opcional por compatibilidad con
   * mapas armados a mano en tests (ausente = dentro de período).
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
 * (`bacheMinutes(excessSeconds) <= 0` — ej. "3 min − 3 min tol. = 0 min") no
 * se listan. El total en minutos no cambia (sumaban 0), la lista queda limpia.
 */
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
  }>,
  artDate: string,
  toleranceSeconds: number,
): Map<string, ExcessBucketAuditGap[]> {
  const byKey = new Map<string, ExcessBucketAuditGap[]>();
  for (const gap of gaps) {
    if (!gap || (gap.coveredByInitiative?.length ?? 0) > 0 || gap.coveredBySwitch === true) continue;
    if ((gap.parentNetSeconds ?? gap.seconds) >= BACHE_MIN_SECONDS) continue;
    const contribution = excessContributionSeconds(gap.seconds, toleranceSeconds);
    if (contribution <= 0) continue;
    if (bacheMinutes(contribution) <= 0) continue;
    const startMs = new Date(gap.fromIso).getTime();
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
  }>,
  artDate: string,
  toleranceSeconds: number,
): Map<string, ExcessBucketAuditGap[]> {
  const input: Array<{
    fromIso: string;
    toIso: string;
    seconds: number;
    coveredByInitiative?: readonly string[] | null;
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
    <div className="space-y-1">
      {excess.length > 0 ? (
        <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
          Exceso por período ({excess.length})
        </p>
      ) : null}
      <ul className="divide-y divide-foreground/5">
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
      {outsidePeriodGaps.length > 0 ? (
        <div
          title="Cuentan en las libres del header; no aportan a ningún bucket por empezar fuera de 09:15–13:00 / 14:00–17:00"
          className="mt-1.5 rounded-lg border border-amber-500/20 bg-amber-500/5 px-3 py-2"
        >
          <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
            Exceso fuera de período ({outsidePeriodGaps.length})
          </p>
          <ul className="mt-1 space-y-0.5">
            {outsidePeriodGaps.map((gap) => (
              <li
                key={gap.key}
                className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
                title={`${formatBacheMinutes(gap.seconds)} − ${formatBacheMinutes(gap.seconds - gap.excessSeconds)} tolerancia = ${formatBacheMinutes(gap.excessSeconds)} (no suma a ningún bucket)`}
              >
                <span className="min-w-0 truncate">
                  {formatArgTime(gap.fromIso)} → {formatArgTime(gap.toIso)}
                  {gap.justified ? " · justificado" : ""}
                  {" · fuera de período"}
                </span>
                {/* Regla exacta 2026-09-24: la fila muestra el NETO (el aporte),
                    igual que el término "fuera de período" del header — la
                    tolerancia nunca suma. El bruto y el descuento viven en el
                    tooltip. */}
                <span className="shrink-0 font-medium text-foreground">{formatBacheMinutes(gap.excessSeconds)}</span>
              </li>
            ))}
          </ul>
          <p className="mt-1 text-xs text-muted-foreground tabular-nums">
            Total fuera de período:{" "}
            <span className="font-medium text-foreground">
              {formatBacheMinutes(outsidePeriodSeconds)} · {outsidePeriodSeconds} s
            </span>
          </p>
          <p className="mt-1 text-[11px] text-muted-foreground/80">
            Cuentan en las libres del header; no aportan a ningún bucket por empezar fuera de 09:15–13:00 /
            14:00–17:00.
          </p>
        </div>
      ) : null}
      {reconcileTotals ? (
        <div
          title="Cierre de la cuenta: el total de libres del header = baches (justificados + pendientes) + exceso (justificado + pendiente) + fuera de período. Justificados + pendientes = total."
          className="mt-1.5 space-y-0.5 rounded-lg border border-foreground/10 bg-muted/30 px-3 py-2 text-xs tabular-nums text-muted-foreground"
        >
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
          <p className="text-[11px]">
            Baches{" "}
            {reconcileCategoryDetail(
              reconcileTotals.bacheTotalSeconds,
              reconcileTotals.bacheJustifiedSeconds,
              reconcileTotals.bachePendingSeconds,
            )}
            {" · "}Exceso{" "}
            {reconcileCategoryDetail(
              reconcileTotals.excessTotalSeconds,
              reconcileTotals.excessJustifiedSeconds,
              reconcileTotals.excessPendingSeconds,
            )}
            {" · "}Fuera de período {formatBacheMinutes(reconcileTotals.offPeriodSeconds)}
          </p>
        </div>
      ) : null}
    </div>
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
    <li className="py-2.5">
      <div className="flex items-center gap-3">
        {showDate ? (
          <span className="shrink-0 text-xs tabular-nums text-muted-foreground">{bucket.date}</span>
        ) : null}
        <div className="min-w-0 flex-1">
          <p className="flex flex-wrap items-center gap-1.5 text-sm font-medium tabular-nums text-foreground">
            {EXCESS_PERIOD_LABEL[bucket.period]}
            {visibleAuditGaps.length > 0 ? (
              <span className="font-normal text-muted-foreground">
                · {visibleAuditGaps.length} {visibleAuditGaps.length === 1 ? "gap" : "gaps"}
              </span>
            ) : null}
            <span
              title={EXCESS_TIP}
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
      {visibleAuditGaps.length > 0 ? (
        <details className="group mt-1.5">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 text-[11px] text-muted-foreground tabular-nums hover:text-foreground">
            <ChevronDownIcon
              className="size-3.5 shrink-0 transition-transform group-open:rotate-180"
              aria-hidden
            />
            <span>
              Ver cortitos ({visibleAuditGaps.length})
            </span>
          </summary>
          <ul className="mt-1 space-y-0.5 border-l border-amber-500/20 pl-3">
            {visibleAuditGaps.map((gap) => (
              <li
                key={gap.key}
                className="flex items-baseline justify-between gap-3 text-xs text-muted-foreground tabular-nums"
                title={`${formatBacheMinutes(gap.seconds)} − ${formatBacheMinutes(gap.seconds - gap.excessSeconds)} tolerancia = ${formatBacheMinutes(gap.excessSeconds)} de exceso`}
              >
                <span className="min-w-0 truncate">
                  {formatArgTime(gap.fromIso)} → {formatArgTime(gap.toIso)}
                  {gap.justified ? " · justificado" : ""}
                </span>
                <span className="shrink-0 font-medium text-foreground">
                  {formatBacheMinutes(gap.seconds)} − {formatBacheMinutes(gap.seconds - gap.excessSeconds)} tol. ={" "}
                  {formatBacheMinutes(gap.excessSeconds)}
                </span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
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
        <div className="mt-1.5 flex justify-end">
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-7 text-xs"
            onClick={onOpenForm}
          >
            {isPartial ? `Justificar restante (${bucket.pendingMinutes}′)` : "Justificar"}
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
