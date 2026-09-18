import type { Metadata } from "next"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard } from "@/components/feature/card"
import { PmVacationsTabs } from "@/components/feature/pm-vacations-tabs"
import { requirePm } from "@/lib/auth-guard"
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch"
import { getAllHolidaysCached } from "@/lib/services/holidays"
import { listVacationsByCelula } from "@/lib/services/vacations"
import {
  getSupervisorVacationConfig,
  listSupervisorVacationsByCelula,
} from "@/lib/services/supervisor-vacations"
import { listUnifiedCalendar } from "@/lib/services/timeoff"
import { listMeetingsByMembers } from "@/lib/services/google-meetings"
import { addDays, todayISO } from "@/lib/domain/date"

export const metadata: Metadata = {
  title: "Vacaciones",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /pm/vacations (PM) — dos tabs (shadcn Tabs, default "Vacaciones"):
 *
 * - "Vacaciones": el espejo de /vacations para TODAS las células (el MISMO
 *   calendario mensual readOnly + TODAS las solicitudes de cada célula con su
 *   columna de aprobación PM + card "Feriados"). Contenido actual intacto vía
 *   <PmVacationsView .../> (cero disrupción).
 * - "Calendario": timeline semanal UNIFICADO de todas las células
 *   (LeaveTimeline con members + entries de listUnifiedCalendar(), agrupados
 *   por célula): ausencias manuales + licencias PeopleForce + reuniones de
 *   Google Calendar (con switch para mostrar/ocultar).
 *
 * Las células se construyen desde listSupervisorsForPm() agrupando por
 * cellKey (users.celula del supervisor, fallback legacy a su id).
 */
export default async function PmVacationsPage() {
  await requirePm()

  const [supervisors, holidays, unified] = await Promise.all([
    listSupervisorsForPm(),
    getAllHolidaysCached(),
    listUnifiedCalendar(),
  ])

  const byKey = new Map<string, { cellKey: string; label: string }>()
  for (const sup of supervisors) {
    const cellKey = sup.celula ?? sup.id
    if (!byKey.has(cellKey)) byKey.set(cellKey, { cellKey, label: sup.celula ?? sup.username })
  }
  const cells = [...byKey.values()].sort((a, b) => a.label.localeCompare(b.label, "es"))

  const requestsByCell = Object.fromEntries(
    await Promise.all(cells.map(async (cell) => [cell.cellKey, await listVacationsByCelula(cell.cellKey)] as const)),
  )

  // Vacaciones de supervisores por célula (solo PM + supervisores las ven) +
  // nombres y config de máx de bloques por supervisor para la card del PM.
  const supervisorRequestsByCell = Object.fromEntries(
    await Promise.all(
      cells.map(async (cell) => [cell.cellKey, await listSupervisorVacationsByCelula(cell.cellKey)] as const),
    ),
  )
  const supervisorNames = Object.fromEntries(supervisors.map((sup) => [sup.id, sup.username]))
  const supervisorConfigs = Object.fromEntries(
    await Promise.all(
      supervisors.map(async (sup) => [sup.id, (await getSupervisorVacationConfig(sup.id)).maxBlocks] as const),
    ),
  )

  // Google Calendar meetings around today (±45 days so the weekly timeline
  // navigation never runs out of meetings). Same window as the supervisor
  // and PM cell calendars; reads the shared DB cache (no Google fetch).
  const today = todayISO()
  const meetingsByMember = await listMeetingsByMembers(unified.members, addDays(today, -45), addDays(today, 45))

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        eyebrow="Vacaciones"
        title="Vacaciones"
        description="Pestaña Vacaciones: calendario y solicitudes por célula. Pestaña Calendario: vista semanal unificada de todas las células."
      />

      {cells.length === 0 ? (
        <AppleCard>
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">No hay supervisores registrados.</p>
        </AppleCard>
      ) : (
        <PmVacationsTabs
          cells={cells}
          requestsByCell={requestsByCell}
          holidays={holidays}
          supervisorRequestsByCell={supervisorRequestsByCell}
          supervisorNames={supervisorNames}
          supervisorConfigs={supervisorConfigs}
          calendarMembers={unified.members}
          calendarEntries={unified.entries}
          meetingsByMember={meetingsByMember}
        />
      )}
    </div>
  )
}
