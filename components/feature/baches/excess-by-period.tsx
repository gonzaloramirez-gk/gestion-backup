"use client";

import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Slider, minutesSliderProps } from "@/components/ui/slider";
import { Textarea } from "@/components/ui/textarea";
import { groupBachesByDay } from "@/components/feature/seguimiento/format";
import { bacheMinutes, EXCESS_PERIOD_LABEL, formatBacheMinutes, type ExcessPeriod } from "@/lib/domain/baches";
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
}: {
  excess: readonly BacheExcessWindow[];
  anchor: ExcessJustifyAnchor;
  /** Refresca el fetch vigente del diálogo (badges + buckets + switches). */
  onChanged: () => void | Promise<void>;
  /** Gate visual del PM (el server revalida `canJustify`/`canVoid`). */
  readOnly?: boolean;
  /** El diálogo de miembro muestra un solo día: oculta la columna de fecha. */
  showDate?: boolean;
}) {
  // Un solo form abierto por vez (misma semántica que el diálogo del PM).
  const [openKey, setOpenKey] = useState<string | null>(null);
  if (excess.length === 0) return null;
  return (
    <div className="space-y-1">
      <p className="text-[11px] font-medium tracking-wide text-amber-600 uppercase dark:text-amber-400">
        Exceso por período ({excess.length})
      </p>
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
              formOpen={openKey === key}
              onOpenForm={() => setOpenKey(key)}
              onCloseForm={() => setOpenKey((current) => (current === key ? null : current))}
            />
          );
        })}
      </ul>
    </div>
  );
}

function ExcessBucketRow({
  bucket,
  anchor,
  onChanged,
  readOnly,
  showDate,
  formOpen,
  onOpenForm,
  onCloseForm,
}: {
  bucket: BacheExcessWindow;
  anchor: ExcessJustifyAnchor;
  onChanged: () => void | Promise<void>;
  readOnly: boolean;
  showDate: boolean;
  formOpen: boolean;
  onOpenForm: () => void;
  onCloseForm: () => void;
}) {
  const [voidPending, setVoidPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const total = bacheMinutes(bucket.seconds);
  const isPartial = bucket.justifiedMinutes > 0 && bucket.pendingMinutes > 0;
  const canAct = !readOnly && bucket.canJustify;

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
