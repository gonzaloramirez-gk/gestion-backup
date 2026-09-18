import {
  MessageSquareTextIcon,
  StarIcon,
  TargetIcon,
  UsersIcon,
} from "lucide-react"

import { AppleCard, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { MemberTrendRow } from "@/components/feature/member-trend-row"
import { MetricCard } from "@/components/feature/metric-card"
import { QuickAttendance } from "@/components/feature/quick-attendance"
import { SyncWatcher } from "@/components/feature/sync-watcher"
import { PageHeader } from "@/components/layout/page-header"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { getMembers } from "@/lib/services/members"
import { getMemberTrackingSummaries, getTrackingMetrics } from "@/lib/services/tracking"
import { getPresentToday } from "@/lib/services/attendance"
import { listTaskGoals } from "@/lib/db/repos/task-sheets-switch"
import { CelulaLive } from "@/components/feature/celula-live"
import { listCelulas } from "@/lib/db/repos/people-switch"
import { getLiveCellStatus } from "@/lib/services/seguimiento"
import { todayISO } from "@/lib/domain/date"

export const metadata = {
  title: "Panel",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getDataVersion } from "@/lib/db/repos/tasks-switch"
import { redirect } from "next/navigation"

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ celula?: string }>
}) {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  // The PM lands on their supervisor list — the tenant panel is meaningless
  // for an account with no roster of its own.
  if (user?.role === "pm") redirect("/pm")
  const params = await searchParams
  const [members, metrics, allSheetGoals, dataVersion] = await Promise.all([
    getMembers(userId),
    getTrackingMetrics(userId),
    listTaskGoals(userId),
    getDataVersion(),
  ])
  const summaries = await getMemberTrackingSummaries(userId, members)
  const presentToday = await getPresentToday(userId, members)
  const activeSheetGoals = allSheetGoals.filter((goal) => goal.status === "active").length

  // "Ahora en mi célula": live strip sobre la célula propia (?celula=
  // override validado contra células conocidas, mismo patrón que
  // /seguimiento). Solo supervisores con célula; sin célula → sin sección.
  const knownCelulas = user?.role === "supervisor" ? await listCelulas() : []
  const ownCelula = user?.celula ?? null
  const liveCelula =
    params.celula && knownCelulas.includes(params.celula) ? params.celula : ownCelula
  const liveStatus =
    user?.role === "supervisor" && liveCelula
      ? await getLiveCellStatus(liveCelula, todayISO())
      : null

  const averageLabel =
    metrics.averageRating === null ? "Sin registros" : metrics.averageRating.toFixed(1)

  return (
    <div className="space-y-8">
      <SyncWatcher initialDataVersion={dataVersion} />
      <PageHeader
        eyebrow="Seguimiento"
        title="Panel de rendimiento"
        description="Última nota y tendencia de cada persona — entrá a su perfil para ver la evolución completa."
      />

      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <MetricCard
          label="Miembros"
          value={members.length}
          hint="Plantilla activa"
          icon={UsersIcon}
          tone="blue"
          href="/members"
        />
        <MetricCard
          label="Registros"
          value={metrics.recordCount}
          hint="Seguimientos cargados"
          icon={MessageSquareTextIcon}
          tone="violet"
          href="/tracking"
        />
        <MetricCard
          label="Promedio general"
          value={averageLabel}
          hint="Nota 1-5"
          icon={StarIcon}
          tone="green"
          href="/tracking"
        />
        <MetricCard
          label="Objetivos"
          value={activeSheetGoals}
          hint="Activos en planillas"
          icon={TargetIcon}
          tone="amber"
          href="/goals"
        />
      </div>

      {liveStatus ? <CelulaLive status={liveStatus} /> : null}

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Asistencia de hoy</AppleCardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              Marcá quién dio los buenos días y está activo hoy.
            </p>
          </div>
        </AppleCardHeader>
        <QuickAttendance members={members} presentIds={presentToday.map((member) => member.id)} />
      </AppleCard>

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Miembros</AppleCardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              Última nota, tendencia y estado actual por persona.
            </p>
          </div>
        </AppleCardHeader>
        {members.length === 0 ? (
          <Empty>
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <UsersIcon />
              </EmptyMedia>
              <EmptyTitle>Sin miembros aún</EmptyTitle>
            </EmptyHeader>
            <EmptyContent>
              <EmptyDescription>
                La plantilla está vacía — agregá miembros para empezar el seguimiento.
              </EmptyDescription>
            </EmptyContent>
          </Empty>
        ) : (
          <ul className="divide-y divide-foreground/5">
            {summaries.map((summary) => (
              <li key={summary.member.id}>
                <MemberTrendRow
                  member={summary.member}
                  latestRating={summary.latest?.record.rating ?? null}
                  series={summary.series}
                  trend={summary.trend}
                />
              </li>
            ))}
          </ul>
        )}
      </AppleCard>
    </div>
  )
}
