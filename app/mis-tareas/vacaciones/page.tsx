import type { Metadata } from "next"
import { LuggageIcon } from "lucide-react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { VacationPlanner } from "@/components/feature/vacation-planner"
import { VacationRequestList } from "@/components/feature/vacation-request-list"
import { VacationRulesCard } from "@/components/feature/vacation-rules-card"
import { requirePerson } from "@/lib/auth-guard"
import { getAllHolidaysCached } from "@/lib/services/holidays"
import { getVacationConfig, listVacationsByCelula, listVacationsByMember, listMembersForPerson } from "@/lib/services/vacations"
import { todayISO } from "@/lib/domain/date"

export const metadata: Metadata = {
  title: "Vacaciones",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /mis-tareas/vacaciones — self-service de vacaciones v3 (VR-8, VR-10).
 * Por miembro linkeado: header → reglas → vacation-planner (calendario +
 * resumen = la ÚNICA superficie de pedido) → lista de pedidos. La persona ve
 * SOLO su(s) célula(s).
 *
 * Wiring v3:
 * - `usedBlocks` se computa ACÁ server-side (misma lógica que el helper
 *   activo `activeBlockCount` del service): suma blocks.length de los pedidos
 *   propios no cancelados → límite ACUMULADO para el preview y el planner.
 * - `cellRanges` EXCLUYE los pedidos del propio member (request.memberId ===
 *   member.id) para que el preview nunca marque a la persona contra sí misma
 *   (fix doble submit).
 * - `today` (todayISO ART) se pasa al planner → resumen para un preview
 *   determinista, igual que en la validación server-side.
 */
export default async function VacacionesPage() {
  const personId = await requirePerson()
  const members = await listMembersForPerson(personId)
  const holidayDates = (await getAllHolidaysCached()).map((holiday) => holiday.date)
  const today = todayISO()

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
      // Límite ACUMULADO (espejo de activeBlockCount del service): semanas de
      // los pedidos propios activos (no cancelados).
      const usedBlocks = ownRequests
        .filter((request) => !request.cancelledAt)
        .reduce((total, request) => total + request.blocks.length, 0)
      // Pre-check de solapamiento EXCLUYENDO al propio member (doble submit).
      const cellRanges = cellRequests
        .filter((request) => !request.cancelledAt && request.memberId !== member.id)
        .flatMap((request) => request.blocks.map((block) => ({ start: block.startDate, end: block.endDate })))
      return {
        member,
        cellKey,
        cellRequests,
        ownRequests,
        config,
        cellRanges,
        usedBlocks,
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

      {sections.map(({ member, cellRequests, ownRequests, config, cellRanges, usedBlocks }) => (
        <section key={member.id} className="space-y-6">
          <header className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold tracking-tight text-foreground">
              {member.displayName ?? member.name}
            </h3>
            <span className="rounded-full bg-foreground/5 px-2.5 py-0.5 text-xs font-medium text-muted-foreground">
              Célula: {member.celula ?? "sin nombre"}
            </span>
          </header>

          <VacationRulesCard />

          <AppleCard>
            <AppleCardHeader>
              <div>
                <AppleCardTitle>Pedir vacaciones</AppleCardTitle>
                <AppleCardDescription>
                  Elegí tus semanas en el calendario: el plan te muestra las reglas y podés enviarlo directo.
                </AppleCardDescription>
              </div>
            </AppleCardHeader>
            <VacationPlanner
              memberId={member.id}
              memberName={member.displayName ?? member.name}
              cellName={member.celula ?? "sin nombre"}
              cellRequests={cellRequests}
              config={config}
              holidays={holidayDates}
              cellRanges={cellRanges}
              usedBlocks={usedBlocks}
              today={today}
            />
          </AppleCard>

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
              usedBlocks={usedBlocks}
              today={today}
            />
          </AppleCard>
        </section>
      ))}
    </div>
  )
}
