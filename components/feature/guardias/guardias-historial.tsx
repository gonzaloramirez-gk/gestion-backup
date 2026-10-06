"use client";

/**
 * "Ver anteriores" (T1/T7) — historial READ-ONLY de guardias de findes pasados.
 *
 * Muestra, por cada día real del finde elegido (sáb/dom y, si hubo, el
 * viernes/lunes pegado), quién trabajó, con el MISMO lenguaje visual que el
 * tablero de armado: columnas lado a lado, encabezado de fecha centrado,
 * hairlines entre columnas y fichas alineadas. Dentro de cada columna van los
 * usuarios y después los supervisores, con el super de guardia destacado en
 * celeste ("De guardia"). Solo lee vía getGuardiasHistorialAction: no muta el
 * tablero activo ni weekend_assignments. Navega finde a finde hacia atrás
 * (‹ Finde anterior) hasta el finde inicial provisto por el servidor.
 */
import { useState } from "react";
import { ChevronLeft, ChevronRight, HistoryIcon, ShieldCheck } from "lucide-react";

import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { getGuardiasHistorialAction } from "@/lib/actions/guardias";
import { addDays } from "@/lib/domain/date";
import { cn } from "@/lib/utils";

type HistorialPerson = {
  personId: string;
  displayName: string;
  onDuty: boolean;
};

type HistorialDay = {
  date: string;
  users: HistorialPerson[];
  supervisors: HistorialPerson[];
};

/** Fecha ISO → "Sábado 12 de septiembre" (UTC, valor de calendario). */
function formatDayLabel(iso: string): string {
  const parsed = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return iso;
  const raw = new Intl.DateTimeFormat("es", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: "UTC",
  }).format(parsed);
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

/** Rango compacto del finde: "Sábado 5 — Domingo 6 de septiembre". */
function formatRangeLabel(saturday: string, sunday: string): string {
  return `${formatDayLabel(saturday)} — ${formatDayLabel(sunday)}`;
}

/** Ficha read-only de una persona; celeste + escudo cuando es el super de guardia. */
function HistorialPersonCard({
  person,
  supervisor,
}: {
  person: HistorialPerson;
  supervisor: boolean;
}) {
  const onDuty = supervisor && person.onDuty;
  return (
    <li
      title={person.displayName}
      className={cn(
        "flex min-h-[44px] min-w-0 items-center gap-1.5 rounded-md px-2 py-1 text-xs leading-4 ring-1 ring-foreground/10 ring-inset sm:min-h-6",
        onDuty
          ? "bg-sky-500/15 ring-sky-500/30 dark:bg-sky-400/15"
          : "bg-muted/60",
      )}
    >
      {onDuty ? (
        <ShieldCheck
          aria-hidden
          className="size-3.5 shrink-0 text-sky-700 dark:text-sky-300"
        />
      ) : null}
      <span className="min-w-0 flex-1 truncate">{person.displayName}</span>
      {onDuty ? (
        <span className="shrink-0 text-[10px] font-semibold tracking-wide text-sky-700 uppercase dark:text-sky-300">
          De guardia
        </span>
      ) : null}
    </li>
  );
}

/** Título de grupo dentro de la columna (Guardias / Supervisores). */
function HistorialGroupLabel({ children }: { children: string }) {
  return (
    <p className="text-[10px] font-semibold tracking-wide text-muted-foreground uppercase">
      {children}
    </p>
  );
}

/**
 * Una columna por día real, ordenadas cronológicamente. Read-only: no hay
 * drag, ni botones, ni checkbox; solo la lista de usuarios y supervisores y el
 * destaque del super de guardia.
 */
function HistorialColumn({ day }: { day: HistorialDay }) {
  const empty = day.users.length === 0 && day.supervisors.length === 0;
  return (
    <div className="flex min-h-[44px] min-w-0 flex-col gap-2">
      {empty ? (
        <p className="text-xs text-muted-foreground">
          Sin guardias registradas.
        </p>
      ) : (
        <>
          {day.users.length > 0 ? (
            <div className="flex flex-col gap-1">
              <HistorialGroupLabel>Guardias</HistorialGroupLabel>
              <ul className="flex flex-col gap-1">
                {day.users.map((person) => (
                  <HistorialPersonCard
                    key={person.personId}
                    person={person}
                    supervisor={false}
                  />
                ))}
              </ul>
            </div>
          ) : null}
          {day.supervisors.length > 0 ? (
            <div className="flex flex-col gap-1 border-t border-foreground/10 pt-2">
              <HistorialGroupLabel>Supervisores</HistorialGroupLabel>
              <ul className="flex flex-col gap-1">
                {day.supervisors.map((person) => (
                  <HistorialPersonCard
                    key={person.personId}
                    person={person}
                    supervisor
                  />
                ))}
              </ul>
            </div>
          ) : null}
        </>
      )}
    </div>
  );
}

export function GuardiasHistorial({
  initialSaturday,
  initialSunday,
}: {
  initialSaturday: string;
  initialSunday: string;
}) {
  const [open, setOpen] = useState(false);
  const [saturday, setSaturday] = useState(initialSaturday);
  const [sunday, setSunday] = useState(initialSunday);
  const [days, setDays] = useState<HistorialDay[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  async function load(nextSaturday: string, nextSunday: string) {
    setLoading(true);
    setError(null);
    try {
      const result = await getGuardiasHistorialAction(nextSaturday, nextSunday);
      if (result.ok) {
        setDays(result.days ?? []);
      } else {
        setDays([]);
        setError(result.error ?? "No se pudo cargar el historial");
      }
    } catch {
      setDays([]);
      setError("No se pudo cargar el historial");
    } finally {
      setLoading(false);
    }
  }

  function handleOpenChange(next: boolean) {
    setOpen(next);
    if (next) void load(saturday, sunday);
  }

  function navigate(weeks: number) {
    const nextSaturday = addDays(saturday, weeks * 7);
    const nextSunday = addDays(sunday, weeks * 7);
    setSaturday(nextSaturday);
    setSunday(nextSunday);
    void load(nextSaturday, nextSunday);
  }

  const canGoForward = addDays(saturday, 7) <= initialSaturday;

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger render={<Button variant="outline" size="sm" />}>
        <HistoryIcon aria-hidden />
        Ver anteriores
      </DialogTrigger>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>Guardias anteriores</DialogTitle>
          <DialogDescription>
            Quién trabajó cada día en findes pasados. Solo lectura.
          </DialogDescription>
        </DialogHeader>
        <div className="flex items-center justify-between gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={() => navigate(-1)}
          >
            <ChevronLeft aria-hidden />
            Finde anterior
          </Button>
          <span className="text-xs font-medium text-muted-foreground">
            {formatRangeLabel(saturday, sunday)}
          </span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={!canGoForward}
            onClick={() => navigate(1)}
          >
            Finde siguiente
            <ChevronRight aria-hidden />
          </Button>
        </div>
        {loading ? (
          <p className="text-sm text-muted-foreground">Cargando historial…</p>
        ) : error ? (
          <p className="text-sm text-destructive">{error}</p>
        ) : days === null || days.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Sin guardias registradas en este finde.
          </p>
        ) : (
          <div className="max-h-[60vh] overflow-y-auto pr-1">
            <div className="relative flex flex-col gap-1.5">
              {/* Separación de columnas: un hairline por límite, como el armado. */}
              {days.slice(1).map((_, index) => (
                <span
                  key={`divider-${index}`}
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 w-px -translate-x-1/2 bg-foreground/10"
                  style={{ left: `${((index + 1) / days.length) * 100}%` }}
                />
              ))}
              {/* Encabezado: fecha centrada sobre cada columna. */}
              <div
                className="grid shrink-0 gap-2 border-b border-foreground/10 px-1 pb-1"
                style={{
                  gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
                }}
              >
                {days.map((day) => (
                  <p
                    key={`head-${day.date}`}
                    title={formatDayLabel(day.date)}
                    className="mx-auto max-w-full truncate text-center text-xs leading-tight font-semibold text-foreground"
                  >
                    {formatDayLabel(day.date)}
                  </p>
                ))}
              </div>
              {/* Cuerpo: usuarios y luego supervisores, alineados por columna. */}
              <div
                className="grid gap-2 px-1"
                style={{
                  gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))`,
                }}
              >
                {days.map((day) => (
                  <HistorialColumn key={day.date} day={day} />
                ))}
              </div>
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
