"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { SearchIcon, SearchXIcon } from "lucide-react";

import { AppleCard } from "@/components/feature/card";
import { MatcheadorActionsMenu } from "@/components/feature/matcheador-actions-menu";
import { PersonAvatar } from "@/components/feature/person-avatar";
import { Button } from "@/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

export type MatcheadoresRosterRow = {
  /** Clave estable de la persona (people.id) — destino del enlace al perfil. */
  personId: string;
  /** Nombre visible (people.display_name ?? members.name). */
  label: string;
  /** Foto de Google — null cuando nunca se vinculó por OAuth. */
  picture: string | null;
};

export type MatcheadoresRosterGroup = {
  celula: string;
  rows: MatcheadoresRosterRow[];
};

/**
 * Normaliza para búsqueda en español: minúsculas + sin diacríticos para que
 * "Jose" encuentre "José" y "Martin" encuentre "Martín".
 */
function normalize(value: string): string {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

/**
 * Roster agrupado por célula con filtro instantáneo del lado del cliente.
 * Recibe solo datos serializables (sin funciones ni Maps); la página
 * servidora conserva requirePm(), la carga de datos y el PageHeader.
 */
export function MatcheadoresRoster({ groups }: { groups: MatcheadoresRosterGroup[] }) {
  const [query, setQuery] = useState("");

  const visible = useMemo(() => {
    const q = normalize(query.trim());
    if (!q) return groups;
    return groups
      .map((group) => ({
        ...group,
        rows: group.rows.filter((row) => normalize(row.label).includes(q)),
      }))
      .filter((group) => group.rows.length > 0);
  }, [query, groups]);

  return (
    <div className="space-y-8">
      <div className="relative">
        <Label htmlFor="matcheadores-search" className="sr-only">
          Buscar persona
        </Label>
        <SearchIcon
          aria-hidden
          className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          id="matcheadores-search"
          type="search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Buscar persona…"
          autoComplete="off"
          className="h-11 ps-9"
        />
      </div>

      {visible.length === 0 ? (
        <AppleCard>
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <SearchXIcon />
              </EmptyMedia>
              <EmptyTitle>Sin resultados</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>
                Ninguna persona coincide con esa búsqueda.
              </EmptyDescription>
              <Button type="button" variant="outline" size="sm" onClick={() => setQuery("")}>
                Limpiar búsqueda
              </Button>
            </EmptyContent>
          </Empty>
        </AppleCard>
      ) : (
        <div className="space-y-8">
          {visible.map((group) => (
            <section key={group.celula} aria-label={`Célula ${group.celula}`}>
              <div className="flex items-baseline justify-between gap-3 px-1 pb-3">
                <h2 className="text-sm font-semibold tracking-tight text-foreground">
                  {group.celula}
                </h2>
                <p className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {group.rows.length} {group.rows.length === 1 ? "persona" : "personas"}
                </p>
              </div>
              <AppleCard>
                <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
                  {group.rows.map((row) => (
                    <li key={row.personId} className="flex min-w-0 items-center gap-1">
                      <Link
                        href={`/pm/matcheadores/${encodeURIComponent(row.personId)}`}
                        aria-label={`Ver perfil de ${row.label}`}
                        className="flex min-h-[44px] min-w-0 flex-1 items-center gap-3 rounded-xl px-2 py-2 outline-none transition-colors hover:bg-foreground/5 focus-visible:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-foreground/30"
                      >
                        <PersonAvatar name={row.label} picture={row.picture} className="size-8" />
                        <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">
                          {row.label}
                        </span>
                      </Link>
                      <MatcheadorActionsMenu personId={row.personId} label={row.label} />
                    </li>
                  ))}
                </ul>
              </AppleCard>
            </section>
          ))}
        </div>
      )}
    </div>
  );
}
