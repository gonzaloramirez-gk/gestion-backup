/**
 * Card "Focos de hoy" del home (solo supervisor): los 4 que más atención
 * necesitan hoy (mismo reporte de /seguimiento, slice(0, 4) — ya viene
 * peor-primero). Server component con datos propios: si el supervisor no
 * tiene miembros, no se muestra (el home ya cubre ese vacío).
 */
import Link from "next/link"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { todayISO } from "@/lib/domain/date"
import { getSupervisorDailyReport } from "@/lib/services/seguimiento"
import { formatDuration, primaryFlag } from "@/components/feature/seguimiento/format"
import { cn } from "@/lib/utils"

export async function FocosHoyCard({ userId }: { userId: string }) {
  const report = await getSupervisorDailyReport(userId, todayISO(), null)
  if (report.ranked.length === 0) return null

  const focos = report.ranked.slice(0, 4)

  return (
    <AppleCard className="p-5 sm:p-6">
      <AppleCardHeader className="mb-4 gap-3">
        <div className="space-y-1">
          <AppleCardTitle>Focos de hoy</AppleCardTitle>
          <AppleCardDescription>Necesitan atención — ordenados por prioridad.</AppleCardDescription>
        </div>
        <Link
          href="/seguimiento"
          className="shrink-0 text-sm font-medium text-foreground underline-offset-4 hover:underline"
        >
          Ver seguimiento →
        </Link>
      </AppleCardHeader>
      <ul className="divide-y divide-foreground/5">
        {focos.map((row, rank) => {
          const flag = primaryFlag(row.stats)
          return (
            <li key={row.key} className="flex min-h-[64px] items-center gap-3 py-3">
              <span
                className={cn(
                  "flex size-8 shrink-0 items-center justify-center rounded-full text-xs font-semibold tabular-nums",
                  rank === 0 ? "bg-destructive/10 text-destructive" : "bg-muted text-foreground/60",
                )}
                aria-label={`Puesto ${rank + 1}`}
              >
                {rank + 1}
              </span>
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-sm font-medium leading-6 text-foreground">{row.stats.displayName}</p>
                <p
                  className={cn(
                    "text-xs leading-5 tabular-nums",
                    rank === 0 ? "font-medium text-destructive" : "text-muted-foreground",
                  )}
                >
                  {row.stats.tareas} tarea{row.stats.tareas === 1 ? "" : "s"} · prom.{" "}
                  {formatDuration(row.stats.promedio)}
                </p>
              </div>
              {flag ? (
                <Badge
                  variant={flag === "Sin entregas" ? "destructive" : "outline"}
                  className="ml-2 shrink-0 tabular-nums"
                >
                  {flag}
                </Badge>
              ) : (
                <span className="ml-2 shrink-0 text-xs tabular-nums text-muted-foreground">Al día</span>
              )}
            </li>
          )
        })}
      </ul>
    </AppleCard>
  )
}
