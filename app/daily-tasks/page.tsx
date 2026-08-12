import { TriangleAlertIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { DailyTaskAssign } from "@/components/feature/daily-task-assign"
import { DailyTaskBank } from "@/components/feature/daily-task-bank"
import { DailyTaskPmView } from "@/components/feature/daily-task-pm-view"
import { DailyTaskSummarySection } from "@/components/feature/daily-task-summary"
import { AccessLogsSection } from "@/components/feature/daily-task-access-logs"
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listCelulas, listPersonsByCelula } from "@/lib/db/repos/people"
import { listAccessLogs } from "@/lib/db/repos/login-logs"
import {
  buildSummary,
  celulaByPersonIndex,
  checkLinkHealth,
  listBankTasks,
  listUnmatchedLogins,
} from "@/lib/services/daily-tasks"
import { todayISO, formatArgDateTime, isISODate } from "@/lib/domain/date"
import type { LinkHealth } from "@/lib/services/daily-tasks"

export const metadata = {
  title: "Tareas diarias",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Tareas diarias — banco + asignación + resumen pasivo (supervisor) o vista PM de solo lectura. */
export default async function DailyTasksPage({ searchParams }: { searchParams: Promise<{ date?: string }> }) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const isPm = user?.role === "pm"
  const { date } = await searchParams

  const today = todayISO()
  const [celulas, initialSummary, celulaByPerson] = await Promise.all([listCelulas(), buildSummary(today), celulaByPersonIndex()])

  if (isPm) {
    return (
      <div className="space-y-6">
        <PageHeader
          eyebrow="Operación"
          title="Tareas diarias"
          description="Seguimiento pasivo de las tareas del día asignadas por cada supervisor — vista PM de solo lectura."
        />
        <DailyTaskPmView initialSummary={initialSummary} celulas={celulas} celulaByPerson={celulaByPerson} />
      </div>
    )
  }

  const [bankTasks, peopleByCelula, unmatched, accessLogs] = await Promise.all([
    listBankTasks(userId),
    Promise.all(celulas.map(async (celula) => [celula, await listPersonsByCelula(celula)] as const)).then((entries) =>
      Object.fromEntries(entries),
    ),
    listUnmatchedLogins(10),
    // Filtro por día ART (?date=) o histórico completo.
    date && isISODate(date) ? listAccessLogs({ date }) : listAccessLogs({}),
  ])

  // Best-effort link health per bank row (spec 2.2) — cached per URL.
  const healthEntries = await Promise.all(
    bankTasks.map(async (task) => [task.id, await checkLinkHealth(task.link)] as const),
  )
  const linkHealth: Record<string, LinkHealth> = Object.fromEntries(healthEntries)

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Operación"
        title="Tareas diarias"
        description="Banco de tareas, asignación por día (una, varias o todas las personas de una célula) y resumen pasivo de aperturas."
      />

      <DailyTaskBank tasks={bankTasks} linkHealth={linkHealth} />
      <DailyTaskAssign
        tasks={bankTasks}
        celulas={celulas}
        peopleByCelula={peopleByCelula}
        defaultCelula={user?.celula ?? null}
      />
      <DailyTaskSummarySection initialSummary={initialSummary} />

      <AccessLogsSection entries={accessLogs} selectedDate={date && isISODate(date) ? date : null} />

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle className="flex items-center gap-2">
              <TriangleAlertIcon className="size-4 text-amber-600 dark:text-amber-400" aria-hidden />
              Sin emparejar
            </AppleCardTitle>
            <AppleCardDescription>
              Logins de Google que no matchearon con ninguna persona (design D8): entraron con estado vacío. Vinculá su
              email desde el módulo de Miembros para que la próxima entrada los reconozca.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        {unmatched.length === 0 ? (
          <p className="py-4 text-center text-sm text-muted-foreground">Sin alertas — todos los logins matchearon.</p>
        ) : (
          <ul className="divide-y divide-foreground/5">
            {unmatched.map((log) => (
              <li key={log.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2 text-sm">
                <span className="min-w-0 flex-1 truncate font-medium text-foreground">{log.email}</span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {formatArgDateTime(log.loggedInAt)}
                  {log.ip ? ` · ${log.ip}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </AppleCard>
    </div>
  )
}
