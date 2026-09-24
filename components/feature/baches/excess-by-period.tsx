"use client";

import { groupBachesByDay } from "@/components/feature/seguimiento/format";
import { EXCESS_PERIOD_LABEL, formatBacheMinutes, type ExcessPeriod } from "@/lib/domain/baches";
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
      title="Exceso: huecos menores a 10 min por encima del máximo tolerable, acumulados por período (tope 1 h). Suma al total; el neto descuenta lo justificado."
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
