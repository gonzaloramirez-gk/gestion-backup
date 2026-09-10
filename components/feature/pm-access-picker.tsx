"use client";

import Link from "next/link";
import { useMemo, useState } from "react";

import { Input } from "@/components/ui/input";

export type AccessPersonOption = {
  id: string;
  displayName: string;
  email: string | null;
};

const MAX_RESULTS = 200;

/**
 * Buscador de personas en tiempo real (client-side): filtra la lista por
 * nombre, email o ID mientras se escribe, sin round-trip al servidor.
 */
export function PmAccessPicker({
  people,
  initialQuery = "",
}: {
  people: AccessPersonOption[];
  initialQuery?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  const needle = query.trim().toLowerCase();
  const matches = useMemo(() => {
    if (!needle) return people;
    return people.filter((person) =>
      [person.displayName, person.email ?? "", person.id].some((value) =>
        value.toLowerCase().includes(needle),
      ),
    );
  }, [people, needle]);
  const visible = matches.slice(0, MAX_RESULTS);
  const trimmed = query.trim();

  return (
    <div className="space-y-3">
      <Input
        type="search"
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        placeholder="Buscar por nombre, email…"
        aria-label="Buscar persona por nombre o email"
        autoComplete="off"
      />
      <p className="text-xs text-muted-foreground">
        Mostrando {visible.length} de {matches.length} coincidencia{matches.length === 1 ? "" : "s"}.
      </p>
      {visible.length === 0 ? (
        <p className="px-1 py-4 text-center text-sm text-muted-foreground">Sin personas para ese criterio.</p>
      ) : (
        <ul className="divide-y divide-foreground/5">
          {visible.map((person) => (
            <li key={person.id}>
              <Link
                href={`/pm/accesos/${encodeURIComponent(person.id)}${trimmed ? `?volver=${encodeURIComponent(trimmed)}` : ""}`}
                className="flex items-center justify-between gap-3 rounded-xl px-2 py-2.5 transition-colors hover:bg-muted/40"
                aria-label={`Ver historial de accesos de ${person.displayName}`}
              >
                <span className="min-w-0">
                  <span className="block truncate text-sm font-medium text-foreground">{person.displayName}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {person.email ?? person.id}
                  </span>
                </span>
                <span className="shrink-0 text-xs font-medium text-muted-foreground">Ver historial</span>
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
