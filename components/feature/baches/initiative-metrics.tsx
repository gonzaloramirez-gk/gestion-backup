"use client"

/**
 * Promedios por iniciativa/usuario de la vista de baches (rework-baches Fase 7,
 * capability `initiative-user-metrics`, M4). Lectura pura sobre las filas
 * persistidas que el server pasa como prop (0 agregación al vuelo, M1.3).
 * El drill-down por usuario reusa `BachePersonDialog` (mismo patrón que la
 * justificación de baches) con el ancla resuelta por el server.
 *
 * `showEmpty` (opt-in, default false) hace visible un estado "sin datos" cuando
 * no hay métricas persistidas (R5/C3 de seguimiento-baches-consistency, D5):
 * /seguimiento lo activa; /members/baches conserva el ocultamiento previo.
 */
import { useState } from "react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { BachePersonDialog } from "@/components/feature/pm-dashboard/detail-dialogs"
import { formatBacheMinutes } from "@/lib/domain/baches"
import { formatInitiativeTaskSummary } from "@/lib/domain/initiative-totals"
import { formatDuration } from "@/components/feature/seguimiento/format"
import type { BacheInitiativeMetricGroup } from "@/lib/services/baches-metrics"

type Drill = {
  taskId: string
  taskTitle: string
  memberId: string
  personId: string | null
  personName: string
}

function Metric({ label, value, hint }: { label: string; value: string; hint?: string }) {
  const title = hint ? `${label} — ${hint}: ${value}` : `${label}: ${value}`
  return (
    <span className="min-w-0 text-right" title={title}>
      <span className="block text-[10px] uppercase tracking-wide text-muted-foreground">{label}</span>
      <span className="block truncate text-sm font-semibold tabular-nums text-foreground" title={value}>
        {value}
      </span>
    </span>
  )
}

export function BachesInitiativeMetrics({
  groups,
  desde,
  hasta,
  showEmpty = false,
}: {
  groups: BacheInitiativeMetricGroup[]
  desde: string
  hasta: string
  /**
   * Opt-in (R5/C3, D5): sin métricas persistidas, mostrar un estado "sin datos"
   * visible en vez de ocultar la sección. Default false → /members/baches y
   * /pm/seguimiento/baches quedan idénticos (ocultan la sección vacía).
   */
  showEmpty?: boolean
}) {
  const [drill, setDrill] = useState<Drill | null>(null)
  // Reglas de Hooks: el early return va DESPUÉS de useState (siempre se llama).
  if (groups.length === 0 && !showEmpty) return null

  return (
    <section aria-label="Promedios por iniciativa" className="space-y-4">
      <div className="flex items-baseline justify-between gap-3 border-b border-foreground/10 pb-2">
        <h2 className="text-lg font-semibold tracking-tight text-foreground">Promedios por iniciativa</h2>
        <p className="shrink-0 text-xs text-muted-foreground">
          Histórico completo · tareas realizadas y tiempos promedio
        </p>
      </div>

      {groups.length === 0 ? (
        <AppleCard>
          <p className="py-6 text-center text-sm text-muted-foreground">
            Sin datos todavía — los promedios aparecen con la primera sincronización.
          </p>
        </AppleCard>
      ) : null}

      {groups.map((group) => (
        <AppleCard key={group.taskId}>
          <AppleCardHeader>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <AppleCardTitle>{group.taskTitle}</AppleCardTitle>
                <AppleCardDescription>
                  {group.users.length} {group.users.length === 1 ? "usuario" : "usuarios"} con actividad registrada
                  {" · "}
                  {formatInitiativeTaskSummary(group.users)}
                </AppleCardDescription>
              </div>
              <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                {group.source === "supabase" ? "Plataforma" : "Planilla"}
              </Badge>
            </div>
          </AppleCardHeader>
          <ul className="divide-y divide-foreground/5">
            {group.users.map((user) => {
              const canOpen = user.memberId !== "" || user.personId !== null
              return (
                <li key={user.userKey} className="flex flex-wrap items-center gap-x-4 gap-y-2 py-2.5">
                  <span className="min-w-0 flex-1 basis-40 truncate text-sm font-medium text-foreground">
                    {user.displayName}
                  </span>
                  <div className="grid w-full min-w-0 grid-cols-2 gap-x-4 gap-y-1 sm:w-auto sm:grid-cols-4">
                    <Metric label="Tareas" value={String(user.tasksDone)} />
                    <Metric
                      label="Prom. tarea"
                      value={formatDuration(user.avgTaskSeconds)}
                      hint="promedio por tarea"
                    />
                    <Metric
                      label="Bache"
                      value={formatBacheMinutes(user.bacheSeconds)}
                      hint="baches de 10 min o más del histórico, antes de justificar"
                    />
                    <Metric
                      label="Prom. bache"
                      value={formatBacheMinutes(user.avgBacheSeconds)}
                      hint="promedio por día CON bache (no por día trabajado)"
                    />
                  </div>
                  {canOpen ? (
                    <span className="basis-full sm:basis-auto sm:shrink-0">
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        className="h-7 text-xs"
                        onClick={() =>
                          setDrill({
                            taskId: group.taskId,
                            taskTitle: group.taskTitle,
                            memberId: user.memberId,
                            personId: user.personId,
                            personName: user.displayName,
                          })
                        }
                      >
                        Ver baches
                      </Button>
                    </span>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </AppleCard>
      ))}

      <BachePersonDialog
        open={drill !== null}
        onOpenChange={(open) => {
          if (!open) setDrill(null)
        }}
        personName={drill?.personName ?? ""}
        initiativeTitle={drill?.taskTitle ?? ""}
        taskId={drill?.taskId ?? ""}
        memberId={drill?.memberId ?? ""}
        personId={drill?.personId ?? null}
        desde={desde}
        hasta={hasta}
      />
    </section>
  )
}
