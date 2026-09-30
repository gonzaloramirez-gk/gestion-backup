"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { ChevronDownIcon, SearchIcon, SearchXIcon } from "lucide-react";

import { AppleCard } from "@/components/feature/card";
import { MatcheadorLateStrip, type DayPreview } from "@/components/feature/matcheador-period-charts";
import { PersonAvatar } from "@/components/feature/person-avatar";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatArgShortDay, toArgTime } from "@/lib/domain/date";
import { groupTardiosByCelula } from "@/lib/domain/pm-matcheadores";

export type TardiosLateDay = {
  /** Día ART YYYY-MM-DD del atraso. */
  artDay: string;
  /** ISO del primer ingreso de ese día. */
  firstLoginAt: string;
  /** Minutos sobre el corte 09:30 ART. */
  minutesLate: number;
};

export type TardiosPerson = {
  /** Clave estable de la persona (people.id) — destino del enlace al perfil. */
  personId: string;
  /** Nombre visible ya resuelto (roster.label ?? queryFirstLogins.personName). */
  label: string;
  /** Célula dueña o null cuando se desconoce. */
  celula: string | null;
  /** Foto de Google — null cuando nunca se vinculó por OAuth. */
  picture: string | null;
  /** Jornadas del mes con primer ingreso tardío. */
  lateDays: number;
  /** Detalle por día tardío, ordenado artDay asc. */
  lateDetails: TardiosLateDay[];
  /** Tira del mes (28–31 celdas DayPreview) para MatcheadorLateStrip. */
  days: DayPreview[];
};

/**
 * Normaliza para búsqueda en español: minúsculas + sin diacríticos para que
 * "Jose" encuentre "José" (mismo patrón que MatcheadoresRoster).
 */
function normalize(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/**
 * Tardíos del mes con filtro instantáneo del lado del cliente. Recibe solo
 * datos serializables (sin Maps ni funciones); la página servidora conserva
 * month bounds, queryFirstLogins y el agrupado por persona.
 */
export function MatcheadoresTardios({
  persons,
  desde,
  hasta,
}: {
  persons: TardiosPerson[];
  desde: string;
  hasta: string;
}) {
  const [query, setQuery] = useState("");
  const [celula, setCelula] = useState("all");

  // Células del mes en el mismo orden en que se agrupan abajo: derivan de
  // persons, sin datos nuevos del server.
  const celulas = useMemo(
    () => groupTardiosByCelula(persons).map((group) => group.celula),
    [persons],
  );

  const visibleGroups = useMemo(() => {
    const q = normalize(query.trim());
    const filtered = persons.filter(
      (person) =>
        (!q || normalize(person.label).includes(q)) &&
        (celula === "all" || (person.celula ?? "Sin célula") === celula),
    );
    return groupTardiosByCelula(filtered);
  }, [query, celula, persons]);

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap gap-3">
        <div className="relative min-w-0 flex-1 basis-48">
          <Label htmlFor="tardios-search" className="sr-only">
            Buscar persona
          </Label>
          <SearchIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
          />
          <Input
            id="tardios-search"
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Buscar persona…"
            autoComplete="off"
            className="h-11 ps-9"
          />
        </div>
        <div className="relative w-full sm:w-48">
          <Label htmlFor="tardios-celula" className="sr-only">
            Filtrar por célula
          </Label>
          <select
            id="tardios-celula"
            value={celula}
            onChange={(event) => setCelula(event.target.value)}
            className="h-11 w-full min-w-0 appearance-none rounded-lg border border-input bg-transparent py-1 pr-8 pl-3 text-base outline-none transition-colors focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 md:text-sm dark:bg-input/30"
          >
            <option value="all">Todas las células</option>
            {celulas.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
          <ChevronDownIcon
            aria-hidden
            className="pointer-events-none absolute top-1/2 right-2.5 size-4 -translate-y-1/2 text-muted-foreground"
          />
        </div>
      </div>

      {visibleGroups.length === 0 ? (
        <AppleCard>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <SearchXIcon />
              </EmptyMedia>
              <EmptyTitle>Sin resultados</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>Ninguna persona coincide con estos filtros.</EmptyDescription>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery("");
                  setCelula("all");
                }}
              >
                Limpiar filtros
              </Button>
            </EmptyContent>
          </Empty>
        </AppleCard>
      ) : (
        <div className="space-y-8">
          {visibleGroups.map((group) => (
            <section key={group.celula} aria-label={`Célula ${group.celula}`}>
              <div className="flex items-baseline justify-between gap-3 px-1 pb-3">
                <h2 className="text-sm font-semibold tracking-tight text-foreground">{group.celula}</h2>
                <p className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {group.rows.length} {group.rows.length === 1 ? "persona" : "personas"}
                </p>
              </div>
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {group.rows.map((person) => (
            <AppleCard key={person.personId} className="min-w-0">
              <div className="flex min-w-0 items-center gap-3">
                <Link
                  href={`/pm/matcheadores/${encodeURIComponent(person.personId)}`}
                  aria-label={`Ver perfil de ${person.label}`}
                  className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 rounded-xl px-1 py-1 outline-none transition-colors hover:bg-foreground/5 focus-visible:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-foreground/30"
                >
                  <PersonAvatar name={person.label} picture={person.picture} className="size-8" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-sm font-semibold tracking-tight text-foreground">
                      {person.label}
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {person.celula ?? "Sin célula"}
                    </span>
                  </span>
                </Link>
                <p className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {person.lateDays} {person.lateDays === 1 ? "día tarde" : "días tarde"}
                </p>
              </div>

              <MatcheadorLateStrip days={person.days} desde={desde} hasta={hasta} />

              <ul aria-label={`Detalle de tardíos de ${person.label}`} className="divide-y divide-foreground/5">
                {person.lateDetails.map((late) => (
                  <li
                    key={late.artDay}
                    className="flex min-h-[44px] items-center justify-between gap-3 py-2"
                  >
                    <span className="min-w-0 flex-1 truncate text-sm text-foreground">
                      {formatArgShortDay(late.artDay)}
                    </span>
                    <span className="flex shrink-0 items-baseline gap-2.5">
                      <span className="text-sm text-foreground tabular-nums">
                        {toArgTime(new Date(late.firstLoginAt))}
                      </span>
                      <span className="w-20 text-right text-xs text-destructive tabular-nums">
                        +{late.minutesLate} min
                      </span>
                    </span>
                  </li>
                ))}
              </ul>
            </AppleCard>
                ))}
              </div>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
