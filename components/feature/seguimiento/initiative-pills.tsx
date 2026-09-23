/**
 * Pills de Iniciativas (/seguimiento y /pm/seguimiento) — filtro dinámico
 * server-driven de TODA la vista vía ?schema=<id|nombre> (siempre concreto,
 * sin "Todas").
 *
 * Organizadas en DOS columnas por fuente (spec 2026-09): "Planillas" (Sheets)
 * y "Plataforma" (Supabase), alfabéticas dentro de cada grupo. Las células
 * dependientes NO viven acá: se renderizan un nivel de jerarquía abajo, en la
 * zona del detalle (ver pages).
 *
 * Solo nombres (una pill por iniciativa): sin chips de fuente, sin metas,
 * sin filas duplicadas (el server mergea Sheets+Supabase por nombre
 * normalizado). Cada pill es un Link que preserva fecha/célula/búsqueda y
 * el server re-renderiza en un solo refresh.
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
  /**
   * Valor del filtro ?schema= para esta pill (schema_id o task id). Lo usa el
   * filtro de vista rápida para persistir los favoritos visibles; ausente =
   * se deriva del href.
   */
  filterValue?: string
}

export type InitiativePillGroup = {
  /** "Planillas" | "Plataforma" */
  label: string
  entries: PillEntry[]
}

export function InitiativePills({
  groups,
  selectedKey,
}: {
  /** Grupos en orden: planillas primero, plataforma después. */
  groups: InitiativePillGroup[]
  /** Siempre concreto en vista con iniciativas; null solo en empty (sin pills). */
  selectedKey: string | null
}) {
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      {groups.map((group) => (
        <div key={group.label}>
          <p className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {group.label}
          </p>
          {group.entries.length === 0 ? (
            <p className="text-xs text-muted-foreground">Sin iniciativas.</p>
          ) : (
            <ul className="flex flex-wrap gap-1.5" aria-label={group.label}>
              {group.entries.map((entry) => {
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
          )}
        </div>
      ))}
    </div>
  )
}