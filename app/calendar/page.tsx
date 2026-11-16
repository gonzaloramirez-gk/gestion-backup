import type { Metadata } from "next"
import { CalendarClockIcon } from "lucide-react"

import { PageHeader } from "@/components/layout/page-header"
import { LeaveTimeline } from "@/components/feature/leave-timeline"
import { ReprimandForm } from "@/components/feature/reprimand-form"
import { TimeOffForm } from "@/components/feature/time-off-form"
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
import { requireAuth } from "@/lib/auth-guard"
import { getMembers } from "@/lib/services/members"
import { listAllTimeOff } from "@/lib/services/timeoff"
import { listUnpublishedIds } from "@/lib/services/ausencias"
import { listMeetingsByMembers } from "@/lib/services/google-meetings"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { addDays, todayISO } from "@/lib/domain/date"

export const metadata: Metadata = {
  title: "Calendario",
}

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

export default async function CalendarPage() {
  const userId = await requireAuth()
  const [members, entries] = await Promise.all([
    getMembers(userId),
    listAllTimeOff(userId),
  ])

  const today = todayISO()
  const upcoming = entries.filter((e) => e.startDate >= today)

  // Reuniones de Google Calendar alrededor de hoy (±45 días, para que la
  // navegación semanal del timeline no se quede sin reuniones). Lee de la
  // cache DB (person_meetings vía listMeetingsByPersonsInRange), NO fetchea
  // a Google por rango — ampliar la ventana es barato (una sola query).
  const rangeStart = addDays(today, -45)
  const rangeEnd = addDays(today, 45)
  const globalMembers = await listMembersGlobalWithPerson()
  const meetingsByMember = await listMeetingsByMembers(globalMembers, rangeStart, rangeEnd)

  const memberById = new Map(members.map((member) => [member.id, member]))
  // Mismo badge que el calendario del PM: se calcula con la fuente real.
  const unpublished = await listUnpublishedIds(entries)

  return (
    <div className="mx-auto w-full max-w-6xl space-y-6">
      <PageHeader
        eyebrow="Calendario"
        title="Calendario"
        description="La semana por persona — cada barra es una ausencia o una reunión."
      />

      <section aria-labelledby="calendar-timeline-heading">
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle id="calendar-timeline-heading">Ausencias y reuniones de la semana</AppleCardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                Quién falta, cuándo, y las reuniones de Google Calendar de cada persona.
              </p>
            </div>
          </AppleCardHeader>
          <LeaveTimeline entries={entries} members={members} unpublished={unpublished} meetingsByMember={meetingsByMember} />
        </AppleCard>
      </section>

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <section aria-labelledby="calendar-new-heading">
          <AppleCard>
            <AppleCardTitle id="calendar-new-heading">Cargar ausencia</AppleCardTitle>
            <TimeOffForm members={members} />
          </AppleCard>
        </section>

        <section aria-labelledby="calendar-upcoming-heading">
          <AppleCard>
            <AppleCardTitle id="calendar-upcoming-heading">Ausencias próximas</AppleCardTitle>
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
                    Las ausencias que cargues aparecerán acá, listas para editar o eliminar.
                  </EmptyDescription>
                </EmptyContent>
              </Empty>
            ) : (
              <ul className="space-y-3">
                {upcoming.map((entry) => {
                  const member = memberById.get(entry.memberId)
                  if (!member) {
                    return null
                  }
                  return (
                    <TimeOffItem key={entry.id} entry={entry} member={member} members={members} />
                  )
                })}
              </ul>
            )}
          </AppleCard>
        </section>
      </div>

      <section aria-labelledby="calendar-reprimand-heading">
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle id="calendar-reprimand-heading">Cargar apercibimiento</AppleCardTitle>
              <p className="mt-1 text-sm text-muted-foreground">
                Un apercibimiento es un registro disciplinario, más leve que una sanción: no
                descuenta ausencia ni bloquea tareas. Se ve en la vista del miembro y en la del PM.
              </p>
            </div>
          </AppleCardHeader>
          <ReprimandForm kind="supervisor" members={members} />
        </AppleCard>
      </section>
    </div>
  )
}
