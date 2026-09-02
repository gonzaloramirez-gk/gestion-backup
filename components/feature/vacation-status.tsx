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
    badge: "bg-ok-amber/10 text-ok-amber",
    bar: "border-ok-amber/40 bg-ok-amber/15 text-ok-amber",
    dot: "bg-ok-amber",
  },
  approved: {
    label: "Aprobadas",
    badge: "bg-ok-green/10 text-ok-green",
    bar: "border-ok-green/40 bg-ok-green/15 text-ok-green",
    dot: "bg-ok-green",
  },
  rejected: {
    label: "Rechazadas",
    badge: "bg-ok-red/10 text-ok-red",
    bar: "border-ok-red/40 bg-ok-red/15 text-ok-red",
    dot: "bg-ok-red",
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