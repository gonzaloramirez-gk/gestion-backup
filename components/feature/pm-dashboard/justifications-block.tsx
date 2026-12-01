"use client"

/**
 * Vista rápida de justificaciones de baches en el dashboard del PM.
 *
 * La card muestra una fila por supervisor con la cantidad de justificaciones
 * activas del rango seleccionado. Al hacer clic en un supervisor se abre un
 * modal con el detalle que ya usa `/pm/actividad?tab=justificaciones`
 * (`JustificationsHistory`): usuario, iniciativa, fecha/ventana, minutos y
 * motivo, además de las anuladas.
 */
import { useMemo, useState } from "react"
import Link from "next/link"
import { ChevronRightIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { JustificationsHistory } from "@/components/feature/supervisor-activity/justifications-history"
import { Badge } from "@/components/ui/badge"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  summarizeJustificationsBySupervisor,
  type JustificationSummaryRow,
  type JustificationSummarySupervisor,
} from "@/lib/domain/pm-justifications"
import type { JustificationSupervisorGroup } from "@/lib/db/repos/gap-justifications-switch"
import { cn } from "@/lib/utils"

type Props = {
  desde: string
  hasta: string
  celula: string | null
  supervisors: JustificationSummarySupervisor[]
  groups: JustificationSupervisorGroup[]
}

function initials(name: string): string {
  const parts = name.split(" ").filter(Boolean)
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

export function PmJustificationsBlock({ desde, hasta, celula, supervisors, groups }: Props) {
  const [selected, setSelected] = useState<JustificationSummaryRow<JustificationSupervisorGroup> | null>(null)
  const rows = useMemo(
    () => summarizeJustificationsBySupervisor(supervisors, groups, celula),
    [supervisors, groups, celula],
  )
  const activeTotal = rows.reduce((sum, row) => sum + row.activeCount, 0)
  const minutesTotal = rows.reduce((sum, row) => sum + row.minutes, 0)
  const historyHref = `/pm/actividad?${new URLSearchParams({
    tab: "justificaciones",
    desde,
    hasta,
  }).toString()}`

  return (
    <>
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Justificaciones</AppleCardTitle>
            <AppleCardDescription>
              {activeTotal === 0
                ? "Sin justificaciones activas en el período."
                : `${activeTotal} justificaci${activeTotal === 1 ? "ón" : "ones"} activa${activeTotal === 1 ? "" : "s"} · ${minutesTotal} min`}
            </AppleCardDescription>
          </div>
          <Link
            href={historyHref}
            className="text-xs font-medium text-muted-foreground transition-colors hover:text-foreground"
          >
            Ver todo
          </Link>
        </AppleCardHeader>

        <ul className="divide-y divide-foreground/5">
          {rows.map((row) => (
            <li key={row.supervisorId}>
              <button
                type="button"
                onClick={() => setSelected(row)}
                disabled={!row.group}
                className={cn(
                  "flex w-full items-center gap-3 rounded-lg px-1 py-2 text-left transition-colors",
                  row.group ? "hover:bg-foreground/5" : "cursor-default opacity-60",
                )}
              >
                <span
                  className="flex size-8 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground/70"
                  aria-hidden
                >
                  {initials(row.supervisorName)}
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-foreground">
                    {row.supervisorName}
                  </span>
                  <span className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[11px] text-muted-foreground">
                    {row.celula ? (
                      <Badge variant="outline" className="font-normal text-muted-foreground">
                        {row.celula}
                      </Badge>
                    ) : null}
                    {row.lastDate ? <span>última {row.lastDate}</span> : null}
                    {row.voidedCount > 0 ? <span>+{row.voidedCount} anulada{row.voidedCount === 1 ? "" : "s"}</span> : null}
                  </span>
                </span>
                <span className="shrink-0 text-right">
                  <span className="block text-sm font-semibold tabular-nums text-foreground">
                    {row.activeCount}
                  </span>
                  <span className="block text-[11px] tabular-nums text-muted-foreground">{row.minutes} min</span>
                </span>
                <ChevronRightIcon className="size-4 shrink-0 text-muted-foreground" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      </AppleCard>

      <Dialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
      >
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-3xl">
          <DialogHeader>
            <DialogTitle>{selected?.supervisorName ?? "Justificaciones"}</DialogTitle>
            <DialogDescription>
              {desde === hasta ? `Justificaciones del ${desde}` : `Justificaciones del ${desde} al ${hasta}`}
            </DialogDescription>
          </DialogHeader>
          {selected?.group ? (
            <JustificationsHistory
              groups={[{ ...selected.group, supervisorName: selected.supervisorName }]}
            />
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
}
