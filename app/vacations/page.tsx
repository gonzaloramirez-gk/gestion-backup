import type { Metadata } from "next"
import { redirect } from "next/navigation"
import { LuggageIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { VacationApprovals } from "@/components/feature/vacation-approvals"
import { VacationCellCalendar } from "@/components/feature/vacation-cell-calendar"
import { VacationConfigForm } from "@/components/feature/vacation-config-form"
import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getMembers } from "@/lib/services/members"
import { getVacationConfig, listVacationsByCelula } from "@/lib/services/vacations"
import type { Member } from "@/lib/domain"

export const metadata: Metadata = {
  title: "Vacaciones",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /vacations (supervisor) — aprobación de la célula + configuración por
 * usuario (VR-3, VR-7). El primer supervisor que aprueba cuenta; el resto es
 * no-op. Si el supervisor no tiene célula definida, muestra el estado legacy
 * (su roster como dominio, D9).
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

  const allMembers = await listMembersGlobalWithPerson()
  const cellMembers: Member[] = allMembers
    .filter((member) => (member.celula ?? member.userId) === cellKey)
    .map((member) => ({
      id: member.id,
      name: member.displayName ?? member.name,
      role: "Miembro",
      status: "active" as const,
      joinedAt: "",
    }))

  const memberConfigs = await Promise.all(
    members.map(async (member) => ({ member, config: await getVacationConfig(member.id) })),
  )

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        eyebrow="Vacaciones"
        title="Vacaciones"
        description="Aprobá los pedidos de tu célula y configurá antigüedad y máximo de bloques por persona."
      />

      <div className="grid items-start gap-6 lg:grid-cols-2">
        <section aria-labelledby="vacations-approvals-heading">
          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle id="vacations-approvals-heading">Pedidos pendientes</AppleCardTitle>
                <AppleCardDescription>
                  El primero que aprueba decide; los demás supervisores ven el pedido ya resuelto. La PM aprueba aparte.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            <VacationApprovals requests={requests} />
          </AppleCard>
        </section>

        <section aria-labelledby="vacations-config-heading">
          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle id="vacations-config-heading">Configuración por persona</AppleCardTitle>
                <AppleCardDescription>
                  Antigüedad (años, dato informativo) y máximo de bloques: 2 por defecto (14 días), hasta 3 (21 días)
                  para los usuarios a los que se los asignes.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            {memberConfigs.length === 0 ? (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">
                Todavía no tenés miembros en tu equipo.
              </p>
            ) : (
              <ul className="divide-y divide-foreground/5">
                {memberConfigs.map(({ member, config }) => (
                  <li key={member.id} className="flex flex-wrap items-center justify-between gap-3 px-2 py-3 sm:px-3">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-semibold text-foreground">{member.name}</p>
                      <p className="truncate text-xs text-muted-foreground">{member.role}</p>
                    </div>
                    <VacationConfigForm memberId={member.id} memberName={member.name} config={config} />
                  </li>
                ))}
              </ul>
            )}
          </AppleCard>
        </section>
      </div>

      <section aria-labelledby="vacations-cell-calendar-heading">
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
          <VacationCellCalendar requests={requests} members={cellMembers} />
        </AppleCard>
      </section>
    </div>
  )
}