import {
  MessageSquareTextIcon,
  StarIcon,
  TargetIcon,
  UsersIcon,
} from "lucide-react"

import { AppleCard, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { CelulaLive, CelulaLiveSkeleton } from "@/components/feature/celula-live"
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
import { getPresentToday, getJustifiedToday } from "@/lib/services/attendance"
import { listTaskGoals } from "@/lib/db/repos/task-sheets-switch"
import { listCelulas } from "@/lib/db/repos/people-switch"
import { getLiveCellStatusUnified } from "@/lib/services/seguimiento"
import { todayISO } from "@/lib/domain/date"
import { Suspense } from "react"

export const metadata = {
  title: "Panel",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * Strip en vivo unificado de la célula (server-first, bajo Suspense): el
 * skeleton pinta mientras se resuelve la timeline del día.
 */
async function LiveCelula({ celula }: { celula: string }) {
  const status = await getLiveCellStatusUnified(celula, todayISO())
  return <CelulaLive status={status} />
}

import { requireAuth } from "@/lib/auth-guard"
import { getCurrentUserId, getPersonSession } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { getDataVersion } from "@/lib/db/repos/tasks-switch"
import { redirect } from "next/navigation"

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ celula?: string }>
}) {
  // Landing por rol (2026-11-26): el empleado logueado con Google va a
  // /mis-tareas; el staff sigue al panel. Sin ninguna sesión, requireAuth
  // manda a /login.
  const staffUserId = await getCurrentUserId()
  if (!staffUserId) {
    const personSession = await getPersonSession()
    if (personSession) redirect("/mis-tareas")
  }
  const userId = staffUserId ?? (await requireAuth())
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
  const justifiedToday = await getJustifiedToday(members.map((member) => member.id), "absence")
  const lateJustifiedToday = await getJustifiedToday(members.map((member) => member.id), "late")
  const activeSheetGoals = allSheetGoals.filter((goal) => goal.status === "active").length

  // "Ahora en mi célula": strip en vivo unificado (plataforma + planilla)
  // sobre la célula propia (?celula= override validado contra células
  // conocidas, mismo patrón que /seguimiento). Solo supervisores con célula;
  // sin célula → sin sección. La carga vive en <LiveCelula> bajo Suspense
  // para que el skeleton pinte mientras se resuelve.
  const knownCelulas = user?.role === "supervisor" ? await listCelulas() : []
  const ownCelula = user?.celula ?? null
  const liveCelula =
    params.celula && knownCelulas.includes(params.celula) ? params.celula : ownCelula
  const showLive = user?.role === "supervisor" && liveCelula !== null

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

      {showLive && liveCelula ? (
        <Suspense fallback={<CelulaLiveSkeleton />}>
          <LiveCelula celula={liveCelula} />
        </Suspense>
      ) : null}

      <AppleCard>
        <AppleCardHeader>
          <div>
            <AppleCardTitle>Asistencia de hoy</AppleCardTitle>
            <p className="mt-1 text-sm text-muted-foreground">
              Marcá quién dio los buenos días y está activo hoy.
            </p>
          </div>
        </AppleCardHeader>
        <QuickAttendance
          members={members}
          presentIds={presentToday.map((member) => member.id)}
          justifications={Object.fromEntries(
            [...justifiedToday.entries()].map(([memberId, justification]) => [
              memberId,
              { type: justification.type, motive: justification.motive },
            ]),
          )}
          lateJustifications={Object.fromEntries(
            [...lateJustifiedToday.entries()].map(([memberId, justification]) => [
              memberId,
              { type: justification.type, motive: justification.motive },
            ]),
          )}
        />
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
