"use client"

import { useMemo, useState, useTransition } from "react"
import {
  CheckCircle2Icon,
  CircleIcon,
  ExternalLinkIcon,
  FingerprintIcon,
  GlobeIcon,
  Loader2Icon,
  LockIcon,
  MonitorIcon,
  TriangleAlertIcon,
  UserRoundIcon,
} from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { IpProvidersLine } from "@/components/feature/ip-providers"
import { IpRiskBadge } from "@/components/feature/ip-risk-badge"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { getDaySummaryAction, getPmUserDayAction } from "@/lib/actions/daily-tasks"
import { toArgDate, toArgTime, todayISO } from "@/lib/domain/date"
import type { IpRisk } from "@/lib/domain/ip-intel"
import type { DaySummary } from "@/lib/services/daily-tasks"

type PmUserDayData = {
  personName: string
  attendance: Array<{ memberId: string; memberName: string; markedAt: string | null }>
  accessLogs: Array<{
    loggedInAt: string
    location: string | null
    ip: string | null
    matched: boolean
    ipRisk: IpRisk | null
    ipIsProxy: boolean | null
    /** Ambos proveedores de geolocalización (IPinfo + ipwho.is). */
    ipCountry: string | null
    ipAsn: string | null
    ipOrg: string | null
    ipwhoCountry: string | null
    ipwhoAsn: string | null
    ipwhoOrg: string | null
    ipwhoLocation: string | null
  }>
}

/**
 * Vista PM de tareas diarias (spec 4.3): SOLO lectura con filtro por
 * célula. Muestra el MISMO resumen del supervisor (fecha + aperturas) y
 * además combina asistencias + logs de acceso: click en una persona →
 * modal con sus marcas del día y su actividad de login.
 */
export function DailyTaskPmView({
  initialSummary,
  celulas,
  celulaByPerson,
}: {
  initialSummary: DaySummary
  celulas: string[]
  celulaByPerson: Record<string, string[]>
}) {
  const [date, setDate] = useState(initialSummary.assignDate || todayISO())
  const [summary, setSummary] = useState(initialSummary)
  const [celula, setCelula] = useState<string>("")
  const [isPending, startTransition] = useTransition()
  const [detail, setDetail] = useState<null | { personId: string; personName: string }>(null)
  const [detailData, setDetailData] = useState<PmUserDayData | null>(null)
  const [isDetailLoading, startDetail] = useTransition()

  function load(nextDate: string) {
    if (!nextDate) return
    setDate(nextDate)
    setDetail(null)
    startTransition(async () => {
      const result = await getDaySummaryAction(nextDate)
      if (result.ok) setSummary(result.data.summary)
      else toast.error(result.error)
    })
  }

  const filtered = useMemo(() => {
    if (!celula) return summary
    return {
      ...summary,
      assignments: summary.assignments.filter((row) => (celulaByPerson[row.personId] ?? []).includes(celula)),
    }
  }, [summary, celula, celulaByPerson])

  function openDetail(personId: string, personName: string) {
    setDetail({ personId, personName })
    setDetailData(null)
    startDetail(async () => {
      const result = await getPmUserDayAction(date, personId)
      if (result.ok) setDetailData(result.data)
      else toast.error(result.error)
    })
  }

  const people = useMemo(() => {
    const seen = new Map<string, string>()
    for (const row of filtered.assignments) {
      if (!seen.has(row.personId)) seen.set(row.personId, row.personName)
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]))
  }, [filtered.assignments])

  return (
    <div className="space-y-4">
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle className="flex items-center gap-2">
              <LockIcon className="size-4 text-muted-foreground" aria-hidden />
              Vista PM — solo lectura
            </AppleCardTitle>
            <AppleCardDescription>
              Podés filtrar por célula y navegar fechas. Click en una persona para ver sus asistencias y accesos del día.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>

        <div className="grid gap-4 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pm-summary-date">Fecha</Label>
            <Input id="pm-summary-date" type="date" value={date} onChange={(e) => load(e.target.value)} />
          </div>
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="pm-celula-filter">Célula</Label>
            <Select value={celula} onValueChange={(value) => setCelula(value ?? "")}>
              <SelectTrigger id="pm-celula-filter" aria-label="Célula" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="">Todas</SelectItem>
                {celulas.map((c) => (
                  <SelectItem key={c} value={c}>
                    {c}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        </div>

        {isPending ? (
          <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden />
        ) : null}
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Resumen del día · {toArgDate(`${date}T12:00:00`)}</AppleCardTitle>
          </div>
        </AppleCardHeader>

        {filtered.assignments.length === 0 ? (
          <p className="py-6 text-center text-sm text-muted-foreground">
            Sin asignaciones para esta fecha{celula ? ` en ${celula}` : ""}.
          </p>
        ) : (
          <div className="grid gap-4 lg:grid-cols-2">
            {people.map(([personId, personName]) => {
              const rows = filtered.assignments.filter((r) => r.personId === personId)
              return (
                <div key={personId} className="rounded-2xl border border-foreground/10 bg-card p-4">
                  <button
                    type="button"
                    onClick={() => openDetail(personId, personName)}
                    className="group flex w-full items-center gap-3 rounded-xl px-2 py-1.5 text-left transition-colors hover:bg-muted/40"
                  >
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-full bg-foreground/5 text-foreground">
                      <UserRoundIcon className="size-4" aria-hidden />
                    </span>
                    <span className="flex min-w-0 flex-1 items-center gap-2">
                      <span className="block truncate text-sm font-medium text-foreground">{personName}</span>
                      {summary.leaveByPerson[personId] ? (
                        <Badge
                          variant="outline"
                          className="shrink-0 border-transparent bg-timeoff-license/10 text-timeoff-license"
                          title={`Licencia oficial: ${summary.leaveByPerson[personId]}`}
                        >
                          Licencia
                        </Badge>
                      ) : null}
                      {summary.sanctionedByPerson[personId] ? (
                        <Badge
                          variant="outline"
                          className="shrink-0 border-transparent bg-timeoff-sanction/10 text-timeoff-sanction"
                          title="Sanción vigente en la fecha"
                        >
                          Sanción
                        </Badge>
                      ) : null}
                      <span className="block text-xs text-muted-foreground">
                        {rows.length} tarea{rows.length === 1 ? "" : "s"}
                      </span>
                    </span>
                    <span className="rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors group-hover:bg-foreground/10 group-hover:text-foreground">
                      Ver día
                    </span>
                  </button>

                  <ul className="mt-1.5 space-y-1.5 pl-11">
                    {rows.map((row) => {
                      const opened = row.firstOpenedAt !== null
                      return (
                        <li key={row.assignmentId} className="flex flex-wrap items-center gap-2">
                          {opened ? (
                            <CheckCircle2Icon className="size-4 shrink-0 text-green-700 dark:text-green-400" aria-hidden />
                          ) : (
                            <CircleIcon className="size-4 shrink-0 text-muted-foreground/40" aria-hidden />
                          )}
                          <span className="min-w-0 flex-1 truncate text-sm text-foreground">{row.taskTitle}</span>
                          {opened ? (
                            <Badge variant="outline" className="bg-green-500/10 text-green-700 dark:bg-green-400/15 dark:text-green-300">
                              Abrió a las {toArgTime(new Date(row.firstOpenedAt!))}
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="bg-muted text-muted-foreground">
                              No la abrió
                            </Badge>
                          )}
                          {row.linkChanged ? (
                            <span
                              className="inline-flex items-center gap-1 rounded-full bg-amber-500/10 px-2 py-0.5 text-xs font-medium text-amber-700 dark:bg-amber-400/15 dark:text-amber-300"
                              title="El link del banco cambió después de asignar: la persona sigue viendo el original."
                            >
                              <TriangleAlertIcon className="size-3" aria-hidden />
                              link cambiado
                            </span>
                          ) : null}
                          {row.assignedByName ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <span
                                    className="inline-flex items-center text-muted-foreground/60 transition-colors hover:text-muted-foreground"
                                    aria-label={`Asignado por ${row.assignedByName}`}
                                  />
                                }
                              >
                                <UserRoundIcon className="size-3.5" aria-hidden />
                              </TooltipTrigger>
                              <TooltipContent>Asignado por {row.assignedByName}</TooltipContent>
                            </Tooltip>
                          ) : null}
                          <a
                            href={row.linkSnapshot}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="inline-flex items-center gap-1 text-xs font-medium text-primary hover:underline"
                          >
                            <ExternalLinkIcon className="size-3" aria-hidden />
                            Abrir
                          </a>
                        </li>
                      )
                    })}
                  </ul>
                </div>
              )
            })}
          </div>
        )}
      </AppleCard>

      {/* Modal: asistencias + accesos de la persona ese día */}
      <Dialog open={detail !== null} onOpenChange={(open) => !open && setDetail(null)}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{detail?.personName ?? "Persona"}</DialogTitle>
            <DialogDescription>
              Actividad de {detail?.personName ?? "esta persona"} el {detail ? toArgDate(`${date}T12:00:00`) : ""}.
            </DialogDescription>
          </DialogHeader>

          {isDetailLoading && !detailData ? (
            <div className="flex justify-center py-8">
              <Loader2Icon className="size-5 motion-safe:animate-spin motion-reduce:animate-none text-muted-foreground" aria-hidden />
            </div>
          ) : detailData ? (
            <div className="space-y-5">
              <section>
                <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <FingerprintIcon className="size-3.5" aria-hidden /> Asistencias
                </h3>
                {detailData.attendance.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Sin marcas de asistencia este día.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {detailData.attendance.map((a) => (
                      <li key={a.memberId} className="flex items-center justify-between rounded-xl bg-muted/40 px-3 py-2 text-sm">
                        <span className="font-medium text-foreground">{a.memberName}</span>
                        <span className="inline-flex items-center gap-1 text-xs tabular-nums text-muted-foreground">
                          <CheckCircle2Icon className="size-3.5 text-green-700 dark:text-green-400" aria-hidden />
                          {a.markedAt ? `Marcó a las ${a.markedAt}` : "Marcada"}
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section>
                <h3 className="mb-2 flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                  <MonitorIcon className="size-3.5" aria-hidden /> Accesos
                </h3>
                {detailData.accessLogs.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Sin accesos registrados este día.</p>
                ) : (
                  <ul className="space-y-1.5">
                    {detailData.accessLogs.map((l, i) => (
                      <li key={i} className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-muted/40 px-3 py-2 text-sm">
                        <span className="inline-flex items-center gap-1.5 tabular-nums text-foreground">
                          <MonitorIcon className="size-3.5 text-muted-foreground" aria-hidden />
                          {toArgTime(new Date(l.loggedInAt))}
                        </span>
                        <span className="inline-flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
                          <GlobeIcon className="size-3.5" aria-hidden />
                          {l.location ? `${l.location} · IP ${l.ip ?? "—"}` : l.ip ?? "sin IP"}
                        </span>
                        <IpRiskBadge risk={l.ipRisk} isProxy={l.ipIsProxy} />
                        <IpProvidersLine log={l} className="basis-full" />
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          ) : null}

          <div className="flex justify-end">
            <Button variant="outline" onClick={() => setDetail(null)}>
              Cerrar
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
