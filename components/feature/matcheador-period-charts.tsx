"use client";

import * as React from "react";

import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { formatArgShortDay, toArgTime } from "@/lib/domain/date";
import { daysBetween, shortDate } from "@/lib/domain/vacations";
import { cn } from "@/lib/utils";

export type DayState = "onTime" | "late" | "none";

/**
 * Una celda de la tira de 30 días, ya aplanada para el límite servidor →
 * cliente. El servidor arma el array (nada de Maps ni funciones cruzando el
 * boundary) y acá sólo se lee.
 */
export type DayPreview = {
  kind: "day";
  day: string;
  state: DayState;
  minutesLate: number;
  /** ISO del primer ingreso del día, o null si no hubo. */
  firstLoginAt: string | null;
};

/** Un rango (sanciones / vacaciones) con sus rótulos ya calculados. */
export type RangePreview = {
  kind: "range";
  id: string;
  startDate: string;
  endDate: string;
  /** Rango legible, idéntico al de la lista de abajo. */
  label: string;
  /** Duración legible, idéntica a la de la lista de abajo. */
  duration: string;
};

type ChartPayload = DayPreview | RangePreview;

function isChartPayload(value: unknown): value is ChartPayload {
  return typeof value === "object" && value !== null && "kind" in value;
}

/** Fracción de la altura de una celda del strip según su estado. */
function cellRatio(state: DayState, minutesLate: number): number {
  if (state === "none") return 0.18;
  if (state === "onTime") return 0.5;
  return 0.55 + 0.45 * Math.min(1, minutesLate / 90);
}

/** El estado en castellano llano — el mismo texto que llevaba el `title`. */
function dayStateLabel(day: DayPreview): string {
  if (day.state === "late") return `${day.minutesLate} min tarde`;
  if (day.state === "onTime") return "a horario";
  return "sin ingreso";
}

/**
 * Respuesta visual del mark cuando el puntero o el foco lo activan.
 *
 * La columna se tiñe, no la barra: el color de la barra codifica el estado
 * del día y cambiarlo mentiría. Como la celda es finita (~5px a 320px), la
 * señal tiene que ocupar todo el alto de la columna para que se vea cuál es.
 */
const MARK_STATE_CLASS = cn(
  "cursor-pointer transition-colors duration-150 ease-out motion-reduce:transition-none",
  "hover:bg-foreground/5 active:bg-foreground/10",
  "focus-visible:bg-foreground/8 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-ring/60",
  "data-[popup-open]:bg-foreground/8",
);

const MARK_CONTENT_CLASS = cn(
  "w-max min-w-40 p-2.5",
  // Salida más corta que la entrada: la tarjeta se va antes de que el ojo la
  // vuelva a encontrar.
  "data-[closed]:duration-75",
  // Con movimiento reducido aparece de una, sin zoom ni fade.
  "motion-reduce:[animation:none]!",
);

/**
 * Estado de apertura de la tarjeta de un gráfico.
 *
 * PreviewCard abre por hover (`mouseOnly`, o sea sólo mouse) o por foco
 * visible. En touch no ocurre ninguno de los dos, así que un puntero que no
 * es mouse (toque o lápiz) abre y cierra la tarjeta a propósito. El cierre
 * por toque fuera y por Escape ya los resuelve el primitive. Con mouse el
 * click no toca el estado: el hover ya la abrió y cerrarla ahí sería raro.
 */
function useChartPreview() {
  const [open, setOpen] = React.useState(false);
  const [triggerId, setTriggerId] = React.useState<string | null>(null);

  // El primitive no expone qué trigger abrió la tarjeta en el details del
  // cambio (sólo reason + evento base), así que el trigger activo se registra
  // con handlers explícitos en cada trigger; acá sólo viaja el abierto.
  const onOpenChange = React.useCallback((nextOpen: boolean) => {
    setOpen(nextOpen);
  }, []);

  // Marca el trigger bajo el puntero o el foco para que el `triggerId`
  // controlado apunte al payload real cuando el primitive abra la tarjeta.
  const onTriggerActivate = React.useCallback((event: React.SyntheticEvent<HTMLElement>) => {
    setTriggerId(event.currentTarget.id);
  }, []);

  const onTriggerPointerUp = React.useCallback(
    (event: React.PointerEvent<HTMLElement>) => {
      if (event.pointerType === "mouse") return;
      const id = event.currentTarget.id;
      if (open && triggerId === id) {
        setOpen(false);
        return;
      }
      setTriggerId(id);
      setOpen(true);
    },
    [open, triggerId],
  );

  return { open, triggerId, onOpenChange, onTriggerActivate, onTriggerPointerUp };
}

function DayPreviewCard({ payload }: { payload: unknown }) {
  if (!isChartPayload(payload) || payload.kind !== "day") return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-sm font-medium text-popover-foreground">{formatArgShortDay(payload.day)}</p>
      <p className="text-xs text-muted-foreground">{dayStateLabel(payload)}</p>
      {payload.firstLoginAt ? (
        <p className="text-xs tabular-nums text-muted-foreground">
          Ingreso {toArgTime(new Date(payload.firstLoginAt))}
        </p>
      ) : null}
    </div>
  );
}

function DayMark({
  day,
  onActivate,
  onPointerUp,
}: {
  day: DayPreview;
  onActivate: (event: React.SyntheticEvent<HTMLElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  const label = dayStateLabel(day);
  return (
    <HoverCardTrigger
      id={`pm-matcheador-dia-${day.day}`}
      // El payload viaja en el trigger: la render-function del Root lo recibe
      // del trigger activo y sin esto la tarjeta abre vacía.
      payload={day}
      // El trigger de PreviewCard renderiza un <a> sin href, que no es
      // enfocable por teclado: sin esto la celda queda inalcanzable.
      tabIndex={0}
      onMouseEnter={onActivate}
      onFocus={onActivate}
      onPointerUp={onPointerUp}
      aria-label={`${formatArgShortDay(day.day)}. ${label}.`}
      className={cn("flex h-full min-w-0 flex-1 flex-col justify-end", MARK_STATE_CLASS)}
    >
      <span
        aria-hidden
        className={cn(
          "w-full origin-bottom rounded-[2px] motion-safe:animate-strip-in",
          day.state === "late" ? "bg-ok-red" : day.state === "onTime" ? "bg-ok-green" : "bg-foreground/15",
        )}
        style={{ height: `${cellRatio(day.state, day.minutesLate) * 100}%` }}
      />
    </HoverCardTrigger>
  );
}

/**
 * Tira de 30 días: una celda por día del período, alto = magnitud real
 * (sin ingreso < a horario < tarde, escalado por minutos de atraso). La forma
 * se lee de un vistazo; el detalle exacto vive en la tarjeta al enfocar o
 * pasar el puntero, y en la lista de abajo.
 */
export function MatcheadorLateStrip({
  days,
  desde,
  hasta,
}: {
  days: DayPreview[];
  desde: string;
  hasta: string;
}) {
  const preview = useChartPreview();
  const lateCount = days.filter((day) => day.state === "late").length;
  const onTimeCount = days.filter((day) => day.state === "onTime").length;
  const noneCount = days.length - onTimeCount - lateCount;

  return (
    <figure className="m-0">
      {/* El resumen del período va en su propio nodo `role="img"` y no sobre
          las celdas: ese rol vuelve presentacional todo su subárbol, y las
          celdas son focusables (quedarían mudas para un lector de pantalla). */}
      <span
        role="img"
        className="sr-only"
        aria-label={`Ingresos del ${formatArgShortDay(desde)} al ${formatArgShortDay(hasta)}: ${onTimeCount} a horario, ${lateCount} tarde y ${noneCount} sin ingreso. El detalle por día está en la lista de abajo.`}
      />
      <HoverCard open={preview.open} triggerId={preview.triggerId} onOpenChange={preview.onOpenChange}>
        {({ payload }) => (
          <>
            <div role="group" aria-label="Ingreso por día" className="flex h-16 items-end gap-[3px]">
              {days.map((day) => (
                <DayMark
                  key={day.day}
                  day={day}
                  onActivate={preview.onTriggerActivate}
                  onPointerUp={preview.onTriggerPointerUp}
                />
              ))}
            </div>
            <HoverCardContent className={MARK_CONTENT_CLASS}>
              <DayPreviewCard payload={payload} />
            </HoverCardContent>
          </>
        )}
      </HoverCard>
      <div className="mt-1.5 flex items-baseline justify-between gap-3">
        <span className="text-xs text-muted-foreground tabular-nums">{shortDate(desde)}</span>
        <span className="text-xs text-muted-foreground tabular-nums">{shortDate(hasta)}</span>
      </div>
      <ul className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1">
        {(
          [
            ["A horario", "bg-ok-green"],
            ["Tarde", "bg-ok-red"],
            ["Sin ingreso", "bg-foreground/15"],
          ] as const
        ).map(([label, swatch]) => (
          <li key={label} className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <span className={cn("size-2 shrink-0 rounded-[2px]", swatch)} aria-hidden />
            {label}
          </li>
        ))}
      </ul>
    </figure>
  );
}

function RangePreviewCard({ payload }: { payload: unknown }) {
  if (!isChartPayload(payload) || payload.kind !== "range") return null;
  return (
    <div className="flex flex-col gap-0.5">
      <p className="text-sm font-medium text-popover-foreground">{payload.label}</p>
      <p className="text-xs text-muted-foreground">{payload.duration}</p>
    </div>
  );
}

function RangeMark({
  scope,
  segment,
  left,
  width,
  onActivate,
  onPointerUp,
}: {
  scope: string;
  segment: RangePreview;
  left: string;
  width: string;
  onActivate: (event: React.SyntheticEvent<HTMLElement>) => void;
  onPointerUp: (event: React.PointerEvent<HTMLElement>) => void;
}) {
  return (
    <HoverCardTrigger
      id={`pm-matcheador-${scope}-${segment.id}`}
      payload={segment}
      tabIndex={0}
      onMouseEnter={onActivate}
      onFocus={onActivate}
      onPointerUp={onPointerUp}
      title={`${segment.label} · ${segment.duration}`}
      aria-label={`${segment.label}. ${segment.duration}.`}
      className={cn("absolute -inset-y-2 min-w-[3px] rounded-full", MARK_STATE_CLASS)}
      style={{ left, width }}
    />
  );
}

/**
 * Rango horizontal sobre la ventana [desde, hasta]: la barra se posiciona por
 * día exacto, así dos sanciones largas y un día suelto se leen en la misma
 * escala sin ambigüedad. El riel sigue midiendo 8px; lo que crece hacia los
 * bordes es sólo el área sensible, para que un rango de un día se pueda
 * apuntar y enfocar.
 */
export function MatcheadorRangeTrack({
  segments,
  scope,
  desde,
  hasta,
}: {
  segments: RangePreview[];
  scope: string;
  desde: string;
  hasta: string;
}) {
  const preview = useChartPreview();
  const totalDays = Math.max(1, daysBetween(desde, hasta) + 1);
  const placed = segments.flatMap((segment) => {
    const from = Math.max(0, daysBetween(desde, segment.startDate));
    const to = Math.min(totalDays - 1, daysBetween(desde, segment.endDate));
    if (to < from) return [];
    return [
      {
        segment,
        left: `${(from / totalDays) * 100}%`,
        width: `${((to - from + 1) / totalDays) * 100}%`,
      },
    ];
  });

  return (
    <div className="relative h-2 w-full">
      <div aria-hidden className="absolute inset-0 overflow-hidden rounded-full bg-foreground/8">
        {placed.map(({ segment, left, width }) => (
          <span
            key={segment.id}
            className="absolute inset-y-0 min-w-[3px] rounded-full bg-foreground/35"
            style={{ left, width }}
          />
        ))}
      </div>
      <HoverCard open={preview.open} triggerId={preview.triggerId} onOpenChange={preview.onOpenChange}>
        {({ payload }) => (
          <>
            {placed.map(({ segment, left, width }) => (
              <RangeMark
                key={segment.id}
                scope={scope}
                segment={segment}
                left={left}
                width={width}
                onActivate={preview.onTriggerActivate}
                onPointerUp={preview.onTriggerPointerUp}
              />
            ))}
            <HoverCardContent className={MARK_CONTENT_CLASS}>
              <RangePreviewCard payload={payload} />
            </HoverCardContent>
          </>
        )}
      </HoverCard>
    </div>
  );
}
