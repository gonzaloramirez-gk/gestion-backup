"use client"

import { useState } from "react"
import Link from "next/link"
import {
  CalendarDaysIcon,
  ChevronLeftIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  FingerprintIcon,
  LayoutGridIcon,
  LuggageIcon,
  MessageSquareTextIcon,
  RefreshCwIcon,
  TargetIcon,
  TriangleAlertIcon,
  UsersIcon,
} from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { StarRating } from "@/components/feature/star-rating"
import { StatusBadge } from "@/components/feature/status-badge"
import { TaskGoalList } from "@/components/feature/task-goal-list"
import { PersonAvatar } from "@/components/feature/person-avatar"
import { useLiveTaskSyncStatuses } from "@/components/feature/live-sync-status"
import { TiptapView } from "@/components/feature/tiptap-view"
import { VacationApprovals } from "@/components/feature/vacation-approvals"
import { VacationConfigForm } from "@/components/feature/vacation-config-form"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { getAttendanceForDateAction } from "@/lib/actions/attendance"
import type {
  Attendance,
  Board,
  Member,
  Task,
  TimeOff,
  TimeOffStatus,
  TimeOffType,
  User,
} from "@/lib/domain"
import type { VacationRequest, VacationUserConfig } from "@/lib/services/vacations"
import { addDays, isISODate, todayISO } from "@/lib/domain/date"
import type { MemberTrackingSummary } from "@/lib/services/tracking"
import type { TaskGoalView } from "@/lib/services/task-sheets"
import { cn } from "@/lib/utils"

const TIME_OFF_LABELS: Record<TimeOffType, string> = {
  vacation: "Vacaciones",
  license: "Licencia",
  sickness: "Enfermedad",
  holiday: "Feriado",
  sanction: "Sanción",
}

const TIME_OFF_STATUS_LABELS: Record<TimeOffStatus, string> = {
  pending: "En revisión",
  approved: "Aprobada",
  rejected: "Rechazada",
}

const TABS = [
  { id: "members", label: "Miembros", icon: UsersIcon },
  { id: "tracking", label: "Seguimientos", icon: MessageSquareTextIcon },
  { id: "calendar", label: "Calendario", icon: CalendarDaysIcon },
  { id: "vacations", label: "Vacaciones", icon: LuggageIcon },
  { id: "attendance", label: "Asistencias", icon: FingerprintIcon },
  { id: "boards", label: "Pizarras", icon: LayoutGridIcon },
  { id: "goals", label: "Objetivos", icon: TargetIcon },
] as const

type TabId = (typeof TABS)[number]["id"]

type PmDrilldownProps = {
  supervisor: User
  summaries: MemberTrackingSummary[]
  metrics: { recordCount: number; averageRating: number | null }
  timeOff: TimeOff[]
  /** Asistencias de hoy (con hora) — el tab de asistencias permite otras fechas. */
  attendanceToday: Attendance[]
  boards: Board[]
  /** Tareas del supervisor con planilla vinculada + sus objetivos (read-only). */
  taskGoals: Array<{ task: Task; views: TaskGoalView[] }>
  /** Solicitudes de vacaciones de la célula (tab Vacaciones). */
  vacations: VacationRequest[]
  /** Config de vacaciones por member (tab Vacaciones). */
  vacationConfigs: Record<string, VacationUserConfig>
}

function formatShortDate(dateISO: string): string {
  return new Date(`${dateISO}T00:00:00`).toLocaleDateString("es-AR", {
    day: "numeric",
    month: "short",
    year: "numeric",
  })
}

function formatSyncDate(isoString: string): string {
  return new Date(isoString).toLocaleString("es-AR", {
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "America/Argentina/Buenos_Aires",
  })
}

function formatDateTime(dateISO: string): string {
  return new Date(dateISO).toLocaleDateString("es-AR", {
    day: "numeric",
    month: "short",
    year: "numeric",
  })
}

function MemberAvatar({ member }: { member: Member }) {
  return (
    <PersonAvatar
      name={member.name}
      picture={member.picture}
      displayColor={member.displayColor}
      className="size-9"
    />
  )
}

function EmptyNote({ text }: { text: string }) {
  return <p className="px-3 py-6 text-center text-sm text-muted-foreground">{text}</p>
}

/**
 * Read-only PM drill-down: one supervisor, all their team data, in tabs.
 * Nothing here mutates — the PM watches, the supervisor acts.
 */
export function PmDrilldown({
  supervisor,
  summaries,
  metrics,
  timeOff,
  attendanceToday,
  boards,
  taskGoals,
  vacations,
  vacationConfigs,
}: PmDrilldownProps) {
  const [tab, setTab] = useState<TabId>("members")
  const liveTaskSyncs = useLiveTaskSyncStatuses()
  // Tab Seguimientos: filtro por miembro ("all" = todos, agrupados).
  const [trackingFilter, setTrackingFilter] = useState<string>("all")
  // Tab Asistencias: fecha seleccionada + registros (hoy llega del server).
  const [attendanceDate, setAttendanceDate] = useState(() => todayISO())
  const [attendanceForDate, setAttendanceForDate] = useState<Attendance[]>(attendanceToday)
  const [attendanceLoading, setAttendanceLoading] = useState(false)

  const members = summaries.map((summary) => summary.member)
  const memberById = new Map(members.map((member) => [member.id, member]))
  const presentMemberIds = attendanceToday.map((entry) => entry.memberId)
  const presentMembers = members.filter((member) => presentMemberIds.includes(member.id))

  const allRecords = summaries
    .flatMap((summary) =>
      summary.records.map((entry) => ({
        member: summary.member,
        record: entry.record,
        evaluations: entry.evaluations,
      })),
    )
    .sort((a, b) => {
      if (a.record.recordDate !== b.record.recordDate) {
        return b.record.recordDate.localeCompare(a.record.recordDate)
      }
      return b.record.createdAt.localeCompare(a.record.createdAt)
    })

  const filteredRecords = allRecords.filter((entry) => entry.member.id === trackingFilter)

  const averageLabel =
    metrics.averageRating === null ? "Sin registros" : metrics.averageRating.toFixed(1)

  function loadAttendance(date: string) {
    if (!isISODate(date)) return
    setAttendanceDate(date)
    setAttendanceLoading(true)
    getAttendanceForDateAction(supervisor.id, date)
      .then((result) => {
        if (result.ok) setAttendanceForDate(result.data)
        else toast.error(result.error)
      })
      .finally(() => setAttendanceLoading(false))
  }

  /** Rating promedio de una lista de registros (1 decimal) o null si no hay. */
  function averageRatingOf(records: MemberTrackingSummary["records"]): number | null {
    const ratings = records
      .map((entry) => entry.record.rating)
      .filter((rating): rating is number => rating !== null && rating !== undefined)
    if (ratings.length === 0) return null
    return Math.round((ratings.reduce((sum, rating) => sum + rating, 0) / ratings.length) * 10) / 10
  }

  return (
    <div className="space-y-6">
      <AppleCard>
        <AppleCardHeader>
          <div className="flex items-center gap-3">
            <span
              className="flex size-12 shrink-0 items-center justify-center rounded-full bg-foreground text-base font-semibold text-background"
              aria-hidden
            >
              {supervisor.username.charAt(0).toUpperCase()}
            </span>
            <div>
              <AppleCardTitle>{supervisor.username}</AppleCardTitle>
              <AppleCardDescription>
                {supervisor.celula ? `Célula: ${supervisor.celula}` : "Sin célula definida"}
              </AppleCardDescription>
            </div>
          </div>
        </AppleCardHeader>

        <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          {[
            { label: "Miembros", value: members.length },
            { label: "Activos", value: members.filter((m) => m.status === "active").length },
            { label: "Registros", value: metrics.recordCount },
            { label: "Promedio", value: averageLabel },
            { label: "Licencias", value: timeOff.length },
            { label: "Presentes hoy", value: presentMembers.length },
          ].map((stat) => (
            <div key={stat.label} className="rounded-2xl bg-muted/40 p-3">
              <dt className="text-xs text-muted-foreground">{stat.label}</dt>
              <dd className="mt-0.5 text-lg font-semibold tabular-nums text-foreground">
                {stat.value}
              </dd>
            </div>
          ))}
        </dl>
      </AppleCard>

      <div
        role="tablist"
        aria-label="Datos del supervisor"
        className="flex gap-1 overflow-x-auto rounded-full bg-muted/40 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {TABS.map((item) => {
          const active = tab === item.id
          return (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setTab(item.id)}
              className={cn(
                "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                active && "bg-background text-foreground shadow-sm",
              )}
            >
              <item.icon className="size-4" aria-hidden />
              {item.label}
            </button>
          )
        })}
      </div>

      {tab === "members" ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Equipo</AppleCardTitle>
              <AppleCardDescription>Última nota de cada miembro.</AppleCardDescription>
            </div>
          </AppleCardHeader>
          {summaries.length === 0 ? (
            <EmptyNote text="Este supervisor todavía no tiene miembros." />
          ) : (
            <ul className="divide-y divide-foreground/5">
              {summaries.map((summary) => (
                <li key={summary.member.id} className="flex items-center gap-4 px-2 py-3 sm:px-3">
                  <MemberAvatar member={summary.member} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="truncate text-sm font-semibold text-foreground">
                        {summary.member.name}
                      </p>
                      <StatusBadge status={summary.member.status} />
                    </div>
                    <p className="truncate text-sm text-muted-foreground">{summary.member.role}</p>
                    {summary.latest?.record ? (
                      <TiptapView
                        html={summary.latest.record.contentHtml}
                        className="mt-1 line-clamp-2 text-sm text-muted-foreground"
                      />
                    ) : null}
                  </div>
                  {summary.latest?.record.rating !== null &&
                  summary.latest?.record.rating !== undefined ? (
                    <StarRating value={summary.latest.record.rating} size="sm" />
                  ) : (
                    <span className="text-xs text-muted-foreground">Sin registros</span>
                  )}
                </li>
              ))}
            </ul>
          )}
        </AppleCard>
      ) : null}

      {tab === "tracking" ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Seguimientos</AppleCardTitle>
              <AppleCardDescription>Todos los registros, del más reciente al más antiguo.</AppleCardDescription>
            </div>
          </AppleCardHeader>

          {summaries.length > 0 ? (
            <div
              role="tablist"
              aria-label="Filtrar seguimientos por miembro"
              className="flex gap-1 overflow-x-auto rounded-full bg-muted/40 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
            >
              <button
                type="button"
                role="tab"
                aria-selected={trackingFilter === "all"}
                onClick={() => setTrackingFilter("all")}
                className={cn(
                  "shrink-0 rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                  trackingFilter === "all" && "bg-background text-foreground shadow-sm",
                )}
              >
                Todos
              </button>
              {summaries.map((summary) => (
                <button
                  key={summary.member.id}
                  type="button"
                  role="tab"
                  aria-selected={trackingFilter === summary.member.id}
                  onClick={() => setTrackingFilter(summary.member.id)}
                  className={cn(
                    "flex shrink-0 items-center gap-1.5 rounded-full px-3 py-1.5 text-sm font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground",
                    trackingFilter === summary.member.id && "bg-background text-foreground shadow-sm",
                  )}
                >
                  {summary.member.name}
                </button>
              ))}
            </div>
          ) : null}

          {allRecords.length === 0 ? (
            <EmptyNote text="No hay seguimientos registrados." />
          ) : trackingFilter === "all" ? (
            <ul className="divide-y divide-foreground/5">
              {summaries
                .filter((summary) => summary.records.length > 0)
                .map((summary) => {
                  const avg = averageRatingOf(summary.records)
                  return (
                    <li key={summary.member.id}>
                      <div className="flex items-center gap-3 px-2 pt-4 pb-1 sm:px-3">
                        <MemberAvatar member={summary.member} />
                        <p className="text-sm font-semibold text-foreground">{summary.member.name}</p>
                        <span className="text-xs tabular-nums text-muted-foreground">
                          {summary.records.length} registro(s)
                        </span>
                        {avg !== null ? (
                          <span className="ml-auto text-xs font-medium tabular-nums text-muted-foreground">
                            Promedio {avg.toFixed(1)}
                          </span>
                        ) : null}
                      </div>
                      <ul className="divide-y divide-foreground/5">
                        {summary.records.map(({ record, evaluations }) => (
                          <li key={record.id} className="px-2 py-3 sm:px-3">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-xs text-muted-foreground">
                                {formatShortDate(record.recordDate)}
                              </span>
                              {record.rating !== null ? (
                                <span className="ml-auto">
                                  <StarRating value={record.rating} size="sm" />
                                </span>
                              ) : null}
                            </div>
                            {evaluations.length > 0 ? (
                              <p className="mt-1 text-xs text-muted-foreground">
                                {evaluations.map((evaluation) => evaluation.areaId).join(" · ")} evaluados
                              </p>
                            ) : null}
                            <TiptapView
                              html={record.contentHtml}
                              className="mt-1.5 line-clamp-3 text-sm text-muted-foreground"
                            />
                          </li>
                        ))}
                      </ul>
                    </li>
                  )
                })}
            </ul>
          ) : filteredRecords.length === 0 ? (
            <EmptyNote text="Sin seguimientos para este miembro." />
          ) : (
            <ul className="divide-y divide-foreground/5">
              {filteredRecords.map(({ member, record, evaluations }) => (
                <li key={record.id} className="px-2 py-3 sm:px-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-sm font-semibold text-foreground">{member.name}</p>
                    <span className="text-xs text-muted-foreground">
                      {formatShortDate(record.recordDate)}
                    </span>
                    {record.rating !== null ? (
                      <span className="ml-auto">
                        <StarRating value={record.rating} size="sm" />
                      </span>
                    ) : null}
                  </div>
                  {evaluations.length > 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {evaluations.map((evaluation) => evaluation.areaId).join(" · ")} evaluados
                    </p>
                  ) : null}
                  <TiptapView
                    html={record.contentHtml}
                    className="mt-1.5 line-clamp-3 text-sm text-muted-foreground"
                  />
                </li>
              ))}
            </ul>
          )}
        </AppleCard>
      ) : null}

      {tab === "calendar" ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Calendario</AppleCardTitle>
              <AppleCardDescription>Licencias y ausencias planificadas.</AppleCardDescription>
            </div>
            <Link
              href={`/pm/${supervisor.id}/calendar`}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-foreground/10"
              aria-label="Abrir calendario completo de la célula (solo lectura)"
            >
              <ExternalLinkIcon className="size-3.5" aria-hidden />
              Ver calendario completo
            </Link>
          </AppleCardHeader>
          {timeOff.length === 0 ? (
            <EmptyNote text="No hay licencias registradas." />
          ) : (
            <ul className="divide-y divide-foreground/5">
              {timeOff.map((entry) => {
                const member = memberById.get(entry.memberId)
                return (
                  <li key={entry.id} className="flex flex-wrap items-center gap-2 px-2 py-3 sm:px-3">
                    <p className="text-sm font-semibold text-foreground">
                      {member?.name ?? "Miembro eliminado"}
                    </p>
                    <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-xs font-medium text-foreground">
                      {TIME_OFF_LABELS[entry.type]}
                    </span>
                    <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-xs text-muted-foreground">
                      {TIME_OFF_STATUS_LABELS[entry.status]}
                    </span>
                    <span className="ml-auto text-xs tabular-nums text-muted-foreground">
                      {formatShortDate(entry.startDate)}
                      {entry.endDate !== entry.startDate ? ` → ${formatShortDate(entry.endDate)}` : ""}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </AppleCard>
      ) : null}

      {tab === "vacations" ? (
        <div className="space-y-4">
          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle>Pedidos de vacaciones</AppleCardTitle>
                <AppleCardDescription>
                  Aprobación de PM: con la del supervisor, el pedido queda aprobado del todo.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            <VacationApprovals requests={vacations} variant="pm" />
          </AppleCard>

          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle>Configuración por persona</AppleCardTitle>
                <AppleCardDescription>
                  Máximo de semanas (14 o 21 días) — la PM también puede editarlo.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            {summaries.length === 0 ? (
              <EmptyNote text="Este supervisor no tiene miembros." />
            ) : (
              <ul className="divide-y divide-foreground/5">
                {summaries.map((summary) => {
                  const config = vacationConfigs[summary.member.id]
                  if (!config) return null
                  return (
                    <li
                      key={summary.member.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-2 py-3 sm:px-3"
                    >
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold text-foreground">{summary.member.name}</p>
                        <p className="truncate text-xs text-muted-foreground">{summary.member.role}</p>
                      </div>
                      <VacationConfigForm
                        memberId={summary.member.id}
                        memberName={summary.member.name}
                        config={config}
                      />
                    </li>
                  )
                })}
              </ul>
            )}
          </AppleCard>
        </div>
      ) : null}

      {tab === "attendance" ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Asistencias</AppleCardTitle>
              <AppleCardDescription>Quiénes marcaron presencia cada día, con su hora.</AppleCardDescription>
            </div>
          </AppleCardHeader>

          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Día anterior"
              onClick={() => loadAttendance(addDays(attendanceDate, -1))}
              disabled={attendanceLoading}
            >
              <ChevronLeftIcon className="size-4" aria-hidden />
            </Button>
            <label className="inline-flex items-center gap-1.5">
              <CalendarDaysIcon className="size-4 text-muted-foreground" aria-hidden />
              <span className="sr-only">Fecha</span>
              <Input
                type="date"
                value={attendanceDate}
                max={todayISO()}
                onChange={(event) => loadAttendance(event.target.value)}
                className="w-40"
                disabled={attendanceLoading}
              />
            </label>
            <Button
              type="button"
              variant="outline"
              size="icon"
              aria-label="Día siguiente"
              onClick={() => loadAttendance(addDays(attendanceDate, 1))}
              disabled={attendanceDate >= todayISO() || attendanceLoading}
            >
              <ChevronRightIcon className="size-4" aria-hidden />
            </Button>
            {attendanceDate !== todayISO() ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => loadAttendance(todayISO())}>
                Hoy
              </Button>
            ) : null}
          </div>

          {attendanceLoading ? (
            <EmptyNote text="Cargando asistencias…" />
          ) : attendanceForDate.length === 0 ? (
            <EmptyNote text={`Nadie marcó presencia el ${formatShortDate(attendanceDate)}.`} />
          ) : (
            <ul className="flex flex-wrap gap-2">
              {attendanceForDate.map((entry) => {
                const member = memberById.get(entry.memberId)
                return (
                  <li
                    key={entry.id}
                    className="flex items-center gap-2 rounded-full bg-foreground/5 py-1 pr-3 pl-1"
                  >
                    {member ? (
                      <MemberAvatar member={member} />
                    ) : (
                      <span
                        className="flex size-9 shrink-0 items-center justify-center rounded-full bg-muted text-sm font-semibold text-muted-foreground"
                        aria-hidden
                      >
                        ?
                      </span>
                    )}
                    <span className="text-sm font-medium text-foreground">
                      {member?.name ?? "Miembro eliminado"}
                    </span>
                    <span className="text-xs font-medium tabular-nums text-muted-foreground">
                      {entry.markedAt ?? "Sin hora"}
                    </span>
                  </li>
                )
              })}
            </ul>
          )}
        </AppleCard>
      ) : null}

      {tab === "boards" ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle>Pizarras</AppleCardTitle>
              <AppleCardDescription>Pizarras Excalidraw del supervisor (solo lectura).</AppleCardDescription>
            </div>
          </AppleCardHeader>
          {boards.length === 0 ? (
            <EmptyNote text="No hay pizarras creadas." />
          ) : (
            <ul className="divide-y divide-foreground/5">
              {boards.map((board) => (
                <li key={board.id} className="flex items-center gap-3 px-2 py-3 sm:px-3">
                  <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-foreground/5 text-foreground">
                    <LayoutGridIcon className="size-4" aria-hidden />
                  </span>
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-foreground">{board.name}</p>
                    <p className="text-xs text-muted-foreground">
                      Creada el {formatDateTime(board.createdAt)} · modificada el{" "}
                      {formatDateTime(board.updatedAt)}
                    </p>
                  </div>
                  <Link
                    href={`/pm/${supervisor.id}/boards/${board.id}`}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-foreground/10"
                    aria-label={`Abrir pizarra ${board.name} (solo lectura)`}
                  >
                    <ExternalLinkIcon className="size-3.5" aria-hidden />
                    Abrir pizarra
                  </Link>
                </li>
              ))}
            </ul>
          )}
        </AppleCard>
      ) : null}
      {tab === "goals" ? (
        <div className="space-y-4">
          {taskGoals.length === 0 ? (
            <AppleCard>
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Objetivos de planillas</AppleCardTitle>
                  <AppleCardDescription>
                    Metas por usuario sobre las tareas importadas — el progreso se actualiza solo con cada sync.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <EmptyNote text="Este supervisor no tiene tareas con planilla vinculada." />
            </AppleCard>
          ) : (
            taskGoals.map(({ task, views }) => (
              <AppleCard key={task.id}>
                <AppleCardHeader>
                  <div className="min-w-0">
                    <AppleCardTitle>
                      <Link
                        href={`/pm/${supervisor.id}/tasks/${task.id}`}
                        className="hover:underline"
                        aria-label={`Ver detalle de ${task.title} (solo lectura)`}
                      >
                        {task.title}
                      </Link>
                    </AppleCardTitle>
                    <AppleCardDescription>
                      <span className="mt-1 inline-flex flex-wrap items-center gap-1.5">
                        <RefreshCwIcon className="size-3.5" aria-hidden />
                        {(liveTaskSyncs.get(task.id) ?? task.lastSyncedAt)
                          ? `Última sincronización ${formatSyncDate(liveTaskSyncs.get(task.id) ?? task.lastSyncedAt!)}`
                          : "Sin sincronizar"}
                        {task.sheetUrl ? (
                          <>
                            {" · "}
                            <a
                              href={task.sheetUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-4"
                            >
                              Ver planilla <ExternalLinkIcon className="size-3" aria-hidden />
                            </a>
                          </>
                        ) : null}
                      </span>
                    </AppleCardDescription>
                  </div>
                  <Link
                    href={`/pm/${supervisor.id}/tasks/${task.id}`}
                    className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-foreground transition-colors hover:bg-foreground/10"
                    aria-label={`Abrir detalle de ${task.title} (solo lectura)`}
                  >
                    <ExternalLinkIcon className="size-3.5" aria-hidden />
                    Ver detalle
                  </Link>
                </AppleCardHeader>

                {task.lastSyncError ? (
                  <Alert variant="destructive">
                    <TriangleAlertIcon className="size-4" aria-hidden />
                    <AlertTitle>Error de sincronización</AlertTitle>
                    <AlertDescription>{task.lastSyncError}</AlertDescription>
                  </Alert>
                ) : null}

                {views.length === 0 ? (
                  <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                    Sin objetivos creados — los objetivos se crean desde el detalle de la tarea.
                  </p>
                ) : (
                  <TaskGoalList views={views} readOnly showTaskHeader={false} />
                )}
              </AppleCard>
            ))
          )}
        </div>
      ) : null}
    </div>
  )
}
