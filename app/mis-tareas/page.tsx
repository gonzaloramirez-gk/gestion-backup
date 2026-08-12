import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { ArrowUpRightIcon, CalendarDaysIcon, CheckCheckIcon, CircleHelpIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Badge } from "@/components/ui/badge"
import { getPersonSession } from "@/lib/auth"
import { todaysForPerson } from "@/lib/services/daily-tasks"
import { toArgDate } from "@/lib/domain/date"
import type { AssignmentWithDetails } from "@/lib/db/repos/task-assignments"

export const metadata: Metadata = {
  title: "Mis tareas",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** One task card — a plain form POSTs the open event, then 303s to the link (design D6). */
function TaskCard({ assignment }: { assignment: AssignmentWithDetails }) {
  return (
    <li>
      <form method="POST" action="/api/mis-tareas/open" className="h-full">
        <input type="hidden" name="assignmentId" value={assignment.id} />
        <button
          type="submit"
          className="group flex h-full w-full flex-col gap-2 rounded-2xl border border-foreground/10 bg-card p-5 text-left transition-all hover:border-primary/40 hover:shadow-md active:scale-[0.99]"
        >
          <span className="flex items-start justify-between gap-3">
            <span className="text-base font-semibold tracking-tight text-foreground group-hover:text-primary">
              {assignment.taskTitle}
            </span>
            <ArrowUpRightIcon className="size-4 shrink-0 text-muted-foreground transition-colors group-hover:text-primary" aria-hidden />
          </span>
          {assignment.taskDescription ? (
            <span className="text-sm text-muted-foreground">{assignment.taskDescription}</span>
          ) : null}
          <span className="mt-auto pt-1 text-xs font-medium text-muted-foreground">
            Abrir tarea → se registra la apertura automáticamente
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

  const assignments = session.personId ? await todaysForPerson(session.personId) : []
  const today = toArgDate(new Date().toISOString())

  return (
    <div className="mx-auto max-w-2xl space-y-6">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <p className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Mis tareas</p>
          <h1 className="mt-1 text-2xl font-semibold tracking-tight text-foreground sm:text-3xl">Hoy</h1>
        </div>
        <Badge variant="outline" className="gap-1.5 bg-card py-1.5 tabular-nums">
          <CalendarDaysIcon className="size-3.5" aria-hidden />
          {today}
        </Badge>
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

      <p className="text-center text-xs text-muted-foreground">
        Sesión válida hasta las 09:00 de mañana (ART). Tu supervisor ve si abriste cada tarea y cuándo.
      </p>
    </div>
  )
}
