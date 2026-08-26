import { useState } from "react"
import { AlertTriangleIcon, TimerIcon } from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import { ScrollArea } from "@/components/ui/scroll-area"
import { LONG_BACHE_MINUTES } from "@/lib/domain/baches"
import type { GapInitiativeInsight, GapMemberLeader, PmDashboardData, PmFilters } from "@/lib/services/pm-dashboard"
import { cn } from "@/lib/utils"
import { PmChart } from "./mono-charts"
import { AccessDayDialog, BachePersonDialog } from "./detail-dialogs"

/** 09:25 ART — mismo umbral LATE_LOGIN_THRESHOLD que aplica el service. */
const LATE_THRESHOLD_MINUTES = 9 * 60 + 25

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

function BlockHeader({
  icon: Icon,
  title,
  hint,
  count,
  tone,
}: {
  icon: typeof AlertTriangleIcon
  title: string
  hint: string
  count: number
  tone: "destructive" | "amber"
}) {
  return (
    <CardHeader className="pb-3">
      <div className="flex items-center gap-2.5">
        <span
          className={cn(
            "flex size-8 shrink-0 items-center justify-center rounded-lg",
            tone === "destructive"
              ? "bg-destructive/10 text-destructive"
              : "bg-amber-500/10 text-amber-600 dark:text-amber-400",
          )}
        >
          <Icon className="size-4" aria-hidden />
        </span>
        <div className="min-w-0 flex-1">
          <CardTitle className="text-sm font-semibold leading-tight text-foreground">{title}</CardTitle>
          <p className="truncate text-xs text-muted-foreground">{hint}</p>
        </div>
        {count > 0 ? (
          <Badge
            variant={tone === "destructive" ? "destructive" : "default"}
            className="shrink-0 tabular-nums"
          >
            {count}
          </Badge>
        ) : null}
      </div>
    </CardHeader>
  )
}

function EmptyNote({ text }: { text: string }) {
  return <p className="py-10 text-center text-sm text-muted-foreground">{text}</p>
}

/** Jornada ART de un ISO (misma convención que el resto del dashboard). */
function artDayOf(iso: string): string {
  return new Date(new Date(iso).getTime() - 12 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * M1 — Logins tardíos como lista refinada (sin chart, por decisión de
 * producto): avatar con iniciales, hora destacada y minutos de atraso.
 * Click en una fila → respaldo: todos los accesos de esa persona ese día.
 */
export function LateLoginsCard({
  lateLogins,
  accessLogs,
}: {
  lateLogins: PmDashboardData["redZone"]["lateLogins"]
  accessLogs: PmDashboardData["accessLogs"]
}) {
  const [selected, setSelected] = useState<{
    personId: string
    date: string
    personName: string
  } | null>(null)

  const selectedEntries = (() => {
    if (!selected) return []
    const group = accessLogs.find((g) => g.personId === selected.personId)
    if (!group) return []
    return group.entries
      .filter((entry) => artDayOf(entry.loggedInAt) === selected.date)
      .sort((a, b) => a.loggedInAt.localeCompare(b.loggedInAt))
  })()

  return (
    <>
      <Card className="flex h-[528px] flex-col overflow-hidden">
        <BlockHeader
          icon={AlertTriangleIcon}
          title="Logins tardíos"
          hint="Primer ingreso después de 09:25 ART"
          count={lateLogins.length}
          tone="destructive"
        />
        <CardContent className="flex min-h-0 flex-1 flex-col pt-0">
          {lateLogins.length === 0 ? (
            <EmptyNote text="Todos a horario. Bien ahí." />
          ) : (
            <ScrollArea className="min-h-0 max-h-full flex-1">
              <ul className="divide-y divide-foreground/5 pr-1">
                {lateLogins.map((row) => {
                  const late = minutesLate(row.time)
                  return (
                    <li key={`${row.personId}-${row.date}`}>
                      <button
                        type="button"
                        onClick={() =>
                          setSelected({
                            personId: row.personId,
                            date: row.date,
                            personName: row.personName ?? row.personId,
                          })
                        }
                        className="flex w-full items-center gap-3 rounded-xl px-1 py-2.5 text-left transition-colors hover:bg-muted/50"
                      >
                        <span
                          className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-[11px] font-semibold text-foreground/70"
                          aria-hidden
                        >
                          {initials(row.personName)}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium text-foreground">
                            {row.personName ?? row.personId}
                          </span>
                          <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                            {row.date}
                            <span className="text-foreground/20">·</span>
                            <CelulaBadge celula={row.celula} />
                          </span>
                        </span>
                        <span className="shrink-0 text-right">
                          <span className="block text-sm font-semibold tabular-nums text-foreground">
                            {row.time}
                          </span>
                          {late !== null && late > 0 ? (
                            <span className="block text-[11px] font-medium tabular-nums text-destructive">
                              +{late} min
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  )
                })}
              </ul>
            </ScrollArea>
          )}
        </CardContent>
      </Card>

      <AccessDayDialog
        open={selected !== null}
        onOpenChange={(open) => {
          if (!open) setSelected(null)
        }}
        title={selected?.personName ?? ""}
        subtitle={selected ? `Todos sus accesos del ${selected.date}` : undefined}
        entries={selectedEntries}
      />
    </>
  )
}

/** Segmentos del donut por persona: top 6 + "Otras" agrupando el resto. */
const DONUT_TOP_PEOPLE = 6

/**
 * M6 — Baches por iniciativa "para adentro": píldoras para elegir la
 * iniciativa, torta de tiempo inactivo por persona y métricas de jornadas
 * con bache / baches largos (≥ LONG_BACHE_MINUTES). Click en un segmento o
 * en una fila → respaldo: ventanas de bache de → hasta de esa persona.
 */
export function GapsRankingCard({
  insights,
  filters,
}: {
  insights: GapInitiativeInsight[]
  filters: PmFilters
}) {
  const [selectedIndex, setSelectedIndex] = useState(0)
  const [selectedLeader, setSelectedLeader] = useState<GapMemberLeader | null>(null)
  const selected = insights[Math.min(selectedIndex, Math.max(insights.length - 1, 0))] ?? null

  const { donutSegments, segmentLeaders } = (() => {
    if (!selected) return { donutSegments: [], segmentLeaders: [] as Array<GapMemberLeader | null> }
    const top = selected.leaders.slice(0, DONUT_TOP_PEOPLE)
    const rest = selected.leaders.slice(DONUT_TOP_PEOPLE)
    // Pares (segmento, leader) filtrados JUNTOS para no desalinear índices.
    const pairs: Array<{ segment: { name: string; value: number }; leader: GapMemberLeader | null }> =
      top.map((leader) => ({ segment: { name: leader.personName, value: leader.minutes }, leader }))
    const restMinutes = rest.reduce((sum, leader) => sum + leader.minutes, 0)
    if (restMinutes > 0) pairs.push({ segment: { name: `Otras (${rest.length})`, value: restMinutes }, leader: null })
    const visible = pairs.filter((pair) => pair.segment.value > 0)
    return {
      donutSegments: visible.map((pair) => pair.segment),
      segmentLeaders: visible.map((pair) => pair.leader),
    }
  })()

  const topLeaders = selected?.leaders.slice(0, 10) ?? []

  return (
    <>
      <Card className="flex h-[528px] flex-col overflow-hidden">
        <BlockHeader
          icon={TimerIcon}
          title="Baches por iniciativa"
          hint="Tiempo inactivo por persona"
          count={insights.length}
          tone="destructive"
        />
        <CardContent className="flex min-h-0 flex-1 flex-col gap-3 pt-0">
          {insights.length === 0 || !selected ? (
            <EmptyNote text="Sin baches sobre el umbral." />
          ) : (
            <>
              {/* Píldoras de iniciativa (top por minutos) */}
              <div className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                {insights.map((insight, index) => (
                  <button
                    key={insight.taskId}
                    type="button"
                    onClick={() => setSelectedIndex(index)}
                    className={cn(
                      "shrink-0 rounded-full px-3 py-1 text-xs font-medium transition-colors",
                      index === selectedIndex
                        ? "bg-foreground text-background"
                        : "bg-muted/60 text-muted-foreground hover:bg-muted hover:text-foreground",
                    )}
                  >
                    {insight.title.length > 24 ? `${insight.title.slice(0, 23)}…` : insight.title}
                  </button>
                ))}
              </div>

              {/* Torta: tiempo inactivo por persona + métricas de la iniciativa */}
              {donutSegments.length === 0 ? (
                <EmptyNote text="Sin tiempo inactivo registrado en esta iniciativa." />
              ) : (
                <div className="grid min-h-[210px] grid-cols-1 items-center gap-4 sm:grid-cols-[200px_1fr]">
                  <PmChart
                    spec={{
                      kind: "donut",
                      data: donutSegments,
                      onSegmentClick: (_segment, index) => {
                        const leader = segmentLeaders[index]
                        if (leader) setSelectedLeader(leader)
                      },
                    }}
                    height={200}
                  />
                  <dl className="grid grid-cols-2 gap-2">
                    {[
                      { label: "Min. inactivos", value: selected.totalMinutes },
                      { label: "Jornadas c/bache", value: selected.bacheDays },
                      { label: `Baches largos ≥ ${LONG_BACHE_MINUTES}′`, value: selected.longBacheDays },
                      { label: "Personas", value: selected.leaders.length },
                    ].map((stat) => (
                      <div key={stat.label} className="rounded-lg bg-muted/40 px-2.5 py-2">
                        <dt className="text-[10px] leading-tight text-muted-foreground">{stat.label}</dt>
                        <dd className="mt-0.5 text-base font-semibold tabular-nums text-foreground">
                          {stat.value}
                        </dd>
                      </div>
                    ))}
                  </dl>
                </div>
              )}

              {/* Top 10 personas con más baches en la iniciativa — rellena el
                espacio restante y scrollea (el donut ya tiene su lugar). */}
              <div className="flex min-h-0 flex-1 flex-col">
                <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                  Top 10 personas
                </p>
                {topLeaders.length > 0 ? (
                  <ScrollArea className="min-h-0 max-h-full flex-1">
                    <ul className="divide-y divide-foreground/5 pr-1">
                      {topLeaders.map((leader, rank) => (
                        <li key={leader.memberId}>
                          <button
                            type="button"
                            onClick={() => setSelectedLeader(leader)}
                            className="flex w-full items-center gap-3 rounded-lg px-1 py-1.5 text-left transition-colors hover:bg-muted/50"
                          >
                            <span
                              className={cn(
                                "flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                                rank === 0
                                  ? "bg-destructive/10 text-destructive"
                                  : "bg-muted text-foreground/60",
                              )}
                              aria-hidden
                            >
                              {rank + 1}
                            </span>
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium text-foreground">
                                {leader.personName}
                              </span>
                              <span className="block truncate text-[11px] text-muted-foreground">
                                {leader.bacheDays} jornada(s)
                                {leader.longBacheDays > 0 ? ` · ${leader.longBacheDays} larga(s)` : ""}
                              </span>
                            </span>
                            <CelulaBadge celula={leader.celula} />
                            <span className="shrink-0 text-sm font-semibold tabular-nums text-destructive">
                              {leader.minutes}′
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  </ScrollArea>
                ) : (
                  <p className="py-4 text-center text-xs text-muted-foreground">Sin personas con baches.</p>
                )}
              </div>
            </>
          )}
        </CardContent>
      </Card>

      <BachePersonDialog
        open={selectedLeader !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedLeader(null)
        }}
        personName={selectedLeader?.personName ?? ""}
        initiativeTitle={selected?.title ?? ""}
        taskId={selected?.taskId ?? ""}
        memberId={selectedLeader?.memberId ?? ""}
        desde={filters.desde}
        hasta={filters.hasta}
      />
    </>
  )
}
