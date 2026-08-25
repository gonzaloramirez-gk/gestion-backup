import { PageHeader } from "@/components/layout/page-header"
import { PmDashboardView } from "@/components/feature/pm-dashboard/view"
import { requirePm } from "@/lib/auth-guard"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { listSupervisorsForPm } from "@/lib/db/repos/users"
import { getPmDashboard } from "@/lib/services/pm-dashboard"
import { isISODate, todayISO } from "@/lib/domain/date"

export const metadata = {
  title: "Panel PM",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

type Props = {
  searchParams: Promise<{ desde?: string; hasta?: string; celula?: string }>
}

/**
 * Bento server-first del PM (spec pm-dashboard): zona roja (M1 logins
 * tardíos, M2 cambio de ubicación, M6 baches), KPIs y bloques por dominio.
 * Los searchParams (desde/hasta/celula) se validan contra isISODate y la
 * lista REAL de células del roster global (patrón app/analytics); cualquier
 * valor inválido cae al default "hoy, todas las células". El drilldown
 * /pm/[userId] queda intacto (links en el strip de supervisores).
 */
export default async function PmPage({ searchParams }: Props) {
  await requirePm()
  const params = await searchParams

  const today = todayISO()
  const desdeParam = params.desde && isISODate(params.desde) ? params.desde : today
  const hastaParam = params.hasta && isISODate(params.hasta) ? params.hasta : today
  // Rango inválido (desde > hasta) → default hoy: filtros siempre sanos.
  const [desde, hasta] = desdeParam <= hastaParam ? [desdeParam, hastaParam] : [today, today]

  const [globalMembers, supervisores] = await Promise.all([
    listMembersGlobalWithPerson(),
    listSupervisorsForPm(),
  ])
  const allCelulas = [
    ...new Set(globalMembers.map((m) => m.celula).filter((c): c is string => Boolean(c))),
  ].sort((a, b) => a.localeCompare(b, "es"))
  const celula = params.celula && allCelulas.includes(params.celula) ? params.celula : null

  const data = await getPmDashboard({ desde, hasta, celula })

  return (
    <div className="space-y-6">
      <PageHeader
        eyebrow="Project Manager"
        title="Panel del PM"
        description="Zona roja (M1/M2/M6), KPIs y bloques por dominio — todo el día operativo de todas las células en una vista."
      />
      <PmDashboardView
        data={data}
        filters={{ desde, hasta, celula }}
        celulas={allCelulas}
        supervisores={supervisores.map((s) => ({ userId: s.id, username: s.username, celula: s.celula }))}
      />
    </div>
  )
}