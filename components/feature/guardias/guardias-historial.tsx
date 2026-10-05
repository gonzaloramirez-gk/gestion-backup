"use client";

/**
 * "Ver anteriores" (T1) — historial READ-ONLY de guardias de findes pasados.
 *
 * Muestra, por cada día real del finde elegido (sáb/dom y, si hubo, el
 * viernes/lunes pegado), quién trabajó. Solo lee vía getGuardiasHistorialAction:
 * no muta el tablero activo ni weekend_assignments. Navega finde a finde hacia
 * atrás (‹ Finde anterior) hasta el finde inicial provisto por el servidor.
 */
import { useState } from "react";
import { ChevronLeft, ChevronRight, HistoryIcon } from "lucide-react";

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

type HistorialDay = {
  date: string;
  people: Array<{ personId: string; displayName: string }>;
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
      <DialogContent className="sm:max-w-lg">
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
          <div className="flex flex-col gap-3">
            {days.map((day) => (
              <section key={day.date} className="flex flex-col gap-1.5">
                <h3 className="text-sm font-semibold">{formatDayLabel(day.date)}</h3>
                {day.people.length === 0 ? (
                  <p className="text-xs text-muted-foreground">
                    Sin guardias registradas.
                  </p>
                ) : (
                  <ul className="flex flex-wrap gap-1.5">
                    {day.people.map((person) => (
                      <li
                        key={person.personId}
                        className="rounded-md border border-foreground/10 bg-muted/40 px-2 py-0.5 text-xs text-foreground"
                      >
                        {person.displayName}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            ))}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
