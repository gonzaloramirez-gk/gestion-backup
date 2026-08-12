import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { ArrowUpRightIcon, CalendarDaysIcon, CheckCheckIcon, CircleHelpIcon, RefreshCwIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardTitle } from "@/components/feature/card"
import { Button } from "@/components/ui/button"
import { getPersonSession } from "@/lib/auth"
import { todaysForPerson } from "@/lib/services/daily-tasks"
import { markAttendanceForPerson } from "@/lib/services/attendance"
import { toArgDate } from "@/lib/domain/date"
import type { AssignmentWithDetails } from "@/lib/db/repos/task-assignments"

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

/** One task card — a plain form POSTs the open event, then 303s to the link (design D6). */
function TaskCard({ assignment }: { assignment: AssignmentWithDetails }) {
  return (
    <li>
      <form method="POST" action="/api/mis-tareas/open" className="h-full">
        <input type="hidden" name="assignmentId" value={assignment.id} />
        <button
          type="submit"
          className="group flex h-full w-full cursor-pointer flex-col gap-2 rounded-3xl border border-foreground/10 bg-card p-6 text-left shadow-[0_1px_2px_rgba(0,0,0,0.04),0_8px_24px_-12px_rgba(0,0,0,0.12)] transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/30 hover:shadow-[0_2px_4px_rgba(0,0,0,0.05),0_16px_32px_-12px_rgba(0,0,0,0.18)] active:scale-[0.99]"
        >
          <span className="text-base font-semibold tracking-tight text-foreground group-hover:text-primary">
            {assignment.taskTitle}
          </span>
          {assignment.taskDescription ? (
            <span className="whitespace-pre-line text-sm leading-relaxed text-muted-foreground">
              {assignment.taskDescription}
            </span>
          ) : null}
          <span className="mt-auto inline-flex cursor-pointer items-center gap-1.5 pt-3 text-sm font-medium text-primary">
            Ver tarea
            <ArrowUpRightIcon
              className="size-4 transition-transform duration-200 group-hover:translate-x-0.5 group-hover:-translate-y-0.5"
              aria-hidden
            />
          </span>
        </button>
      </form>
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

  return (
    <div className="space-y-6">
      {/* Page title + refresh */}
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">Tareas de hoy</h1>
          <p className="mt-1 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            <CalendarDaysIcon className="size-4" aria-hidden />
            {longToday}
          </p>
        </div>
        <form action="/mis-tareas" method="get">
          <Button type="submit" variant="outline" size="sm" className="gap-1.5">
            <RefreshCwIcon className="size-3.5" aria-hidden />
            Actualizar
          </Button>
        </form>
      </header>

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
        <ul className="grid gap-4 sm:grid-cols-2">
          {assignments.map((assignment) => (
            <TaskCard key={assignment.id} assignment={assignment} />
          ))}
        </ul>
      )}
    </div>
  )
}
