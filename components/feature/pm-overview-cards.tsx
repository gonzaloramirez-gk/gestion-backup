import Link from "next/link"
import { ArrowUpRightIcon, UsersIcon } from "lucide-react"

import { AppleCard } from "@/components/feature/card"
import type { PmOverviewRow } from "@/lib/services/pm"

type PmOverviewCardsProps = {
  rows: PmOverviewRow[]
}

/**
 * Vista PM: una card por célula (grid responsive). Toda la card es
 * cliqueable → drill-down del supervisor. Muestra célula, supervisor y
 * cantidad de miembros — con un resumen compacto de planillas/objetivos.
 */
export function PmOverviewCards({ rows }: PmOverviewCardsProps) {
  return (
    <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {rows.map((row) => {
        const name = row.username.split("@")[0].replace(/\./g, " ").replace(/\b\w/g, (c) => c.toUpperCase())
        return (
          <Link
            key={row.userId}
            href={`/pm/${row.userId}`}
            aria-label={`Ver equipo de ${row.username}`}
            className="group relative flex flex-col gap-3 rounded-2xl border border-foreground/10 bg-card p-4 shadow-sm transition-all hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <p className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
                  {row.celula || "Sin célula"}
                </p>
                <p className="mt-0.5 truncate text-sm font-semibold text-foreground">
                  Supervisor: <span className="capitalize">{name}</span>
                </p>
              </div>
              <ArrowUpRightIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                aria-hidden
              />
            </div>

            <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
              <UsersIcon className="size-4" aria-hidden />
              <span className="font-semibold tabular-nums text-foreground">{row.memberCount}</span> miembros
              <span className="text-muted-foreground/60">· {row.activeMemberCount} activos</span>
            </div>

            <dl className="grid grid-cols-3 gap-2 border-t border-foreground/5 pt-3 text-center">
              <div>
                <dt className="text-[11px] font-medium text-muted-foreground">Planillas</dt>
                <dd className="text-sm font-bold tabular-nums text-foreground">{row.tasksWithSheet}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-muted-foreground">Objetivos</dt>
                <dd className="text-sm font-bold tabular-nums text-foreground">{row.goalCount}</dd>
              </div>
              <div>
                <dt className="text-[11px] font-medium text-muted-foreground">Cumplimiento</dt>
                <dd className="text-sm font-bold tabular-nums text-foreground">
                  {row.avgProgress === null ? "—" : `${row.avgProgress}%`}
                </dd>
              </div>
            </dl>
          </Link>
        )
      })}
    </div>
  )
}
