import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { LuggageIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { SupervisorVacationPlanner } from "@/components/feature/supervisor-vacation-planner"
import { VacationApprovals } from "@/components/feature/vacation-approvals"
import { VacationMonthCalendar } from "@/components/feature/vacation-month-calendar"
import { VacationConfigForm } from "@/components/feature/vacation-config-form"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getMembers } from "@/lib/services/members"
import { getAllHolidaysCached } from "@/lib/services/holidays"
import { getVacationConfig, listVacationsByCelula } from "@/lib/services/vacations"
import {
  getSupervisorVacationConfig,
  listAllSupervisorVacations,
  listSupervisorVacationsByUser,
} from "@/lib/services/supervisor-vacations"
import { todayISO } from "@/lib/domain/date"

export const metadata: Metadata = {
  title: "Vacaciones",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /vacations (supervisor) — calendario de la célula en modo display (el MISMO
 * calendario v3 del usuario en readOnly: bandas + feriados, sin selección),
 * TODAS las solicitudes de la célula en grilla de 2 columnas (VR-7: las
 * pendientes con aprobación — el primer supervisor que decide cuenta, la PM
 * aprueba aparte) y configuración de bloques por persona (VR-3, VR-8: 2
 * bloques de 7 días default, 3 para los de mayor antigüedad). Si el
 * supervisor no tiene célula definida, muestra el estado legacy (su roster
 * como dominio, D9).
 */
export default async function VacationsPage() {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || user.role !== "supervisor") redirect("/")

const cellKey = user.celula ?? userId
  const [requests, members] = await Promise.all([
    listVacationsByCelula(cellKey),
    getMembers(userId),
  ])

  // Vacaciones propias del supervisor (self-service) + ocupación de TODOS los
  // OTROS supervisores (supercélula GLOBAL: se ven y se bloquean entre ellos
  // sin importar la célula — decisión con el usuario) para el preview del
  // planner. Los MIEMBROS no entran (no bloquean al supervisor).
  const [mySupervisorRequests, supervisorCellRequests, supervisorConfig] = await Promise.all([
    listSupervisorVacationsByUser(userId),
    listAllSupervisorVacations(),
    getSupervisorVacationConfig(userId),
  ])
  const otherSupervisorRequests = supervisorCellRequests.filter((request) => request.userId !== userId)
  // Resolver el username real por userId (el JOIN del repo no trae username —
  // todas las bandas ajenas llevarían el nombre del propio usuario si se usara
  // user.username). El nombre incluye el origen: la célula para supervisores y
  // "PM" para la propia PM (que se guarda con su id como célula).
  const supervisorUsers = new Map(
    (
      await Promise.all(
        [...new Set(supervisorCellRequests.map((request) => request.userId))].map(
          async (id) => [id, await getUserById(id)] as const,
        ),
      )
    ).map(([id, user]) => [id, user]),
  )
  const staffLabel = (requestUserId: string, celula: string): string => {
    if (requestUserId === userId) return "Vos"
    const user = supervisorUsers.get(requestUserId)
    const name = user?.username ?? "Supervisor"
    return `${name} (${user?.role === "pm" ? "PM" : celula})`
  }
  // Forma mínima del calendario del planner: TODAS las vacaciones de
  // supervisores (propias = "Vos", resto = "username (Celula X)" / "username (PM)")
  // — bandas por estado + semanas ocupadas deshabilitadas (se bloquean entre
  // ellos, PM incluida).
  const plannerCellRequests = supervisorCellRequests.map((request) => ({
    id: request.id,
    status: request.status,
    blocks: request.blocks,
    memberName: staffLabel(request.userId, request.celula),
  }))
  const supervisorUsedBlocks = mySupervisorRequests
    .filter((request) => request.status !== "cancelled")
    .reduce((total, request) => total + request.blocks.length, 0)

  const holidayDates = (await getAllHolidaysCached()).map((holiday) => holiday.date)

  const memberConfigs = await Promise.all(
    members.map(async (member) => ({ member, config: await getVacationConfig(member.id) })),
  )

  const today = todayISO()
  const configsByMemberId = Object.fromEntries(memberConfigs.map(({ member, config }) => [member.id, config]))

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        eyebrow="Vacaciones"
        title="Vacaciones"
        description="Calendario de tu célula, aprobación de pedidos y configuración de bloques por persona."
      />

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="vacations-cell-calendar-heading">Calendario de la célula</AppleCardTitle>
            <AppleCardDescription>
              <span className="inline-flex items-center gap-1.5">
                <LuggageIcon className="size-3.5" aria-hidden />
                {user.celula ?? "Sin célula definida — tu roster como dominio"}
              </span>
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
<VacationMonthCalendar
          readOnly
          cellRequests={requests}
          holidays={holidayDates}
          selectedMondays={[]}
          atMax={false}
          usedBlocks={0}
          maxBlocks={0}
        />
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="vacations-approvals-heading">Solicitudes de la célula</AppleCardTitle>
            <AppleCardDescription>
              Todas las solicitudes de tu célula: aprobá o rechazá las pendientes. El primer supervisor que decide cuenta; la PM aprueba aparte.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        <VacationApprovals
          requests={requests}
          layout="all"
          holidays={holidayDates}
          today={today}
          configsByMemberId={configsByMemberId}
        />
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="vacations-config-heading">Configuración por persona</AppleCardTitle>
            <AppleCardDescription>
              Cantidad de bloques por persona: 2 por defecto (14 días), 3 (21 días) para los usuarios con más antigüedad.
            </AppleCardDescription>
          </div>
        </AppleCardHeader>
        {memberConfigs.length === 0 ? (
          <p className="px-3 py-6 text-center text-sm text-muted-foreground">
            Todavía no tenés miembros en tu equipo.
          </p>
        ) : (
          <div className="grid gap-3 sm:grid-cols-2">
            {memberConfigs.map(({ member, config }) => (
              <div key={member.id} className="rounded-xl ring-1 ring-foreground/5 p-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0">
                    <p className="truncate text-sm font-semibold text-foreground">{member.name}</p>
                    <p className="truncate text-xs text-muted-foreground">{member.role}</p>
                  </div>
                  <VacationConfigForm memberId={member.id} memberName={member.name} config={config} />
                </div>
              </div>
            ))}
          </div>
        )}
      </AppleCard>

      {/* Mis vacaciones: al FINAL de todo (decisión con el usuario) — solo
          calendario + Mis pedidos, sin encabezados. */}
      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle id="vacations-self-heading">Mis vacaciones</AppleCardTitle>
          </div>
        </AppleCardHeader>
        <SupervisorVacationPlanner
          userId={userId}
          cellRequests={plannerCellRequests}
          supervisorRequests={otherSupervisorRequests}
          myRequests={mySupervisorRequests}
          config={{ maxBlocks: supervisorConfig.maxBlocks }}
          holidays={holidayDates}
          usedBlocks={supervisorUsedBlocks}
          today={today}
        />
      </AppleCard>
    </div>
  )
}
