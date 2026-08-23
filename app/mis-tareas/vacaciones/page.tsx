import type { Metadata } from "next"
import { LuggageIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { VacationCellCalendar } from "@/components/feature/vacation-cell-calendar"
import { VacationRequestForm } from "@/components/feature/vacation-request-form"
import { VacationRequestList } from "@/components/feature/vacation-request-list"
import { VacationRulesCard } from "@/components/feature/vacation-rules-card"
import { requirePerson } from "@/lib/auth-guard"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { getAllHolidaysCached } from "@/lib/services/holidays"
import { getVacationConfig, listVacationsByCelula, listVacationsByMember, listMembersForPerson } from "@/lib/services/vacations"
import type { Member } from "@/lib/domain"

export const metadata: Metadata = {
  title: "Vacaciones",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** Miembros de la célula para el timeline (solo lectura del roster global). */
function membersOfCell(
  all: Array<{ id: string; name: string; displayName: string | null; userId: string; celula: string | null }>,
  cellKey: string,
): Member[] {
  return all
    .filter((member) => (member.celula ?? member.userId) === cellKey)
    .map((member) => ({
      id: member.id,
      name: member.displayName ?? member.name,
      role: "Miembro",
      status: "active" as const,
      joinedAt: "",
    }))
}

/**
 * /mis-tareas/vacaciones — self-service de vacaciones (VR-8, VR-10).
 * La persona ve SOLO su(s) célula(s): calendario, reglas, sus pedidos y el
 * formulario. Cada miembro linkeado es un dominio de solicitud (D1).
 */
export default async function VacacionesPage() {
  const personId = await requirePerson()
  const members = await listMembersForPerson(personId)
  const allMembers = await listMembersGlobalWithPerson()
  const holidayDates = (await getAllHolidaysCached()).map((holiday) => holiday.date)

  if (members.length === 0) {
    return (
      <div className="space-y-6">
        <header>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">Vacaciones</h2>
          <p className="mt-1.5 text-sm text-muted-foreground">
            Todavía no estás vinculado a ninguna célula. Avisale a tu supervisor para que te vincule.
          </p>
        </header>
        <VacationRulesCard />
      </div>
    )
  }

  // Precomputar los datos de cada miembro (los servicios están memoizados).
  const sections = await Promise.all(
    members.map(async (member) => {
      const cellKey = member.celula ?? member.userId
      const [cellRequests, ownRequests, config] = await Promise.all([
        listVacationsByCelula(cellKey),
        listVacationsByMember(member.id),
        getVacationConfig(member.id),
      ])
      const cellRanges = cellRequests
        .filter((request) => !request.cancelledAt)
        .flatMap((request) => request.blocks.map((block) => ({ start: block.startDate, end: block.endDate })))
      return {
        member,
        cellKey,
        cellRequests,
        ownRequests,
        config,
        cellRanges,
      }
    }),
  )

  return (
    <div className="space-y-8">
      <header className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-xl font-semibold tracking-tight text-foreground sm:text-2xl">Vacaciones</h2>
          <p className="mt-1.5 inline-flex items-center gap-1.5 text-sm text-muted-foreground">
            <LuggageIcon className="size-4" aria-hidden />
            Pedí, editá o cancelá tus vacaciones — cada pedido necesita la aprobación de tu supervisor y del PM.
          </p>
        </div>
      </header>

      <VacationRulesCard />

      {sections.map(({ member, cellKey, cellRequests, ownRequests, config, cellRanges }) => (
        <section key={member.id} className="space-y-6">
          <header className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-foreground">
              {member.displayName ?? member.name}
            </h3>
            <span className="rounded-full bg-foreground/5 px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              Célula: {member.celula ?? "sin nombre"}
            </span>
          </header>

          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle>Vacaciones de mi célula</AppleCardTitle>
                <AppleCardDescription>
                  Calendario compartido: nadie de la célula puede superponerse con otro pedido.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            <VacationCellCalendar requests={cellRequests} members={membersOfCell(allMembers, cellKey)} />
          </AppleCard>

          <div className="grid items-start gap-6 lg:grid-cols-2">
            <AppleCard>
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Mis pedidos</AppleCardTitle>
                  <AppleCardDescription>
                    Estado y motivo de cada rechazo. Podés editar o cancelar hasta 30 días antes del inicio.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <VacationRequestList
                requests={ownRequests}
                memberName={member.displayName ?? member.name}
                config={config}
                holidays={holidayDates}
                cellRanges={cellRanges}
              />
            </AppleCard>

            <AppleCard>
              <AppleCardHeader>
                <div>
                  <AppleCardTitle>Nueva solicitud</AppleCardTitle>
                  <AppleCardDescription>
                    Elegí un lunes de inicio y la cantidad de bloques: el preview te muestra el plan y las reglas.
                  </AppleCardDescription>
                </div>
              </AppleCardHeader>
              <VacationRequestForm
                memberId={member.id}
                memberName={member.displayName ?? member.name}
                cellName={member.celula ?? "sin nombre"}
                config={config}
                holidays={holidayDates}
                cellRanges={cellRanges}
              />
            </AppleCard>
          </div>
        </section>
      ))}
    </div>
  )
}