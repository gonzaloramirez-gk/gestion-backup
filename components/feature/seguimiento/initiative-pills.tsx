/**
 * Pills de Iniciativas (/seguimiento) — filtro dinámico server-driven de
 * TODA la vista vía ?schema=<id|nombre> (siempre concreto, sin "Todas").
 *
 * Solo nombres (una pill por iniciativa): sin chips de fuente, sin metas,
 * sin filas duplicadas (el server mergea Sheets+Supabase por nombre
 * normalizado). Cada pill es un Link que preserva fecha/célula/búsqueda y
 * el server re-renderiza en un solo refresh: reporte diario, KPIs,
 * timelines, member dialog (vía ?schema=) y el panel de config (debajo de
 * las pills, solo para la pill seleccionada).
 *
 * Sin ?schema= el server redirige (replace) a la primera pill preservando
 * fecha/célula/búsqueda — cero dead-ends, sin fetch global de reporte.
 *
 * Server component sin estado: la selección vive en la URL, no hay estado
 * global ni selección visual local.
 */
import Link from "next/link"

import { cn } from "@/lib/utils"

export type PillEntry = {
  key: string
  name: string
  /** GET server-first que preserva fecha/célula/búsqueda + fija ?schema=. */
  href: string
}

export function InitiativePills({
  entries,
  selectedKey,
}: {
  entries: PillEntry[]
  /** Siempre concreto en vista con iniciativas; null solo en empty (sin pills). */
  selectedKey: string | null
}) {
  return (
    <ul className="flex flex-wrap gap-1.5" aria-label="Iniciativas">
      {entries.map((entry) => {
        const selected = entry.key === selectedKey
        return (
          <li key={entry.key}>
            <Link
              href={entry.href}
              aria-current={selected ? "true" : undefined}
              className={cn(
                "block rounded-full px-3 py-1 text-sm transition-colors",
                selected
                  ? "bg-foreground font-medium text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10",
              )}
            >
              {entry.name}
            </Link>
          </li>
        )
      })}
    </ul>
  )
}
