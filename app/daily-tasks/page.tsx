import { PageHeader } from "@/components/layout/page-header"
import { DailyTasksClient } from "@/components/feature/daily-tasks-client"
import { DailyTaskPmView } from "@/components/feature/daily-task-pm-view"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listCelulas, listPersonsByCelula, type CelulaPerson } from "@/lib/db/repos/people"
import {
  buildSummary,
  celulaByPersonIndex,
  listBankTasks,
} from "@/lib/services/daily-tasks"
import { listGroupsForUser } from "@/lib/services/task-groups"
import { todayISO } from "@/lib/domain/date"

export const metadata = {
  title: "Tareas diarias",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Tareas diarias — banco + asignación + resumen pasivo (supervisor) o vista PM de solo lectura. */
export default async function DailyTasksPage() {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const isPm = user?.role === "pm"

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

  const [bankTasks, peopleByCelula, groups] = await Promise.all([
    listBankTasks(userId),
    Promise.all(celulas.map(async (celula) => [celula, await listPersonsByCelula(celula)] as const)).then((entries) =>
      Object.fromEntries(entries),
    ),
    listGroupsForUser(userId),
  ])

  // Global person list for the group dialog: every person across all celulas,
  // deduped by personId. Reuses CelulaPerson (carries email for the "sin email"
  // warning) — zero extra queries (design D8).
  const globalPeople = Object.values(peopleByCelula)
    .flat()
    .reduce<CelulaPerson[]>((acc, person) => {
      if (!acc.some((p) => p.personId === person.personId)) acc.push(person)
      return acc
    }, [])
  const currentUsername = user?.username ?? null

  return (
    <DailyTasksClient
      initialSummary={initialSummary}
      bankTasks={bankTasks}
      celulas={celulas}
      peopleByCelula={peopleByCelula}
      defaultCelula={user?.celula ?? null}
      initialCelulaByPerson={celulaByPerson}
      groups={groups}
      globalPeople={globalPeople}
      currentUsername={currentUsername}
    />
  )
}
