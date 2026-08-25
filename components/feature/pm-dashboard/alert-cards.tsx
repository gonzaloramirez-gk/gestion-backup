import {
  AlertTriangleIcon,
  ArrowRightIcon,
  MapPinIcon,
  TimerIcon,
  type LucideIcon,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import type { PmDashboardData } from "@/lib/services/pm-dashboard"
import { cn } from "@/lib/utils"
import { PmChart } from "./mono-charts"

type RedZoneProps = {
  redZone: PmDashboardData["redZone"]
}

/** 09:25 ART — mismo umbral LATE_LOGIN_THRESHOLD que aplica el service. */
const LATE_THRESHOLD_MINUTES = 9 * 60 + 25
/** Rojo semántico del dominio (PM_SEMANTIC.late) — métrica "mala". */
const SEMANTIC_BAD = "#ef4444"

function minutesLate(time: string): number | null {
  const [hours, minutes] = time.split(":").map(Number)
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null
  return hours * 60 + minutes - LATE_THRESHOLD_MINUTES
}

function initials(name: string | null): string {
  if (!name) return "?"
  const parts = name.split(" ").filter(Boolean)
  return parts
    .slice(0, 2)
    .map((part) => part[0]?.toUpperCase() ?? "")
    .join("")
}

function CelulaBadge({ celula }: { celula: string | null }) {
  return (
    <Badge variant="outline" className="shrink-0 font-normal text-muted-foreground">
      {celula ?? "Sin célula"}
    </Badge>
  )
}

type Tone = "destructive" | "amber"

const TONE_ICON: Record<Tone, string> = {
  destructive: "bg-destructive/10 text-destructive",
  amber: "bg-amber-500/10 text-amber-600 dark:text-amber-400",
}

function BlockHeader({
  icon: Icon,
  title,
  hint,
  count,
  tone,
}: {
  icon: LucideIcon
  title: string
  hint: string
  count: number
  tone: Tone
}) {
  return (
    <CardHeader className="pb-3">
      <div className="flex items-center gap-2.5">
        <span className={cn("flex size-8 shrink-0 items-center justify-center rounded-xl", TONE_ICON[tone])}>
          <Icon className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <CardTitle className="text-sm font-semibold text-foreground">{title}</CardTitle>
          <p className="truncate text-xs text-muted-foreground">{hint}</p>
        </div>
        {count > 0 ? (
          <Badge variant={tone === "destructive" ? "destructive" : "secondary"} className="shrink-0 tabular-nums">
            {count}
          </Badge>
        ) : null}
      </div>
    </CardHeader>
  )
}

function EmptyNote({ text }: { text: string }) {
  return <p className="py-8 text-center text-sm text-muted-foreground">{text}</p>
}

/**
 * Zona roja del bento — lo malo primero con lenguaje visual: M1 logins
 * tardíos como lista refinada (avatar + atraso en minutos), M2 cambios de
 * ubicación como donut por célula + transiciones previa → nueva, y M6
 * baches como ranking de barras horizontales por minutos sobre el umbral.
 */
export function RedZoneCards({ redZone }: RedZoneProps) {
  // ---- M2 — donut por célula + transiciones ----
  const changesByCelula = new Map<string, number>()
  for (const row of redZone.locationChanges) {
    const key = row.celula ?? "Sin célula"
    changesByCelula.set(key, (changesByCelula.get(key) ?? 0) + 1)
  }
  const changeSegments = [...changesByCelula.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([name, value]) => ({ name, value }))

  // ---- M6 — ranking de barras por minutos ----
  const sortedGaps = [...redZone.gaps].sort((a, b) => b.gapMinutes - a.gapMinutes)
  const topGaps = sortedGaps.slice(0, 10)
  const gapBars = topGaps.map((gap) => ({
    label: gap.title.length > 18 ? `${gap.title.slice(0, 17)}…` : gap.title,
    value: gap.gapMinutes,
  }))
  const totalGapMinutes = sortedGaps.reduce((sum, gap) => sum + gap.gapMinutes, 0)

  return (
    <div className="grid grid-cols-1 gap-3 lg:grid-cols-3">
      {/* M1 — Logins tardíos: lista refinada (sin chart, por decisión de producto) */}
      <Card className="overflow-hidden border-destructive/20">
        <BlockHeader
          icon={AlertTriangleIcon}
          title="Logins tardíos"
          hint="Primer ingreso después de 09:25 ART"
          count={redZone.lateLogins.length}
          tone="destructive"
        />
        <CardContent className="pt-0">
          {redZone.lateLogins.length === 0 ? (
            <EmptyNote text="Todos a horario. Bien ahí." />
          ) : (
            <ul className="max-h-72 divide-y divide-foreground/5 overflow-y-auto pr-1">
              {redZone.lateLogins.map((row) => {
                const late = minutesLate(row.time)
                return (
                  <li key={`${row.personId}-${row.date}`} className="flex items-center gap-3 py-2.5">
                    <span
                      className="flex size-9 shrink-0 items-center justify-center rounded-full bg-destructive/10 text-[11px] font-semibold text-destructive"
                      aria-hidden
                    >
                      {initials(row.personName)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">{row.personName ?? row.personId}</p>
                      <p className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                        {row.date}
                        <span className="text-foreground/20">·</span>
                        <CelulaBadge celula={row.celula} />
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className="text-sm font-semibold tabular-nums text-destructive">{row.time}</p>
                      {late !== null && late > 0 ? (
                        <p className="text-[11px] font-medium tabular-nums text-destructive/70">+{late} min</p>
                      ) : null}
                    </div>
                  </li>
                )
              })}
            </ul>
          )}
        </CardContent>
      </Card>

      {/* M2 — Cambio de ubicación: donut por célula + transiciones */}
      <Card className="overflow-hidden border-amber-500/20">
        <BlockHeader
          icon={MapPinIcon}
          title="Cambio de ubicación"
          hint="Login desde una ubicación no conocida"
          count={redZone.locationChanges.length}
          tone="amber"
        />
        <CardContent className="space-y-3 pt-0">
          {redZone.locationChanges.length === 0 ? (
            <EmptyNote text="Ubicaciones estables." />
          ) : (
            <>
              {changeSegments.length > 1 ? (
                <PmChart spec={{ kind: "donut", data: changeSegments }} height={168} />
              ) : (
                <p className="rounded-xl bg-muted/40 px-3 py-2 text-xs text-muted-foreground">
                  {changeSegments[0]?.value} alerta(s) · {changeSegments[0]?.name}
                </p>
              )}
              <ul className="max-h-44 space-y-1 overflow-y-auto pr-1">
                {redZone.locationChanges.map((row) => (
                  <li key={row.personId} className="flex items-center gap-2.5 rounded-xl px-1 py-1.5 hover:bg-muted/40">
                    <span
                      className="flex size-7 shrink-0 items-center justify-center rounded-full bg-amber-500/15 text-[10px] font-semibold text-amber-600 dark:text-amber-400"
                      aria-hidden
                    >
                      {initials(row.personName)}
                    </span>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-sm font-medium text-foreground">{row.personName ?? row.personId}</p>
                      <p className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                        <span className="truncate">{row.previousLocations.at(-1) ?? "—"}</span>
                        <ArrowRightIcon className="size-3 shrink-0 text-amber-500" aria-hidden />
                        <span className="truncate font-medium text-foreground/80">{row.location ?? "—"}</span>
                      </p>
                    </div>
                  </li>
                ))}
              </ul>
            </>
          )}
        </CardContent>
      </Card>

      {/* M6 — Baches por iniciativa: ranking de barras horizontales */}
      <Card className="overflow-hidden border-destructive/20">
        <BlockHeader
          icon={TimerIcon}
          title="Baches por iniciativa"
          hint="Minutos sobre el umbral, por iniciativa"
          count={sortedGaps.length}
          tone="destructive"
        />
        <CardContent className="space-y-2 pt-0">
          {sortedGaps.length === 0 ? (
            <EmptyNote text="Sin baches sobre el umbral." />
          ) : (
            <>
              <PmChart spec={{ kind: "bar", data: gapBars, colors: [SEMANTIC_BAD], layout: "horizontal" }} height={Math.min(56 * gapBars.length + 24, 240)} />
              {topGaps.length < sortedGaps.length ? (
                <p className="text-center text-[11px] text-muted-foreground">
                  +{sortedGaps.length - topGaps.length} iniciativas más fuera del ranking
                </p>
              ) : null}
              <ul className="max-h-36 space-y-1 overflow-y-auto pr-1">
                {topGaps.map((gap) => (
                  <li key={gap.taskId} className="flex items-center gap-2 rounded-lg px-1 py-1 text-xs hover:bg-muted/40">
                    <span className="size-1.5 shrink-0 rounded-full bg-destructive/60" aria-hidden />
                    <span className="min-w-0 flex-1 truncate font-medium text-foreground/90">{gap.title}</span>
                    <CelulaBadge celula={gap.celula} />
                    <span className="shrink-0 font-semibold tabular-nums text-destructive">{gap.gapMinutes}′</span>
                  </li>
                ))}
              </ul>
              <p className="border-t border-foreground/5 pt-2 text-center text-[11px] tabular-nums text-muted-foreground">
                Total del período:{" "}
                <span className="font-semibold text-destructive">{totalGapMinutes} min</span> en {sortedGaps.length}{" "}
                iniciativa(s)
              </p>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  )
}
