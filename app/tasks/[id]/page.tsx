import { redirect } from "next/navigation"
import { ArchiveIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { TaskSheetDetail } from "@/components/feature/task-sheet-detail"
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getActiveExcessForRange } from "@/lib/db/repos/gap-justifications-switch"
import { getTask } from "@/lib/services/tasks"
import { getTaskPauseTotalsForRange, getTaskSheetView, getTaskGoals, getTaskGoalView } from "@/lib/services/task-sheets"
import type { SheetPauseTotals } from "@/lib/domain/baches"
import type { TaskGapDetail } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"

export const metadata = {
  title: "Tarea",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  params: Promise<{ id: string }>
  searchParams: Promise<{ celula?: string }>
}

/**
 * Task detail: when the task has a linked Google Sheets planilla, this page
 * shows the imported counts (per member, per day, with the result breakdown),
 * gap analysis, per-row detail via accordion, and embedded goal management.
 *
 * El filtro por célula es 100% CLIENT-SIDE: el server trae los datos de
 * TODA la tarea (unscoped) y `TaskSheetDetail` filtra al instante — sin
 * round-trip, sin skeleton. `?celula=` solo define el default inicial.
 */
export default async function TaskDetailPage({ params, searchParams }: Props) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  const { id } = await params
  const { celula } = await searchParams

  const task = await getTask(id)
  if (!task) redirect("/tasks")
  if (!task.sheetUrl) redirect("/tasks")

  const viewer = { id: userId, role: user?.role ?? "supervisor" }

  // Todos los datos de la tarea (todas las células) de una sola llamada —
  // el cambio de célula filtra en el cliente, sin re-consulta.
  const [fullView, allGoals] = await Promise.all([
    getTaskSheetView(viewer, id, null, { unscoped: true }),
    getTaskGoals(userId),
  ])

  // Célula por default: la del supervisor (si está en el roster); la PM ve
  // todas. `?celula=` inicial del deep-link manda.
  const celulas = fullView.celulas
  const defaultCelula =
    celula && celulas.includes(celula)
      ? celula
      : user?.role !== "pm" && user?.celula && celulas.includes(user.celula)
        ? user.celula
        : null

  const taskGoals = allGoals.filter((g) => g.taskId === id)
  const taskGoalViews = await Promise.all(
    taskGoals.map((g) => getTaskGoalView(g)),
  )

  // Neto de entrada para el chip por miembro SIN alcance (cierre del residual
  // 2026-09-25): contados (`pauseTotals`, modelo nuevo exceso+bache+fuera) +
  // exceso justificado, AMBOS con UNA sola lectura acotada al rango de la vista
  // (min/max de los stats servidos, no N queries por miembro/día).
  //
  // - Exceso: `getActiveExcessForRange` filtrada a la tarea y al roster en
  //   memoria (anclaje propio 083, nunca ventana sintética), capeada al exceso
  //   neto por día (ver `pendingTaskDayLibres`).
  // - Contados: `getTaskPauseTotalsForRange` (UN escaneo del rango: seek
  //   indexado <= 92 días, si no UN scan por miembros filtrado en memoria —
  //   mismo costo que la vista ya paga vía derivado; busy+cobertura en batch).
  // Fail-open: si alguna lectura falla, esa prop queda undefined y el chip usa
  // el legacy bache-only SOLO en ese caso (nunca como estado normal).
  let justifiedExcessByMemberDate: Map<string, Map<string, number>> | undefined
  let pauseTotals: Map<string, Map<string, SheetPauseTotals>> | undefined
  // Ventanas intra de bache del rango: el header las necesita para descontar la
  // justificación de un intra (auditoría 2026-09-30 — su `seconds` es el
  // remanente `net − M` y su ventana es el span de la fila, así que sin esta
  // lista el chip nunca lo descontaría).
  let intraBacheWindows: Map<string, Map<string, TaskGapDetail[]>> | undefined
  {
    let minDate: string | null = null
    let maxDate: string | null = null
    for (const byDate of fullView.stats.values()) {
      for (const date of byDate.keys()) {
        if (minDate === null || date < minDate) minDate = date
        if (maxDate === null || date > maxDate) maxDate = date
      }
    }
    const desde = minDate ?? todayISO()
    const hasta = maxDate ?? todayISO()
    const visibleIds = new Set(fullView.members.map((member) => member.memberId))
    try {
      const excessRows = await getActiveExcessForRange(desde, hasta)
      const byMember = new Map<string, Map<string, number>>()
      for (const row of excessRows) {
        if (row.anchorKind !== "excess" || row.taskId !== id) continue
        if (!row.memberId || !visibleIds.has(row.memberId)) continue
        if (!row.excessDate || !row.excessPeriod || row.excessDate < desde || row.excessDate > hasta) continue
        const seconds = Math.max(0, Math.round(Number(row.minutes) * 60))
        if (seconds <= 0) continue
        let byDate = byMember.get(row.memberId)
        if (!byDate) {
          byDate = new Map()
          byMember.set(row.memberId, byDate)
        }
        byDate.set(row.excessDate, (byDate.get(row.excessDate) ?? 0) + seconds)
      }
      if (byMember.size > 0) justifiedExcessByMemberDate = byMember
    } catch {
      // Best-effort: sin justificaciones el header muestra el bruto (el número
      // no cambia) — la vista nunca rompe por esta lectura.
      justifiedExcessByMemberDate = undefined
    }
    try {
      const counted = await getTaskPauseTotalsForRange(id, [...visibleIds], desde, hasta)
      if (counted.pauseTotals.size > 0) pauseTotals = counted.pauseTotals
      if (counted.intraBacheWindows.size > 0) intraBacheWindows = counted.intraBacheWindows
    } catch {
      // Fail-open: sin contados el chip usa el legacy bache-only SOLO en este
      // caso — la vista nunca rompe por esta lectura.
      pauseTotals = undefined
      intraBacheWindows = undefined
    }
  }

  // Activos para la lista; archivados CON período fijo para el historial.
  const activeGoalViews = taskGoalViews.filter((v) => v.goal.status === "active")
  const archivedGoalViews = taskGoalViews
    .filter((v) => v.goal.status === "archived" && v.goal.endDate)
    .sort((a, b) => (b.goal.endDate ?? "").localeCompare(a.goal.endDate ?? ""))

  return (
    <div className="space-y-6">
      <SyncWatcher initialLastSyncedAt={fullView.task.lastSyncedAt} />
      <PageHeader
        eyebrow="Tarea"
        title="Conteos de la planilla"
        description={`Importados automáticamente desde la hoja vinculada a "${fullView.task.title}".`}
      />

      {fullView.task.archivedAt ? (
        <Alert>
          <ArchiveIcon className="size-4" aria-hidden />
          <AlertTitle>Iniciativa archivada</AlertTitle>
          <AlertDescription>
            No se sincroniza. El historial se conserva.
          </AlertDescription>
        </Alert>
      ) : null}

      <TaskSheetDetail
        task={fullView.task}
        members={fullView.members}
        stats={fullView.stats}
        elapsed={fullView.elapsed}
        gaps={fullView.gaps}
        gapDetails={fullView.gapDetails}
        intensity={fullView.intensity}
        pauseTotals={pauseTotals}
        intraBacheWindows={intraBacheWindows ?? fullView.intraBacheWindows}
        justifiedExcessByMemberDate={justifiedExcessByMemberDate}
        defaultCelula={defaultCelula}
        showCelulaFilter
        goalViews={activeGoalViews}
        archivedGoalViews={archivedGoalViews}
        readOnly={viewer.role === "pm"}
        viewerCelula={user?.celula ?? null}
      />
    </div>
  )
}
