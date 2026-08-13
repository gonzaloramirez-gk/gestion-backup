import { PageHeader } from "@/components/layout/page-header"
import { TaskGoalList } from "@/components/feature/task-goal-list"
import { requireAuth } from "@/lib/auth-guard"
import { getTaskGoalViews } from "@/lib/services/task-sheets"

export const metadata = {
  title: "Objetivos",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /goals — vista recopilada y SOLO LECTURA de todos los objetivos de las
 * tareas con planilla: agrupados por tarea → período → objetivo → miembro.
 * Los objetivos se crean/editan desde el detalle de cada tarea; acá solo se
 * consultan (mismo componente que la vista PM).
 */
export default async function GoalsPage() {
  const userId = await requireAuth()

  const taskGoalViews = await getTaskGoalViews(userId)

  return (
    <div className="space-y-8">
      <PageHeader
        eyebrow="Gestión"
        title="Objetivos"
        description="Objetivos por tarea con planilla — el progreso se actualiza solo con cada sync. Vista de solo lectura: creá o editá objetivos desde el detalle de cada tarea."
      />

      <TaskGoalList views={taskGoalViews} readOnly />
    </div>
  )
}
