import { PageHeader } from "@/components/layout/page-header"
import { DailyTaskAssign } from "@/components/feature/daily-task-assign"
import { DailyTaskBank } from "@/components/feature/daily-task-bank"
import { DailyTaskPmView } from "@/components/feature/daily-task-pm-view"
import { DailyTaskSummarySection } from "@/components/feature/daily-task-summary"
import { AccessLogsSection } from "@/components/feature/daily-task-access-logs"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listCelulas, listPersonsByCelula } from "@/lib/db/repos/people"
import { listAccessLogs } from "@/lib/db/repos/login-logs"
import {
  buildSummary,
  celulaByPersonIndex,
  checkLinkHealth,
  listBankTasks,
} from "@/lib/services/daily-tasks"
import { todayISO, isISODate } from "@/lib/domain/date"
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

  const [bankTasks, peopleByCelula, accessLogs] = await Promise.all([
    listBankTasks(userId),
    Promise.all(celulas.map(async (celula) => [celula, await listPersonsByCelula(celula)] as const)).then((entries) =>
      Object.fromEntries(entries),
    ),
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
        description="Asigná tareas por día, seguí el resumen de aperturas y administrá el banco compartido."
      />

      <DailyTaskAssign
        tasks={bankTasks}
        celulas={celulas}
        peopleByCelula={peopleByCelula}
        defaultCelula={user?.celula ?? null}
      />
      <DailyTaskSummarySection initialSummary={initialSummary} />
      <AccessLogsSection entries={accessLogs} selectedDate={date && isISODate(date) ? date : null} />
      <DailyTaskBank tasks={bankTasks} linkHealth={linkHealth} />
    </div>
  )
}
