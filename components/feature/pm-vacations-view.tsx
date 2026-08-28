"use client"

/**
 * Vista de vacaciones del PM (espejo de /vacations, por célula) — lee TODAS
 * las células y muestra, para la célula activa:
 *
 * 1. "Calendario de la célula": el MISMO calendario mensual que usan personas
 *    y supervisores en readOnly (bandas + feriados, sin selección), con un
 *    selector de células por píldoras arriba (default: la primera).
 * 2. "Solicitudes de la célula": TODAS las solicitudes en grilla de 2
 *    columnas con variant="pm" — el PM aprueba/rechaza SOLO su columna
 *    (statusPm); los botones Edit/Cancelar quedan en manos del supervisor.
 * 3. "Feriados": vista completa por mes con crear/editar/cancelar (solo PM).
 *    Los cambios se guardan como source 'manual' (crear/editar) o se registran
 *    en holiday_removals (cancelar) para que el sync diario no los pise ni
 *    los vuelva a insertar.
 *
 * Cliente puro: recibe los datos ya cacheados del server (requestsByCell por
 * cellKey y holidays completos). Al cambiar de célula se re-renderiza con los
 * requests de esa célula; la grilla vacía ya la maneja VacationApprovals con
 * su empty state.
 */
import { useMemo, useState, useTransition } from "react"
import { useRouter } from "next/navigation"
import { CheckIcon, Loader2Icon, PencilIcon, PlusIcon, XCircleIcon } from "lucide-react"
import { toast } from "sonner"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { VacationApprovals } from "@/components/feature/vacation-approvals"
import { VacationMonthCalendar } from "@/components/feature/vacation-month-calendar"
import { VacationStatusBadge } from "@/components/feature/vacation-status"
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { removeHolidayAction, upsertHolidayAction } from "@/lib/actions/holidays"
import {
  approveSupervisorVacationAction,
  cancelSupervisorVacationAction,
  updateSupervisorVacationConfigAction,
} from "@/lib/actions/supervisor-vacations"
import type { Holiday } from "@/lib/domain"
import type { VacationRequest } from "@/lib/services/vacations"
import type { SupervisorVacationRequest } from "@/lib/services/supervisor-vacations"
import { cn } from "@/lib/utils"

export type PmVacationsViewProps = {
  /** Células del PM (agrupadas por cellKey, etiquetadas con su nombre). */
  cells: Array<{ cellKey: string; label: string }>
  /** Solicitudes por cellKey (todas las células, cacheadas en el server). */
  requestsByCell: Record<string, VacationRequest[]>
  /** Feriados completos (api + overrides + manuales) para el calendario y la card. */
  holidays: Holiday[]
  /** Vacaciones de supervisores por cellKey (solo PM + supervisores las ven). */
  supervisorRequestsByCell: Record<string, SupervisorVacationRequest[]>
  /** Nombre de usuario por supervisor (userId → username) para la card. */
  supervisorNames: Record<string, string>
  /** Máx de bloques por supervisor (userId → maxBlocks) para el select. */
  supervisorConfigs: Record<string, number>
}

/** Diálogo abierto de la card de feriados (uno a la vez, controlado). */
type HolidayDialogState =
  | { kind: "create" }
  | { kind: "edit"; holiday: Holiday }
  | { kind: "remove"; holiday: Holiday }
  | null

/** Fecha corta "8 feb." (es-AR) — parseo por componentes, sin saltos de TZ. */
function formatDay(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short" })
}

/** Fecha "8 feb. 2027" (es-AR) para los rangos de la card de supervisores. */
function formatShort(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", { day: "numeric", month: "short", year: "numeric" })
}

/** Etiqueta de mes "febrero de 2027" (es-AR) desde una clave "2027-02". */
function monthLabel(monthKey: string): string {
  const [y, m] = monthKey.split("-").map(Number)
  return new Intl.DateTimeFormat("es-AR", { month: "long", year: "numeric" }).format(new Date(y, m - 1, 1))
}

/** Pill de origen: solo manual y override se etiquetan (api/fallback no). */
function SourceBadge({ source }: { source: Holiday["source"] }) {
  if (source === "manual") {
    return (
      <span className="shrink-0 rounded-full bg-ok-green/10 px-2 py-0.5 text-[0.65rem] font-medium text-ok-green">
        Manual
      </span>
    )
  }
  if (source === "override") {
    return (
      <span className="shrink-0 rounded-full bg-ok-amber/10 px-2 py-0.5 text-[0.65rem] font-medium text-ok-amber">
        Ajuste
      </span>
    )
  }
  return null
}

/** Card de un supervisor en la pill "Supers": nombre + máx. semanas + pedidos
 *  con Aprobar/Cancelar (solo PM — decisión con el usuario). */
function SupervisorVacationCard({
  supervisorId,
  name,
  maxBlocks,
  requests,
  isPending,
  onApprove,
  onCancel,
  onMaxBlocksChange,
}: {
  supervisorId: string
  name: string
  maxBlocks: number
  requests: SupervisorVacationRequest[]
  isPending: boolean
  onApprove: (requestId: string) => void
  onCancel: (requestId: string) => void
  onMaxBlocksChange: (supervisorId: string, value: string) => void
}) {
  return (
    <div className="rounded-xl p-3 ring-1 ring-foreground/5">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-semibold text-foreground">{name}</p>
        <Select
          value={String(maxBlocks)}
          onValueChange={(value) => onMaxBlocksChange(supervisorId, value ?? "2")}
        >
          <SelectTrigger
            aria-label={`Máximo de semanas de ${name}`}
            size="sm"
            className="h-7 gap-1 px-2 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="2">Máx. 2 semanas</SelectItem>
            <SelectItem value="3">Máx. 3 semanas</SelectItem>
          </SelectContent>
        </Select>
        <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-[11px] text-muted-foreground">
          {requests.length} {requests.length === 1 ? "pedido" : "pedidos"}
        </span>
      </div>

      <div className="mt-2 divide-y divide-foreground/5">
        {requests.map((request) => {
          const pending = request.status === "pending"
          const cancellable = request.status === "pending" || request.status === "approved"
          return (
            <div key={request.id} className="py-2.5 first:pt-0.5 last:pb-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-[11px] text-muted-foreground">
                  {request.blocks.length} {request.blocks.length === 1 ? "bloque" : "bloques"}
                </span>
                <VacationStatusBadge status={request.status} className="ml-auto shrink-0" />
              </div>
              <ul className="mt-1 space-y-1">
                {request.blocks.map((block, index) => (
                  <li key={block.startDate} className="text-sm text-muted-foreground">
                    {request.blocks.length > 1 ? `Bloque ${index + 1}: ` : ""}
                    <span className="rounded-full bg-foreground/5 px-2 py-0.5 text-xs text-foreground">
                      {formatShort(block.startDate)} → {formatShort(block.endDate)}
                    </span>
                  </li>
                ))}
              </ul>

              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                {pending ? (
                  <Button
                    type="button"
                    size="sm"
                    className="cursor-pointer gap-1.5"
                    disabled={isPending}
                    onClick={() => onApprove(request.id)}
                  >
                    {isPending ? (
                      <Loader2Icon className="size-3.5 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                    ) : (
                      <CheckIcon className="size-3.5" aria-hidden />
                    )}
                    Aprobar
                  </Button>
                ) : null}

                {cancellable ? (
                  <AlertDialog>
                    <AlertDialogTrigger
                      render={
                        <Button type="button" variant="ghost" size="sm" className="cursor-pointer gap-1.5 text-destructive">
                          <XCircleIcon className="size-3.5" aria-hidden />
                          Cancelar
                        </Button>
                      }
                    />
                    <AlertDialogContent>
                      <AlertDialogHeader>
                        <AlertDialogTitle>¿Cancelar las vacaciones de {name}?</AlertDialogTitle>
                        <AlertDialogDescription>
                          Se cancelan las semanas{" "}
                          {request.blocks.map((block, index) => (
                            <span key={block.startDate}>
                              {index > 0 ? " y " : ""}
                              del {formatShort(block.startDate)} al {formatShort(block.endDate)}
                            </span>
                          ))}
                          . Libera las semanas para el resto de los supervisores de la célula.
                        </AlertDialogDescription>
                      </AlertDialogHeader>
                      <AlertDialogFooter>
                        <AlertDialogCancel>Volver</AlertDialogCancel>
                        <AlertDialogAction
                          onClick={() => onCancel(request.id)}
                          disabled={isPending}
                          className="cursor-pointer gap-1.5 bg-destructive text-destructive-foreground hover:bg-destructive/90"
                        >
                          {isPending ? (
                            <Loader2Icon className="size-4 motion-safe:animate-spin motion-reduce:animate-none" aria-hidden />
                          ) : null}
                          Cancelar solicitud
                        </AlertDialogAction>
                      </AlertDialogFooter>
                    </AlertDialogContent>
                  </AlertDialog>
                ) : null}
              </div>
            </div>
          )
        })}
      </div>
    </div>
  )
}

export function PmVacationsView({
  cells,
  requestsByCell,
  holidays,
  supervisorRequestsByCell,
  supervisorNames,
  supervisorConfigs,
}: PmVacationsViewProps) {
  // Célula activa — default: la primera (el server garantiza cells no vacío).
  const [cellKey, setCellKey] = useState(cells[0]?.cellKey ?? "")
  // Pill "Supers": vista de vacaciones de supervisores (todas las células).
  const [supersActive, setSupersActive] = useState(false)
  // Diálogo abierto de feriados + inputs del borrador (create/edit).
  const [dialog, setDialog] = useState<HolidayDialogState>(null)
  const [draftDate, setDraftDate] = useState("")
  const [draftName, setDraftName] = useState("")
  const [isPending, startTransition] = useTransition()
  const router = useRouter()

  const selectedCell = cells.find((cell) => cell.cellKey === cellKey) ?? cells[0]
  const removeTarget = dialog?.kind === "remove" ? dialog.holiday : null

  // Fechas feriadas para el calendario mensual (solo las fechas).
  const holidayDates = useMemo(() => holidays.map((holiday) => holiday.date), [holidays])

  // Feriados agrupados por mes (clave "YYYY-MM"), meses ascendentes.
  const byMonth = useMemo(() => {
    const groups = new Map<string, Holiday[]>()
    for (const holiday of holidays) {
      const key = holiday.date.slice(0, 7)
      const list = groups.get(key)
      if (list) list.push(holiday)
      else groups.set(key, [holiday])
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b))
  }, [holidays])

  function openCreate() {
    setDraftDate("")
    setDraftName("")
    setDialog({ kind: "create" })
  }

  function openEdit(holiday: Holiday) {
    setDraftDate(holiday.date)
    setDraftName(holiday.name)
    setDialog({ kind: "edit", holiday })
  }

  function saveHoliday() {
    if (!dialog || dialog.kind === "remove") return
    startTransition(async () => {
      const result = await upsertHolidayAction(draftDate, draftName)
      if (result.ok) {
        toast.success("Feriado guardado.")
        setDialog(null)
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  function confirmRemove() {
    if (!dialog || dialog.kind !== "remove") return
    startTransition(async () => {
      const result = await removeHolidayAction(dialog.holiday.date)
      if (result.ok) {
        toast.success("Feriado cancelado.")
        setDialog(null)
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  // -------------------------------------------------------------------------
  // Vacaciones de supervisores (aprobación SOLO PM — decisión con el usuario)
  // -------------------------------------------------------------------------

  function approveSupervisor(requestId: string) {
    startTransition(async () => {
      const result = await approveSupervisorVacationAction(requestId)
      if (result.ok) {
        toast.success("Vacaciones de supervisor aprobadas.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  function cancelSupervisor(requestId: string) {
    startTransition(async () => {
      const result = await cancelSupervisorVacationAction(requestId)
      if (result.ok) {
        toast.success("Solicitud cancelada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  function updateMaxBlocks(supervisorId: string, value: string) {
    startTransition(async () => {
      const result = await updateSupervisorVacationConfigAction(supervisorId, Number(value))
      if (result.ok) {
        toast.success("Configuración actualizada.")
        router.refresh()
      } else {
        toast.error(result.error)
      }
    })
  }

  // Vacaciones de supervisores (pill "Supers"): agrupadas por CÉLULA y dentro
  // por supervisor — solo PM + supervisores las ven (decisión con el usuario).
  const supersByCell = useMemo(() => {
    return cells
      .map((cell) => {
        const requests = supervisorRequestsByCell[cell.cellKey] ?? []
        const groups = new Map<string, SupervisorVacationRequest[]>()
        for (const request of requests) {
          const list = groups.get(request.userId)
          if (list) list.push(request)
          else groups.set(request.userId, [request])
        }
        const supervisorGroups = [...groups.entries()].sort(([a], [b]) =>
          (supervisorNames[a] ?? a).localeCompare(supervisorNames[b] ?? b, "es"),
        )
        // Forma mínima que consume el calendario (id/status/blocks/memberName).
        const calendarRequests = requests.map((request) => ({
          id: request.id,
          status: request.status,
          blocks: request.blocks,
          memberName: supervisorNames[request.userId] ?? "Supervisor",
        }))
        return { cell, supervisorGroups, calendarRequests }
      })
      .filter((entry) => entry.supervisorGroups.length > 0)
  }, [cells, supervisorRequestsByCell, supervisorNames])

  return (
    <div className="space-y-6">
      {/* Selector: células + pill "Supers" (vacaciones de supervisores). */}
      <div role="tablist" aria-label="Vistas de vacaciones" className="flex flex-wrap gap-1.5">
        {cells.map((cell) => {
          const active = !supersActive && cell.cellKey === cellKey
          return (
            <button
              key={cell.cellKey}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                setSupersActive(false)
                setCellKey(cell.cellKey)
              }}
              className={cn(
                "cursor-pointer rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
                active
                  ? "bg-foreground text-background"
                  : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
              )}
            >
              {cell.label}
            </button>
          )
        })}
        <span className="mx-1 hidden h-4 w-px self-center bg-foreground/10 sm:block" aria-hidden />
        <button
          type="button"
          role="tab"
          aria-selected={supersActive}
          onClick={() => setSupersActive(true)}
          className={cn(
            "cursor-pointer rounded-full px-3 py-1.5 text-xs font-medium transition-colors",
            supersActive
              ? "bg-foreground text-background"
              : "bg-foreground/5 text-muted-foreground hover:bg-foreground/10 hover:text-foreground",
          )}
        >
          Supers
        </button>
      </div>

      {supersActive ? (
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle id="pm-vacations-supers-heading">Vacaciones de supervisores</AppleCardTitle>
              <AppleCardDescription>
                Las aprueba la PM; no bloquean a los miembros. Solo la PM y los supervisores ven estos pedidos.
              </AppleCardDescription>
            </div>
          </AppleCardHeader>

          {supersByCell.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              No hay vacaciones de supervisores.
            </p>
          ) : (
            <div className="flex flex-col gap-5">
              {supersByCell.map(({ cell, supervisorGroups, calendarRequests }) => (
                <section key={cell.cellKey} aria-label={cell.label}>
                  <h4 className="mb-2 text-xs font-semibold tracking-wide uppercase text-muted-foreground capitalize">
                    {cell.label}
                  </h4>

                  {/* Calendario de vacaciones de supervisores de la célula. */}
                  <VacationMonthCalendar
                    key={`supers-${cell.cellKey}`}
                    compact
                    readOnly
                    cellRequests={calendarRequests}
                    holidays={holidayDates}
                    selectedMondays={[]}
                    atMax={false}
                    usedBlocks={0}
                    maxBlocks={0}
                  />

                  <div className="mt-3 grid items-start gap-3 sm:grid-cols-2">
                    {supervisorGroups.map(([supervisorId, requests]) => (
                      <SupervisorVacationCard
                        key={supervisorId}
                        supervisorId={supervisorId}
                        name={supervisorNames[supervisorId] ?? "Supervisor"}
                        maxBlocks={supervisorConfigs[supervisorId] ?? 2}
                        requests={requests}
                        isPending={isPending}
                        onApprove={approveSupervisor}
                        onCancel={cancelSupervisor}
                        onMaxBlocksChange={updateMaxBlocks}
                      />
                    ))}
                  </div>
                </section>
              ))}
            </div>
          )}
        </AppleCard>
      ) : (
        <>
          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle id="pm-vacations-cell-calendar-heading">Calendario de la célula</AppleCardTitle>
                <AppleCardDescription>{selectedCell.label}</AppleCardDescription>
              </div>
            </AppleCardHeader>

            <VacationMonthCalendar
              key={cellKey}
              readOnly
              cellRequests={requestsByCell[cellKey] ?? []}
              holidays={holidayDates}
              selectedMondays={[]}
              atMax={false}
              usedBlocks={0}
              maxBlocks={0}
            />
          </AppleCard>

          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle id="pm-vacations-approvals-heading">Solicitudes de la célula</AppleCardTitle>
                <AppleCardDescription>
                  Todas las solicitudes de la célula: aprobá o cancelá las pendientes de tu columna.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            <VacationApprovals requests={requestsByCell[cellKey] ?? []} variant="pm" layout="all" />
          </AppleCard>
        </>
      )}

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="pm-vacations-holidays-heading">Feriados</AppleCardTitle>
            <AppleCardDescription>
              Vista completa por mes: editá, cancelá o creá feriados según haga falta.
            </AppleCardDescription>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={openCreate}>
            <PlusIcon aria-hidden />
            Agregar feriado
          </Button>
        </AppleCardHeader>

        <div className="flex flex-col gap-4">
          {byMonth.map(([month, monthHolidays]) => (
            <section key={month} aria-label={monthLabel(month)}>
              <h4 className="mb-2 text-xs font-semibold tracking-wide uppercase text-muted-foreground capitalize">
                {monthLabel(month)}
              </h4>
              <ul className="flex flex-col gap-1.5">
                {monthHolidays.map((holiday) => (
                  <li
                    key={holiday.date}
                    className="flex items-center justify-between gap-3 rounded-xl bg-muted/40 px-3 py-2"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-16 shrink-0 text-sm font-medium tabular-nums">
                        {formatDay(holiday.date)}
                      </span>
                      <span className="truncate text-sm font-medium">{holiday.name}</span>
                      <SourceBadge source={holiday.source} />
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button type="button" variant="outline" size="sm" onClick={() => openEdit(holiday)}>
                        <PencilIcon aria-hidden />
                        Editar
                      </Button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        onClick={() => setDialog({ kind: "remove", holiday })}
                      >
                        <XCircleIcon aria-hidden />
                        Cancelar
                      </Button>
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ))}
          {byMonth.length === 0 && (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">No hay feriados en la ventana.</p>
          )}
        </div>
      </AppleCard>

      {/* Diálogo crear/editar feriado (upsert source 'manual' — el sync no lo pisa). */}
      <AlertDialog
        open={dialog?.kind === "create" || dialog?.kind === "edit"}
        onOpenChange={(open) => !open && setDialog(null)}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{dialog?.kind === "edit" ? "Editar feriado" : "Agregar feriado"}</AlertDialogTitle>
            <AlertDialogDescription>
              {dialog?.kind === "edit"
                ? "Actualizá la fecha o el nombre (queda como feriado manual)."
                : "Elegí la fecha y el nombre del nuevo feriado (queda como manual)."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-3">
            <div className="space-y-1.5">
              <Label htmlFor="holiday-dialog-date">Fecha</Label>
              <Input
                id="holiday-dialog-date"
                type="date"
                min="2026-10-01"
                max="2027-08-31"
                value={draftDate}
                onChange={(event) => setDraftDate(event.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="holiday-dialog-name">Nombre</Label>
              <Input
                id="holiday-dialog-name"
                value={draftName}
                onChange={(event) => setDraftName(event.target.value)}
                maxLength={120}
                placeholder="Feriado"
              />
            </div>
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancelar</AlertDialogCancel>
            <AlertDialogAction onClick={saveHoliday} disabled={isPending || !draftDate}>
              Guardar
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Diálogo de confirmación para cancelar (eliminar) un feriado. */}
      <AlertDialog open={dialog?.kind === "remove"} onOpenChange={(open) => !open && setDialog(null)}>
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>
              ¿Cancelar el feriado del {removeTarget ? formatDay(removeTarget.date) : ""}?
            </AlertDialogTitle>
            <AlertDialogDescription>No se volverá a insertar por el sync diario.</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Volver</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={confirmRemove} disabled={isPending}>
              Cancelar feriado
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
