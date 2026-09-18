"use client"

import Link from "next/link"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { FilterIcon } from "lucide-react"
import type { ActivityDay } from "@/lib/services/supervisor-activity"
import type { JustificationSupervisorGroup } from "@/lib/db/repos/gap-justifications-switch"
import { addDays, todayISO } from "@/lib/domain/date"
import { JustificationsHistory } from "./justifications-history"
import { cn } from "@/lib/utils"

function initials(name: string | null): string {
  if (!name) return "?"
  const parts = name.split(" ").filter(Boolean)
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

export type ActivityTab = "asignaciones" | "justificaciones"

/**
 * Actividad de supervisores — lectura pura sobre el agregado del server
 * (días desc, supervisores por conteo desc, entradas por hora asc). Pestañas
 * por URL (?tab=, Links con aria-current; el server carga solo el tab
 * activo) y filtros fecha/rango vía GET (default hoy): presets Hoy, Última
 * semana y Último mes más el formulario custom desde/hasta.
 */
export function ActivityView({
  days,
  desde,
  hasta,
  justifications = [],
  tab,
}: {
  days: ActivityDay[]
  desde: string
  hasta: string
  justifications?: JustificationSupervisorGroup[]
  tab: ActivityTab
}) {
  const today = todayISO()
  const presets = [
    { key: "hoy", label: "Hoy", desde: today, hasta: today },
    { key: "semana", label: "Última semana", desde: addDays(today, -6), hasta: today },
    { key: "mes", label: "Último mes", desde: addDays(today, -29), hasta: today },
  ]

  return (
    <div className="space-y-6">
      <nav
        aria-label="Secciones de actividad"
        className="inline-flex items-center gap-1 rounded-full border border-foreground/10 bg-card p-1"
      >
        <Link
          href={`/pm/actividad?tab=asignaciones&desde=${desde}&hasta=${hasta}`}
          aria-current={tab === "asignaciones" ? "page" : undefined}
          className={cn(
            "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
            tab === "asignaciones"
              ? "bg-foreground text-background"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Asignaciones
        </Link>
        <Link
          href={`/pm/actividad?tab=justificaciones&desde=${desde}&hasta=${hasta}`}
          aria-current={tab === "justificaciones" ? "page" : undefined}
          className={cn(
            "rounded-full px-3 py-1.5 text-sm font-medium transition-colors",
            tab === "justificaciones"
              ? "bg-foreground text-background"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          Justificaciones
        </Link>
      </nav>

      <form
        method="get"
        action="/pm/actividad"
        className="flex flex-wrap items-end gap-3 rounded-2xl border border-foreground/10 bg-card p-4"
      >
        <input type="hidden" name="tab" value={tab} />
        <div className="space-y-1.5">
          <Label htmlFor="desde" className="text-xs text-muted-foreground">
            Desde
          </Label>
          <Input type="date" id="desde" name="desde" defaultValue={desde} className="w-40" />
        </div>
        <div className="space-y-1.5">
          <Label htmlFor="hasta" className="text-xs text-muted-foreground">
            Hasta
          </Label>
          <Input type="date" id="hasta" name="hasta" defaultValue={hasta} className="w-40" />
        </div>
        <Button type="submit" className="gap-1.5">
          <FilterIcon className="size-4" aria-hidden />
          Aplicar
        </Button>
        <div className="flex flex-wrap items-center gap-1.5 pb-1">
          {presets.map((preset) => {
            const isActive = preset.desde === desde && preset.hasta === hasta
            return (
              <Link
                key={preset.key}
                href={`/pm/actividad?tab=${tab}&desde=${preset.desde}&hasta=${preset.hasta}`}
                aria-current={isActive ? "true" : undefined}
                className={cn(
                  "rounded-full px-2.5 py-1 text-xs font-medium transition-colors",
                  isActive
                    ? "bg-foreground text-background"
                    : "bg-muted/40 text-muted-foreground hover:text-foreground",
                )}
              >
                {preset.label}
              </Link>
            )
          })}
        </div>
      </form>

      {tab === "justificaciones" ? (
        <JustificationsHistory groups={justifications} />
      ) : days.length === 0 ? (
        <AppleCard>
          <p className="py-10 text-center text-sm text-muted-foreground">
            Sin asignaciones en el período.
          </p>
        </AppleCard>
      ) : (
        days.map((day) => (
          <AppleCard key={day.date}>
            <AppleCardHeader>
              <div>
                <AppleCardTitle>
                  {new Date(`${day.date}T12:00:00`).toLocaleDateString("es-AR", {
                    weekday: "long",
                    day: "numeric",
                    month: "short",
                  })}
                </AppleCardTitle>
                <AppleCardDescription>
                  {day.total} asignación{day.total === 1 ? "" : "es"} · {day.supervisors.length} supervisor
                  {day.supervisors.length === 1 ? "" : "es"}
                </AppleCardDescription>
              </div>
            </AppleCardHeader>

            <ul className="divide-y divide-foreground/5">
              {day.supervisors.map((sup) => (
                <li key={sup.supervisorId} className="space-y-2 py-3 first:pt-0 last:pb-0">
                  <div className="flex items-center gap-3">
                    <span
                      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground/70"
                      aria-hidden
                    >
                      {initials(sup.supervisorName)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-semibold text-foreground">{sup.supervisorName}</p>
                      <p className="truncate text-xs tabular-nums text-muted-foreground">
                        {sup.firstAt} → {sup.lastAt}
                      </p>
                    </div>
                    {sup.celula ? (
                      <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
                        {sup.celula}
                      </Badge>
                    ) : null}
                    <span
                      className={cn(
                        "shrink-0 rounded-full px-2.5 py-1 text-xs font-semibold tabular-nums",
                        "bg-foreground text-background",
                      )}
                    >
                      {sup.count} {sup.count === 1 ? "vez" : "veces"}
                    </span>
                  </div>

                  <ul className="ml-12 space-y-1.5">
                    {sup.entries.map((entry, index) => (
                      <li
                        key={`${entry.time}-${entry.taskTitle}-${index}`}
                        className="flex flex-wrap items-baseline gap-x-2 rounded-lg bg-muted/40 px-3 py-2"
                      >
                        <span className="shrink-0 text-xs font-semibold tabular-nums text-foreground">
                          {entry.time}
                        </span>
                        <span className="min-w-0 flex-1 basis-40 truncate text-sm text-foreground">
                          {entry.taskTitle}
                        </span>
                        <span className="w-full text-xs text-muted-foreground">
                          {entry.recipients.map((r) => r.personName).join(", ")}
                        </span>
                      </li>
                    ))}
                  </ul>
                </li>
              ))}
            </ul>
          </AppleCard>
        ))
      )}
    </div>
  )
}
