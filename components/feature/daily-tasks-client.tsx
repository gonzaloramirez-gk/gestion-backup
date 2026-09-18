"use client"

import { useState } from "react"

import { PageHeader } from "@/components/layout/page-header"
import { DailyTaskAssign } from "@/components/feature/daily-task-assign"
import { DailyTaskBank } from "@/components/feature/daily-task-bank"
import { DailyTaskSummarySection } from "@/components/feature/daily-task-summary"
import type { DaySummary } from "@/lib/services/daily-tasks"
import type { BankTask } from "@/lib/db/repos/task-bank-switch"
import type { CelulaPerson } from "@/lib/db/repos/people-switch"
import type { GroupWithMembers } from "@/lib/db/repos/task-groups-switch"

/**
 * Supervisor daily-tasks client: wires "assign" → summary refresh so the
 * Resumen del día updates right after a new assignment (no reload needed).
 */
export function DailyTasksClient({
  initialSummary,
  bankTasks,
  celulas,
  peopleByCelula,
  defaultCelula,
  initialCelulaByPerson,
  groups,
  globalPeople,
  currentUsername,
  weekend,
}: {
  initialSummary: DaySummary
  bankTasks: BankTask[]
  celulas: string[]
  peopleByCelula: Record<string, CelulaPerson[]>
  defaultCelula: string | null
  initialCelulaByPerson: Record<string, string[]>
  groups: GroupWithMembers[]
  globalPeople: CelulaPerson[]
  currentUsername: string | null
  /** Effective guardias weekend the in-modal group sync copies from. */
  weekend: { saturday: string; sunday: string }
}) {
  const [refreshKey, setRefreshKey] = useState(0)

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
        defaultCelula={defaultCelula}
        groups={groups}
        globalPeople={globalPeople}
        weekend={weekend}
        onAssigned={() => setRefreshKey((k) => k + 1)}
      />
      <DailyTaskSummarySection
        initialSummary={initialSummary}
        celulas={celulas}
        defaultCelula={defaultCelula}
        initialCelulaByPerson={initialCelulaByPerson}
        groups={groups}
        currentUsername={currentUsername}
        refreshKey={refreshKey}
      />
      <DailyTaskBank tasks={bankTasks} />
    </div>
  )
}
