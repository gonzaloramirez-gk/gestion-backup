import { useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { AlertTriangleIcon, InfoIcon, TimerIcon, UserXIcon } from "lucide-react"
import { toast } from "sonner"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card"
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { NativeSelect } from "@/components/ui/native-select"
import { ScrollArea } from "@/components/ui/scroll-area"
import { LONG_BACHE_MINUTES, bacheTone } from "@/lib/domain/baches"
import { ATTENDANCE_JUSTIFICATION_TYPE_LABEL } from "@/lib/domain/attendance"
import type {
  GapInitiativeInsight,
  GapMemberLeader,
  PmDashboardData,
  PmFilters,
  TopBacheRow,
} from "@/lib/services/pm-dashboard"
import { cn } from "@/lib/utils"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { AbsenceJustificationDialog, JustificationDetail } from "@/components/feature/absence-justification-dialog"
import {
  pmJustifyAbsenceAction,
  pmJustifyLateAction,
  pmMarkAttendanceAction,
  pmUnjustifyAbsenceAction,
  pmUnjustifyLateAction,
} from "@/lib/actions/attendance"
import { PmChart } from "./mono-charts"
import { AccessDayDialog, BachePersonDialog } from "./detail-dialogs"

/** 09:30 ART — mismo umbral LATE_LOGIN_THRESHOLD que aplica el service. */
const LATE_THRESHOLD_MINUTES = 9 * 60 + 30

function minutesLate(time: string): number | null {
  const [hours, minutes] = time.split(":").map(Number)
  if (Number.isNaN(hours) || Number.isNaN(minutes)) return null
  return hours * 60 + minutes - LATE_THRESHOLD_MINUTES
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

/**
 * Minutos con split justificado (spec V1): sin justificar en rojo +
 * justificados en azul, inline sin modal. Azul pleno + chip solo cuando
 * TODO está justificado (regla `bacheTone` del dominio).
 */
function JustifiedMinutes({ justified, unjustified }: { justified: number; unjustified: number }) {
  const tone = bacheTone(justified, unjustified)
  if (justified <= 0) {
    return (
      <span className="shrink-0 text-sm font-semibold tabular-nums text-destructive">{unjustified}′</span>
    )
  }
  return (
    <span className="flex shrink-0 items-center gap-1.5">
      {unjustified > 0 ? (
        <span className="text-sm font-semibold tabular-nums text-destructive" title="Minutos sin justificar">
          {unjustified}′
        </span>
      ) : null}
      <span
        className="text-sm font-semibold tabular-nums text-blue-600 dark:text-blue-400"
        title="Minutos justificados"
      >
        {tone === "justified" ? `${justified}′` : `+${justified}′`}
      </span>
      {tone === "justified" ? (
        <span className="rounded-full bg-blue-500/10 px-2 py-0.5 text-[10px] font-medium text-blue-600 dark:text-blue-400">
          Justificado
        </span>
      ) : null}
    </span>
  )
}

/** Jornada ART de un ISO (misma convención que el resto del dashboard: corte 08:00 ART = 11:00 UTC). */
function artDayOf(iso: string): string {
  return new Date(new Date(iso).getTime() - 11 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

/**
 * M1 — Logins tardíos como lista refinada (sin chart, por decisión de
 * producto): avatar con iniciales, hora destacada y minutos de atraso.
 * Click en una fila → respaldo: todos los accesos de esa persona ese día.
 *
 * Click derecho → justificar el ingreso tardío (tipo + texto libre, migration
 * 110). Una tardanza justificada deja de contar (no baja la puntualidad) pero
 * queda visible marcada.
 */
export function LateLoginsCard({
  lateLogins,
  accessLogs,
}: {
  lateLogins: PmDashboardData["redZone"]["lateLogins"]
  accessLogs: PmDashboardData["accessLogs"]
}) {
  type LateJustification = NonNullable<PmDashboardData["redZone"]["lateLogins"][number]["justification"]>
  const router = useRouter()
  const [, startTransition] = useTransition()
  const keyOf = (personId: string, date: string) => `${personId}|${date}`
  const [justified, setJustified] = useState<Record<string, LateJustification>>(() =>
    Object.fromEntries(
      lateLogins
        .filter((row) => row.justification)
        .map((row) => [keyOf(row.personId, row.date), row.justification!]),
    ),
  )
  const [justifyRow, setJustifyRow] = useState<{ personId: string; personName: string; date: string } | null>(null)
  const [detailRow, setDetailRow] = useState<{ personName: string; justification: LateJustification } | null>(null)
  const [selected, setSelected] = useState<{
    personId: string
    date: string
    personName: string
  } | null>(null)

  function refresh() {
    startTransition(() => router.refresh())
  }

  function removeJustification(row: PmDashboardData["redZone"]["lateLogins"][number]) {
    const key = keyOf(row.personId, row.date)
    setJustified((current) => {
      const next = { ...current }
      delete next[key]
      return next
    })
    startTransition(async () => {
      const result = await pmUnjustifyLateAction(row.personId, row.date)
      if (result.ok) {
        toast.success("Justificación quitada")
        refresh()
      } else {
        setJustified((current) => {
          const previous = justified[key]
          return previous ? { ...current, [key]: previous } : current
        })
        toast.error(result.error)
      }
    })
  }

  async function submitJustification(
    person: { personId: string; personName: string; date: string },
    motive: string,
  ) {
    const key = keyOf(person.personId, person.date)
    const result = await pmJustifyLateAction(person.personId, person.date, motive)
    if (result.ok) {
      setJustified((current) => ({
        ...current,
        [key]: {
          id: `local-${key}`,
          memberId: "",
          date: person.date,
          kind: "late",
          type: null,
          motive,
          authorUserId: "",
          createdAt: new Date().toISOString(),
          authorName: null,
        },
      }))
      toast.success("Ingreso tardío justificado")
      refresh()
      return { ok: true as const }
    }
    toast.error(result.error)
    return { ok: false as const, error: result.error }
  }

  const pendingCount = lateLogins.filter((row) => !justified[keyOf(row.personId, row.date)]).length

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
          hint="Primer ingreso después de 09:30 ART"
          count={pendingCount}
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
                  const justification = justified[keyOf(row.personId, row.date)]
                  return (
                    <li key={`${row.personId}-${row.date}`}>
                      <ContextMenu>
                        <ContextMenuTrigger
                          render={
                            <button
                              type="button"
                              onClick={() =>
                                setSelected({
                                  personId: row.personId,
                                  date: row.date,
                                  personName: row.personName ?? row.personId,
                                })
                              }
                              className="flex w-full cursor-pointer items-center gap-3 rounded-xl px-1 py-2.5 text-left transition-colors hover:bg-muted/50"
                            />
                          }
                        >
                          <PersonAvatar
                            name={row.personName ?? row.personId}
                            picture={row.picture}
                            className="size-9 text-[11px]"
                          />
                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center gap-2">
                              <span className="block truncate text-sm font-medium text-foreground">
                                {row.personName ?? row.personId}
                              </span>
                              {justification ? (
                                <Badge
                                  variant="outline"
                                  className="shrink-0 border-transparent bg-sky-500/10 text-sky-700 dark:text-sky-300"
                                  title="Ingreso tardío justificado"
                                >
                                  Justificado
                                </Badge>
                              ) : null}
                            </span>
                            <span className="flex items-center gap-1.5 truncate text-xs text-muted-foreground">
                              {row.date}
                              <span className="text-foreground/20">·</span>
                              <CelulaBadge celula={row.celula} />
                            </span>
                            {justification ? (
                              <span className="mt-0.5 block truncate text-xs text-muted-foreground">{justification.motive}</span>
                            ) : null}
                          </span>
                          <span className="shrink-0 text-right">
                            <span className="block text-sm font-semibold tabular-nums text-foreground">
                              {row.time}
                            </span>
                            {late !== null && late > 0 ? (
                              <span
                                className={cn(
                                  "block text-[11px] font-medium tabular-nums",
                                  justification ? "text-muted-foreground line-through" : "text-destructive",
                                )}
                              >
                                +{late} min
                              </span>
                            ) : null}
                          </span>
                        </ContextMenuTrigger>
                        <ContextMenuContent className="w-56">
                          <ContextMenuItem
                            onClick={() =>
                              setJustifyRow({
                                personId: row.personId,
                                personName: row.personName ?? row.personId,
                                date: row.date,
                              })
                            }
                          >
                            {justification ? "Editar justificación" : "Justificar ingreso tardío"}
                          </ContextMenuItem>
                          {justification ? (
                            <>
                              <ContextMenuSeparator />
                              <ContextMenuItem
                                onClick={() =>
                                  setDetailRow({
                                    personName: row.personName ?? row.personId,
                                    justification,
                                  })
                                }
                              >
                                <InfoIcon className="size-4" aria-hidden />
                                Ver detalle
                              </ContextMenuItem>
                              <ContextMenuItem variant="destructive" onClick={() => removeJustification(row)}>
                                Quitar justificación
                              </ContextMenuItem>
                            </>
                          ) : null}
                        </ContextMenuContent>
                      </ContextMenu>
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

      {justifyRow ? (
        <AbsenceJustificationDialog
          key={`${justifyRow.personId}-${justifyRow.date}`}
          open
          onOpenChange={(open) => !open && setJustifyRow(null)}
          subjectName={justifyRow.personName}
          title="Justificar ingreso tardío"
          description={null}
          showType={false}
          initialMotive={justified[keyOf(justifyRow.personId, justifyRow.date)]?.motive ?? ""}
          onSubmit={(_type, motive) => submitJustification(justifyRow, motive)}
        />
      ) : null}

      {detailRow ? (
        <Dialog open onOpenChange={(open) => !open && setDetailRow(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Detalle del ingreso tardío</DialogTitle>
              <DialogDescription>{detailRow.personName}</DialogDescription>
            </DialogHeader>
            <JustificationDetail justification={detailRow.justification} />
            <DialogFooter>
              <Button variant="outline" onClick={() => setDetailRow(null)}>
                Cerrar
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </>
  )
}

/**
 * Ausentes del día (spec 2026-09): personas del roster que NO ingresaron
 * sesión en la fecha filtrada. Click derecho sobre una fila: marcar
 * asistencia, justificar la inasistencia (tipo + texto libre) o ver/quitar la
 * justificación (migration 109).
 */
export function AusentesCard({
  ausentes,
  date,
}: {
  ausentes: PmDashboardData["ausentes"]
  /** Fecha ART del filtro (columna justificada por las acciones). */
  date: string
}) {
  type AusenteJustification = NonNullable<PmDashboardData["ausentes"][number]["justification"]>
  const router = useRouter()
  const [, startTransition] = useTransition()
  // Justificaciones locales (optimistas) indexadas por personId.
  const [justified, setJustified] = useState<Record<string, AusenteJustification>>(() =>
    Object.fromEntries(
      ausentes.filter((row) => row.justification).map((row) => [row.personId, row.justification!]),
    ),
  )
  const [justifyPerson, setJustifyPerson] = useState<{ id: string; name: string } | null>(null)
  const [detailPerson, setDetailPerson] = useState<{ name: string; justification: AusenteJustification } | null>(null)

  function refresh() {
    startTransition(() => router.refresh())
  }

  function markPresent(row: PmDashboardData["ausentes"][number]) {
    startTransition(async () => {
      const result = await pmMarkAttendanceAction(row.personId, date)
      if (result.ok) {
        toast.success(`${row.personName} marcado como presente`)
        refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  function removeJustification(row: PmDashboardData["ausentes"][number]) {
    setJustified((current) => {
      const next = { ...current }
      delete next[row.personId]
      return next
    })
    startTransition(async () => {
      const result = await pmUnjustifyAbsenceAction(row.personId, date)
      if (result.ok) {
        toast.success("Justificación quitada")
        refresh()
      } else {
        setJustified((current) => {
          const previous = justified[row.personId]
          return previous ? { ...current, [row.personId]: previous } : current
        })
        toast.error(result.error)
      }
    })
  }

  async function submitJustification(
    person: { id: string; name: string },
    type: NonNullable<AusenteJustification["type"]>,
    motive: string,
  ) {
    const result = await pmJustifyAbsenceAction(person.id, date, type, motive)
    if (result.ok) {
      setJustified((current) => ({
        ...current,
        [person.id]: {
          id: `local-${person.id}`,
          memberId: "",
          date,
          kind: "absence",
          type,
          motive,
          authorUserId: "",
          createdAt: new Date().toISOString(),
          authorName: null,
        },
      }))
      toast.success("Inasistencia justificada")
      refresh()
      return { ok: true as const }
    }
    toast.error(result.error)
    return { ok: false as const, error: result.error }
  }

  return (
    <Card className="flex h-[528px] flex-col overflow-hidden">
      <BlockHeader
        icon={UserXIcon}
        title="Ausentes"
        hint="Sin sesión ni marcación en la fecha"
        count={ausentes.length}
        tone="amber"
      />
      <CardContent className="flex min-h-0 flex-1 flex-col pt-0">
        {ausentes.length === 0 ? (
          <EmptyNote text="Todos ingresaron. Bien ahí." />
        ) : (
          <ScrollArea className="min-h-0 max-h-full flex-1">
            <ul className="divide-y divide-foreground/5 pr-1">
              {ausentes.map((row) => {
                const justification = justified[row.personId]
                return (
                  <li key={row.personId}>
                    <ContextMenu>
                      <ContextMenuTrigger
                        render={
                          <div className="flex w-full cursor-context-menu items-center gap-3 rounded-xl px-1 py-2.5" />
                        }
                      >
                        <PersonAvatar
                          name={row.personName}
                          picture={row.picture}
                          className="size-9 text-[11px]"
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="block truncate text-sm font-medium text-foreground">{row.personName}</span>
                            {justification ? (
                              <Badge
                                variant="outline"
                                className="shrink-0 border-transparent bg-amber-500/10 text-amber-700 dark:text-amber-300"
                                title="Inasistencia justificada"
                              >
                                {justification.type
                                  ? ATTENDANCE_JUSTIFICATION_TYPE_LABEL[justification.type]
                                  : "Justificada"}
                              </Badge>
                            ) : null}
                            {row.onLeave ? (
                              <Badge
                                variant="outline"
                                className="shrink-0 border-transparent bg-timeoff-license/10 text-timeoff-license"
                                title="Licencia oficial de PeopleForce"
                              >
                                Licencia
                              </Badge>
                            ) : null}
                            {row.onSanction ? (
                              <Badge
                                variant="outline"
                                className="shrink-0 border-transparent bg-timeoff-sanction/10 text-timeoff-sanction"
                                title="Sanción vigente en la fecha"
                              >
                                Sanción
                              </Badge>
                            ) : null}
                          </span>
                          {justification ? (
                            <span className="mt-0.5 block truncate text-xs text-muted-foreground">{justification.motive}</span>
                          ) : null}
                        </span>
                        <CelulaBadge celula={row.celula} />
                      </ContextMenuTrigger>
                      <ContextMenuContent className="w-56">
                        <ContextMenuItem onClick={() => markPresent(row)}>Marcar asistencia</ContextMenuItem>
                        <ContextMenuItem onClick={() => setJustifyPerson({ id: row.personId, name: row.personName })}>
                          {justification ? "Editar justificación" : "Justificar inasistencia"}
                        </ContextMenuItem>
                        {justification ? (
                          <>
                            <ContextMenuSeparator />
                            <ContextMenuItem
                              onClick={() => setDetailPerson({ name: row.personName, justification })}
                            >
                              <InfoIcon className="size-4" aria-hidden />
                              Ver detalle
                            </ContextMenuItem>
                            <ContextMenuItem variant="destructive" onClick={() => removeJustification(row)}>
                              Quitar justificación
                            </ContextMenuItem>
                          </>
                        ) : null}
                      </ContextMenuContent>
                    </ContextMenu>
                  </li>
                )
              })}
            </ul>
          </ScrollArea>
        )}
      </CardContent>

      {justifyPerson ? (
        <AbsenceJustificationDialog
          key={justifyPerson.id}
          open
          onOpenChange={(open) => !open && setJustifyPerson(null)}
          subjectName={justifyPerson.name}
          initialType={justified[justifyPerson.id]?.type ?? "license"}
          initialMotive={justified[justifyPerson.id]?.motive ?? ""}
          onSubmit={(type, motive) => submitJustification(justifyPerson, type ?? "license", motive)}
        />
      ) : null}

      {detailPerson ? (
        <Dialog open onOpenChange={(open) => !open && setDetailPerson(null)}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Detalle de la ausencia</DialogTitle>
              <DialogDescription>{detailPerson.name}</DialogDescription>
            </DialogHeader>
            <JustificationDetail justification={detailPerson.justification} />
            <DialogFooter>
              <Button variant="outline" onClick={() => setDetailPerson(null)}>
                Cerrar
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : null}
    </Card>
  )
}

/** Segmentos del donut por persona: top 6 + "Otras" agrupando el resto. */
const DONUT_TOP_PEOPLE = 6
/**
 * M6 — Ranking de baches rework (spec 2026-09):
 *  - DEFAULT: "general" — top de los baches MÁS GRANDES sin filtrar por
 *    iniciativa, mostrando persona + iniciativa del bache + minutos + fecha.
 *  - Con el selector: el ranking "para adentro" de UNA iniciativa — torta de
 *    tiempo inactivo por persona, métricas y top 10 personas (nombre y
 *    célula), como estaba.
 * Click en una fila/segmento → respaldo: ventanas de bache de esa persona.
 */
export function GapsRankingCard({
  insights,
  topBaches,
  iniciativas,
  filters,
}: {
  insights: GapInitiativeInsight[]
  topBaches: TopBacheRow[]
  /** TODAS las iniciativas (Sheets + Supabase) — el selector las lista todas,
   * tengan o no baches grandes (spec 2026-09). */
  iniciativas: PmDashboardData["iniciativas"]
  filters: PmFilters
}) {
  const [selectedKey, setSelectedKey] = useState<string>("general")
  const [selectedLeader, setSelectedLeader] = useState<GapMemberLeader | null>(null)
  const [selectedBache, setSelectedBache] = useState<TopBacheRow | null>(null)

  // Insight de la iniciativa seleccionada (si tiene baches): sheets usa el
  // taskId crudo; supabase usa "supabase:<schemaId>" como key directa.
  const selected = insights.find((insight) =>
    selectedKey.startsWith("sheets:") ? insight.taskId === selectedKey.slice("sheets:".length) : insight.taskId === selectedKey,
  ) ?? null

  /** Una fila es clickeable si tiene memberId (sheets) O personId (Supabase):
   * ambas variantes abren ventanas + justificación en el diálogo. */
  const clickable = (memberId: string, personId?: string | null): boolean =>
    memberId !== "" || Boolean(personId?.trim())

  const { donutSegments, segmentLeaders } = (() => {
    if (!selected) return { donutSegments: [], segmentLeaders: [] as Array<GapMemberLeader | null> }
    const top = selected.leaders.slice(0, DONUT_TOP_PEOPLE)
    const rest = selected.leaders.slice(DONUT_TOP_PEOPLE)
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
  const dialogTarget = selectedBache && clickable(selectedBache.memberId, selectedBache.personId)
    ? {
        personName: selectedBache.personName,
        initiativeTitle: selectedBache.title,
        taskId: selectedBache.taskId,
        memberId: selectedBache.memberId,
        personId: selectedBache.personId ?? null,
      }
    : selectedLeader && selected && clickable(selectedLeader.memberId, selectedLeader.personId)
      ? {
          personName: selectedLeader.personName,
          initiativeTitle: selected.title,
          taskId: selected.taskId,
          memberId: selectedLeader.memberId,
          personId: selectedLeader.personId ?? null,
        }
      : null

  return (
    <>
      <Card className="flex h-[528px] flex-col overflow-hidden">
        <BlockHeader
          icon={TimerIcon}
          title="Baches"
          hint={
            selected
              ? `Tiempo inactivo por persona en ${selected.title}`
              : "Top de los baches más grandes · todas las iniciativas"
          }
          count={selected ? insights.length : topBaches.length}
          tone="destructive"
        />
        <CardContent className="flex min-h-0 flex-1 flex-col gap-3 pt-0">
          {/* Selector: general (default) o una iniciativa — TODAS las
              iniciativas (Sheets + Supabase), tengan o no baches. */}
          <NativeSelect
            aria-label="Filtrar baches por iniciativa"
            value={selectedKey}
            onChange={(event) => setSelectedKey(event.target.value)}
            className="w-full"
          >
            <option value="general">Todas las iniciativas (ranking general)</option>
            {iniciativas.map((ini) => (
              <option key={ini.key} value={ini.key}>
                {ini.title}
              </option>
            ))}
          </NativeSelect>

          {selectedKey === "general" ? (
            <div className="flex min-h-0 flex-1 flex-col">
              <p className="mb-1 text-[11px] font-medium tracking-wide text-muted-foreground uppercase">
                Top 10 baches más grandes
              </p>
              {topBaches.length > 0 ? (
                <ScrollArea className="min-h-0 max-h-full flex-1">
                  <ul className="divide-y divide-foreground/5 pr-1">
                    {topBaches.map((bache, rank) => (
                      <li key={`${bache.memberId || bache.personId || bache.personName}-${bache.date}-${bache.taskId}`}>
                        <button
                          type="button"
                          onClick={() => {
                            if (clickable(bache.memberId, bache.personId)) setSelectedBache(bache)
                          }}
                          aria-disabled={!clickable(bache.memberId, bache.personId)}
                          className={cn(
                            "flex w-full items-center gap-3 rounded-lg px-1 py-1.5 text-left transition-colors",
                            clickable(bache.memberId, bache.personId) ? "cursor-pointer hover:bg-muted/50" : "cursor-default",
                          )}
                        >
                          <span
                            className={cn(
                              "flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                              rank === 0
                                ? bacheTone(bache.justifiedMinutes, bache.unjustifiedMinutes) === "justified"
                                  ? "bg-blue-500/10 text-blue-600 dark:text-blue-400"
                                  : "bg-destructive/10 text-destructive"
                                : "bg-muted text-foreground/60",
                            )}
                            aria-hidden
                          >
                            {rank + 1}
                          </span>
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-medium text-foreground">
                              {bache.personName}
                            </span>
                            <span className="block truncate text-[11px] text-muted-foreground">
                              {bache.title} · {bache.date}
                            </span>
                          </span>
                          <CelulaBadge celula={bache.celula} />
                          <JustifiedMinutes
                            justified={bache.justifiedMinutes}
                            unjustified={bache.unjustifiedMinutes}
                          />
                        </button>
                      </li>
                    ))}
                  </ul>
                </ScrollArea>
              ) : (
                <EmptyNote text="Sin baches sobre el umbral." />
              )}
            </div>
          ) : !selected ? (
            <EmptyNote text="Sin baches sobre el umbral." />
          ) : (
            <>
              {/* Torta: tiempo inactivo por persona + métricas de la iniciativa */}
              {donutSegments.length === 0 ? (
                <EmptyNote text="Sin tiempo inactivo registrado en esta iniciativa." />
              ) : (
                <div className="grid min-h-[210px] cursor-pointer grid-cols-1 items-center gap-4 sm:grid-cols-[200px_1fr]">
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
                        <li key={leader.memberId || leader.personId || leader.personName}>
                          <button
                            type="button"
                            onClick={() => {
                              if (clickable(leader.memberId, leader.personId)) setSelectedLeader(leader)
                            }}
                            aria-disabled={!clickable(leader.memberId, leader.personId)}
                            className={cn(
                              "flex w-full items-center gap-3 rounded-lg px-1 py-1.5 text-left transition-colors",
                              clickable(leader.memberId, leader.personId) ? "cursor-pointer hover:bg-muted/50" : "cursor-default",
                            )}
                          >
                            <span
                              className={cn(
                                "flex size-6 shrink-0 items-center justify-center rounded-full text-[10px] font-semibold",
                                rank === 0
                                  ? bacheTone(leader.justifiedMinutes, leader.unjustifiedMinutes) === "justified"
                                    ? "bg-blue-500/10 text-blue-600 dark:text-blue-400"
                                    : "bg-destructive/10 text-destructive"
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
                            <JustifiedMinutes
                              justified={leader.justifiedMinutes}
                              unjustified={leader.unjustifiedMinutes}
                            />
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
        open={dialogTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setSelectedLeader(null)
            setSelectedBache(null)
          }
        }}
        personName={dialogTarget?.personName ?? ""}
        initiativeTitle={dialogTarget?.initiativeTitle ?? ""}
        taskId={dialogTarget?.taskId ?? ""}
        memberId={dialogTarget?.memberId ?? ""}
        personId={dialogTarget?.personId ?? null}
        desde={filters.desde}
        hasta={filters.hasta}
      />
    </>
  )
}
