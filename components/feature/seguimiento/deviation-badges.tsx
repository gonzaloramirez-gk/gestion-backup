"use client"

/**
 * Badges de desvío por usuario vs promedio del día (2026-09-24).
 *
 * Presentacional puro sobre los flags YA clasificados (`classifyDeviation`,
 * 0 queries): hasta 3 badges por usuario (tareas / ritmo / bache), nada
 * cuando va bien. MISMO componente para planilla y plataforma, supervisor
 * y PM (paridad por construcción — sin gates de `readOnly`, solo visual).
 *
 * Colores del sistema existente (sin paleta nueva): leve = outline ámbar
 * (mismo ámbar de "Focos de hoy"/excesos), grave = `destructive` (mismo
 * rojo de atención). Tokens + dark mode heredados de `Badge`.
 */

import { Badge } from "@/components/ui/badge"
import { cn } from "@/lib/utils"
import type { DeviationFlags, DeviationKind, DeviationSeverity } from "@/lib/domain/initiative-day-deviation"

const BADGE_COPY: Record<DeviationKind, Record<DeviationSeverity, string>> = {
  tasks: { mild: "Pocas tareas", severe: "Muy pocas tareas" },
  taskTime: { mild: "Ritmo lento", severe: "Ritmo muy lento" },
  bache: { mild: "Bache alto", severe: "Bache muy alto" },
}

const KIND_ORDER: DeviationKind[] = ["tasks", "taskTime", "bache"]

export function DeviationBadges({
  flags,
  details,
}: {
  /** Flags ya clasificados con `classifyDeviation` (mismo header que el encabezado). */
  flags: DeviationFlags
  /** Tooltip por métrica (ej. "3 tareas vs 5.0 promedio") — ausente = sin title. */
  details?: Partial<Record<DeviationKind, string>>
}) {
  const items = KIND_ORDER.flatMap((kind) => {
    const severity = flags[kind]
    return severity === null ? [] : [{ kind, severity }]
  })
  if (items.length === 0) return null
  return (
    <span className="mt-1 flex flex-wrap gap-1">
      {items.map(({ kind, severity }) => (
        <Badge
          key={kind}
          variant={severity === "severe" ? "destructive" : "outline"}
          className={cn(severity === "mild" && "border-amber-500/30 text-amber-600 dark:text-amber-400")}
          {...(details?.[kind] !== undefined ? { title: details[kind] } : null)}
        >
          {BADGE_COPY[kind][severity]}
        </Badge>
      ))}
    </span>
  )
}
