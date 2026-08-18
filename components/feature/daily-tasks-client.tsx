"use client"

import { useState } from "react"

import { PageHeader } from "@/components/layout/page-header"
import { DailyTaskAssign } from "@/components/feature/daily-task-assign"
import { DailyTaskBank } from "@/components/feature/daily-task-bank"
import { DailyTaskSummarySection } from "@/components/feature/daily-task-summary"
import type { DaySummary } from "@/lib/services/daily-tasks"
import type { BankTask } from "@/lib/db/repos/task-bank"
import type { CelulaPerson } from "@/lib/db/repos/people"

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
}: {
  initialSummary: DaySummary
  bankTasks: BankTask[]
  celulas: string[]
  peopleByCelula: Record<string, CelulaPerson[]>
  defaultCelula: string | null
  initialCelulaByPerson: Record<string, string[]>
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
        onAssigned={() => setRefreshKey((k) => k + 1)}
      />
      <DailyTaskSummarySection
        initialSummary={initialSummary}
        celulas={celulas}
        defaultCelula={defaultCelula}
        initialCelulaByPerson={initialCelulaByPerson}
        refreshKey={refreshKey}
      />
      <DailyTaskBank tasks={bankTasks} />
    </div>
  )
}
