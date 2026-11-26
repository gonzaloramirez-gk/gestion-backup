import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { ArrowUpRightIcon, CalendarDaysIcon, CheckCheckIcon, CircleHelpIcon, RefreshCwIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardTitle } from "@/components/feature/card"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { ScrollArea } from "@/components/ui/scroll-area"
import { getPersonSession } from "@/lib/auth"
import { todaysForPerson } from "@/lib/services/daily-tasks"
import { getOfficialLeaveTypeForPerson } from "@/lib/services/peopleforce"
import { isPersonSanctionedOn } from "@/lib/services/timeoff"
import { markAttendanceForPerson } from "@/lib/services/attendance"
import { getProductivitySwitchState } from "@/lib/services/productivity-hours"
import { ProductivityHoursSwitch } from "@/components/feature/productivity-hours-switch"
import { toArgDate } from "@/lib/domain/date"
import type { AssignmentWithDetails } from "@/lib/db/repos/task-assignments-switch"

export const metadata: Metadata = {
  title: "Mis tareas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Long Spanish date: "Martes, 12 de agosto de 2026" (from an ART date). */
function formatLongDate(dateISO: string): string {
  const [y, m, d] = dateISO.split("-").map(Number)
  return new Date(y, m - 1, d).toLocaleDateString("es-AR", {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
  })
}

/**
 * One task card — a plain form POSTs the open event (same tab keeps the
 * SPA state), then 303s to the link in a NEW tab (target="_blank"): the
 * AppScript opens separately while /mis-tareas stays put. Los criterios
 * se ven en un POPOVER (flotante, solo lectura) — no expanden la card ni
 * deforman la grilla.
 */
function TaskCard({ assignment, position }: { assignment: AssignmentWithDetails; position: number }) {
  const hasCriteria = Boolean(assignment.taskDescription?.trim())
  return (
    <li className="flex h-full flex-col gap-2">
      <form method="POST" action="/api/mis-tareas/open" target="_blank" className="h-full">
        <input type="hidden" name="assignmentId" value={assignment.id} />
        <button
          type="submit"
          className="group relative flex h-full w-full cursor-pointer flex-col gap-3 overflow-hidden rounded-3xl border border-white/10 bg-gradient-to-b from-white/[0.08] to-white/[0.02] p-6 text-left shadow-[0_1px_2px_rgba(0,0,0,0.2),0_12px_32px_-12px_rgba(0,0,0,0.5)] backdrop-blur transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/40 hover:from-primary/[0.12] hover:to-white/[0.03] hover:shadow-[0_2px_4px_rgba(0,0,0,0.25),0_20px_48px_-16px_rgba(0,0,0,0.6)] active:scale-[0.99]"
        >
          <span className="inline-flex w-fit items-center rounded-full bg-foreground/10 px-2.5 py-0.5 text-xs font-medium tabular-nums text-muted-foreground">
            {position}°
          </span>
          <span className="text-lg font-semibold tracking-tight text-foreground">{assignment.taskTitle}</span>

          <span className="mt-auto inline-flex w-fit cursor-pointer items-center gap-1.5 rounded-full bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground shadow-sm transition-all duration-200 group-hover:bg-primary/90 group-hover:shadow-md">
            Ver tarea
            <ArrowUpRightIcon className="size-4 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5" aria-hidden />
          </span>
        </button>
      </form>

      {hasCriteria ? (
        <Dialog>
          <DialogTrigger
            render={
              <span className="inline-flex w-fit cursor-pointer items-center gap-1 rounded-full bg-foreground/5 px-2.5 py-1 text-xs font-medium text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground">
                Criterios
              </span>
            }
          />
          <DialogContent className="sm:max-w-lg">
            <DialogHeader>
              <DialogTitle>{assignment.taskTitle}</DialogTitle>
              <DialogDescription>Criterios / requisitos de la tarea.</DialogDescription>
            </DialogHeader>
            <ScrollArea className="max-h-[60vh]">
              <p className="text-sm leading-relaxed whitespace-pre-line text-foreground">{assignment.taskDescription}</p>
            </ScrollArea>
          </DialogContent>
        </Dialog>
      ) : null}
    </li>
  )
}

/**
 * /mis-tareas — today's assignments for the logged-in person (ART date).
 * Tracking is 100% passive: cards are plain POST forms; there are no status
 * buttons (spec 4.1). Unmatched Google accounts (personId null) land in an
 * empty "not linked yet" state (spec 1.x).
 */
export default async function MisTareasPage() {
  const session = await getPersonSession()
  if (!session) redirect("/mis-tareas/login")

  // Automatic attendance: entering /mis-tareas is the mandatory daily
  // check-in. The supervisor panel and /asistencias turn green from this
  // mark alone — no manual click needed (manual mark/unmark still works).
  if (session.personId) {
    await markAttendanceForPerson(session.personId)
  }

  const assignments = session.personId ? await todaysForPerson(session.personId) : []
  const today = toArgDate(new Date().toISOString())
  const longToday = formatLongDate(today)
  // Badge de licencia (REQ-7): licencia oficial de la sesión que cubre hoy.
  const onLeaveType = session.personId ? await getOfficialLeaveTypeForPerson(session.personId, today) : null
  // Badge de sanción: sanción manual que cubre hoy ([start, end] inclusive),
  // paralela a la licencia.
  const isSanctioned = session.personId ? await isPersonSanctionedOn(session.personId, today) : false
  // Modo "Horas de productividad": solo para la lista que administra el PM.
  const productivity = session.personId ? await getProductivitySwitchState(session.personId) : null

  return (
    <div className="space-y-8">
      {/* Page title + refresh */}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">Tareas de hoy</h2>
          <p className="mt-1.5 inline-flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
            <CalendarDaysIcon className="size-4" aria-hidden />
            {longToday}
          </p>
          {onLeaveType ? (
            <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-timeoff-license/10 px-3 py-1 text-xs font-medium text-timeoff-license">
              <CalendarDaysIcon className="size-3.5" aria-hidden />
              Estás de licencia hoy · {onLeaveType}
            </p>
          ) : null}
          {isSanctioned ? (
            <p className="mt-2 inline-flex items-center gap-1.5 rounded-full bg-timeoff-sanction/10 px-3 py-1 text-xs font-medium text-timeoff-sanction">
              <CalendarDaysIcon className="size-3.5" aria-hidden />
              Estás sancionado hoy
            </p>
          ) : null}
        </div>
        <form action="/mis-tareas" method="get">
          <Button type="submit" variant="outline" size="sm" className="cursor-pointer gap-1.5">
            <RefreshCwIcon className="size-3.5" aria-hidden />
            Actualizar
          </Button>
        </form>
      </header>

      {productivity?.enabled ? <ProductivityHoursSwitch state={productivity} /> : null}

      {assignments.length === 0 ? (
        <AppleCard className="py-10">
          <div className="flex flex-col items-center gap-3 text-center">
            {session.personId ? (
              <>
                <CheckCheckIcon className="size-8 text-muted-foreground/50" aria-hidden />
                <AppleCardTitle>No tenés tareas hoy</AppleCardTitle>
                <AppleCardDescription>
                  Cuando un supervisor te asigne una tarea para hoy, aparece acá. Volvé a entrar mañana.
                </AppleCardDescription>
              </>
            ) : (
              <>
                <CircleHelpIcon className="size-8 text-amber-600/70 dark:text-amber-400/70" aria-hidden />
                <AppleCardTitle>Todavía no estás vinculado</AppleCardTitle>
                <AppleCardDescription>
                  Tu cuenta de Google todavía no matchea con ninguna persona del equipo. Avisale a tu supervisor para
                  que te vincule; por ahora no hay nada que mostrar.
                </AppleCardDescription>
              </>
            )}
          </div>
        </AppleCard>
      ) : (
        <ul className="grid items-start gap-5 sm:grid-cols-2">
          {assignments.map((assignment, i) => (
            <TaskCard key={assignment.id} assignment={assignment} position={i + 1} />
          ))}
        </ul>
      )}
    </div>
  )
}
