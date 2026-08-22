"use client"

import { Badge } from "@/components/ui/badge"
import type { VacationDerivedStatus } from "@/lib/domain/vacations"
import { cn } from "@/lib/utils"

/** Meta visual por estado derivado (D3) — badge + barras del timeline. */
export const VACATION_STATUS_META: Record<
  VacationDerivedStatus,
  { label: string; badge: string; bar: string; dot: string }
> = {
  pending: {
    label: "En revisión",
    badge: "bg-amber-500/10 text-amber-700 dark:bg-amber-400/15 dark:text-amber-300",
    bar: "border-amber-500/40 bg-amber-500/15 text-amber-700 dark:text-amber-300",
    dot: "bg-amber-500",
  },
  approved: {
    label: "Aprobadas",
    badge: "bg-emerald-500/10 text-emerald-700 dark:bg-emerald-400/15 dark:text-emerald-300",
    bar: "border-emerald-500/40 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    dot: "bg-emerald-500",
  },
  rejected: {
    label: "Rechazadas",
    badge: "bg-red-500/10 text-red-700 dark:bg-red-400/15 dark:text-red-300",
    bar: "border-red-500/40 bg-red-500/15 text-red-700 dark:text-red-300",
    dot: "bg-red-500",
  },
  cancelled: {
    label: "Canceladas",
    badge: "bg-foreground/5 text-muted-foreground",
    bar: "border-foreground/20 bg-foreground/5 text-muted-foreground",
    dot: "bg-foreground/30",
  },
}

/** Pill de estado derivado de una solicitud de vacaciones. */
export function VacationStatusBadge({ status, className }: { status: VacationDerivedStatus; className?: string }) {
  const meta = VACATION_STATUS_META[status]
  return (
    <Badge variant="outline" className={cn(meta.badge, className)}>
      <span className="size-1.5 rounded-full bg-current opacity-70" aria-hidden />
      {meta.label}
    </Badge>
  )
}