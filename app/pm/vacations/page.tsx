import type { Metadata } from "next"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { PmVacationsTabs } from "@/components/feature/pm-vacations-tabs"
import { SupervisorVacationPlanner } from "@/components/feature/supervisor-vacation-planner"
import { requirePm } from "@/lib/auth-guard"
import { listSupervisorsForPm } from "@/lib/db/repos/users-switch"
import { getAllHolidaysCached } from "@/lib/services/holidays"
import { listVacationsByCelula } from "@/lib/services/vacations"
import {
  getSupervisorVacationConfig,
  listAllSupervisorVacations,
  listSupervisorVacationsByCelula,
  listSupervisorVacationsByUser,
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
  const pmUserId = await requirePm()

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

  // Vacaciones de la PROPIA PM (decisión con el usuario): se cargan desde acá,
  // quedan 'approved' al instante porque nadie la valida, y comparten el pool
  // global de supervisores — ellos las ven en su calendario y no pueden pedir
  // esas semanas.
  const [myPmRequests, allStaffRequests, pmConfig] = await Promise.all([
    listSupervisorVacationsByUser(pmUserId),
    listAllSupervisorVacations(),
    getSupervisorVacationConfig(pmUserId),
  ])
  const pmPlannerCellRequests = allStaffRequests.map((request) => ({
    id: request.id,
    status: request.status,
    blocks: request.blocks,
    memberName:
      request.userId === pmUserId
        ? "Vos"
        : `${supervisorNames[request.userId] ?? "Supervisor"} (${request.celula})`,
  }))
  const otherStaffRequests = allStaffRequests.filter((request) => request.userId !== pmUserId)
  const pmUsedBlocks = myPmRequests
    .filter((request) => request.status !== "cancelled")
    .reduce((total, request) => total + request.blocks.length, 0)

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
          calendarUnpublished={unified.unpublished}
          meetingsByMember={meetingsByMember}
        />
      )}

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="pm-self-vacations-heading">Mis vacaciones</AppleCardTitle>
            <AppleCardDescription>
              Se confirman al enviar: nadie te valida. Bloquean las semanas de los supervisores
              igual que las de ellos, y ellos las ven en su calendario.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        <SupervisorVacationPlanner
          userId={pmUserId}
          cellRequests={pmPlannerCellRequests}
          supervisorRequests={otherStaffRequests}
          myRequests={myPmRequests}
          config={{ maxBlocks: pmConfig.maxBlocks }}
          holidays={holidays.map((holiday) => holiday.date)}
          usedBlocks={pmUsedBlocks}
          today={today}
          autoApproved
        />
      </AppleCard>
    </div>
  )
}
