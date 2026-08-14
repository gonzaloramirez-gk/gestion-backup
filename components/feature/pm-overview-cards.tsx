import Link from "next/link"
import { ArrowUpRightIcon, UsersIcon } from "lucide-react"

import type { PmOverviewRow } from "@/lib/services/pm"

type PmOverviewCardsProps = {
  rows: PmOverviewRow[]
}

/**
 * Vista PM: una card por célula (grid responsive). Toda la card es
 * cliqueable → drill-down del supervisor. Solo muestra célula, supervisor
 * y miembros activos — limpio y escaneable.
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
            className="group relative flex flex-col justify-between gap-4 rounded-2xl border border-foreground/10 bg-card p-5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-foreground/20 hover:shadow-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
          >
            <div className="flex items-start justify-between gap-2">
              <p className="text-lg font-bold text-foreground">{row.celula || "Sin célula"}</p>
              <ArrowUpRightIcon
                className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
                aria-hidden
              />
            </div>

            <div className="space-y-3">
              <p className="truncate text-sm text-muted-foreground">
                Supervisor: <span className="font-medium capitalize text-foreground">{name}</span>
              </p>
              <div className="flex items-center gap-1.5 text-sm text-muted-foreground">
                <UsersIcon className="size-4" aria-hidden />
                <span className="text-2xl font-bold tabular-nums text-foreground">{row.activeMemberCount}</span>
                <span>activos</span>
              </div>
            </div>
          </Link>
        )
      })}
    </div>
  )
}
