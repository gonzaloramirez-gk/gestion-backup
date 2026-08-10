import type { Metadata } from "next"
import { CalendarClockIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { LeaveTimeline } from "@/components/feature/leave-timeline"
import { TimeOffItem } from "@/components/feature/time-off-item"
import { AppleCard, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "@/components/ui/empty"
import { requirePm } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users"
import { getMembers } from "@/lib/services/members"
import { listAllTimeOff } from "@/lib/services/timeoff"
import { todayISO } from "@/lib/domain/date"
import { notFound } from "next/navigation"

export const metadata: Metadata = {
  title: "Calendario de célula",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * PM read-only view of a supervisor's calendar: the same rich month timeline
 * supervisors see (LeaveTimeline), plus the upcoming absences list without
 * edit/delete actions. Cross-tenant: data is fetched with the supervisor id.
 */
export default async function PmCalendarPage({ params }: { params: Promise<{ userId: string }> }) {
  const { userId } = await params
  await requirePm()
  const supervisor = await getUserById(userId)
  if (!supervisor || supervisor.role !== "supervisor") notFound()

  const [members, entries] = await Promise.all([
    getMembers(userId),
    listAllTimeOff(userId),
  ])

  const today = todayISO()
  const upcoming = entries.filter((e) => e.startDate >= today)
  const memberById = new Map(members.map((member) => [member.id, member]))

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        eyebrow={`Célula · ${supervisor.username}`}
        title="Calendario"
        description="El mes completo por persona — cada barra es una ausencia cargada. Vista de solo lectura."
      />

      <section aria-labelledby="pm-calendar-timeline-heading">
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle id="pm-calendar-timeline-heading">Ausencias del mes</AppleCardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                Quién falta y cuándo, en una sola vista.
              </p>
            </div>
          </AppleCardHeader>
          <LeaveTimeline entries={entries} members={members} />
        </AppleCard>
      </section>

      <section aria-labelledby="pm-calendar-upcoming-heading">
        <AppleCard>
          <AppleCardTitle id="pm-calendar-upcoming-heading">Ausencias próximas</AppleCardTitle>
          {upcoming.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyMedia variant="icon">
                  <CalendarClockIcon />
                </EmptyMedia>
                <EmptyTitle>Sin ausencias próximas</EmptyTitle>
              </EmptyHeader>
              <EmptyContent>
                <EmptyDescription>
                  No hay ausencias planificadas para esta célula.
                </EmptyDescription>
              </EmptyContent>
            </Empty>
          ) : (
            <ul className="space-y-3">
              {upcoming.map((entry) => {
                const member = memberById.get(entry.memberId)
                if (!member) return null
                return (
                  <TimeOffItem key={entry.id} entry={entry} member={member} members={members} readOnly />
                )
              })}
            </ul>
          )}
        </AppleCard>
      </section>
    </div>
  )
}
