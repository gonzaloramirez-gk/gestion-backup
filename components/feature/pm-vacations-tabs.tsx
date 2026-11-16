"use client"

/**
 * Tabs de /pm/vacations: "Vacaciones" (default, contenido actual intacto) +
 * "Calendario" (nuevo, timeline unificado de todas las células).
 *
 * Wrapper cliente puro: la tab Vacaciones renderiza <PmVacationsView .../>
 * por passthrough (cero disrupción); la tab Calendario muestra el
 * LeaveTimeline unificado (members + entries de listUnifiedCalendar,
 * agrupados por célula vía memberGroup) con reuniones de Google Calendar y
 * switch para mostrar/ocultarlas (mismo patrón que pm-calendar-view:
 * client-side, sin refetch).
 */
import { useState } from "react"

import { AppleCard, AppleCardDescription, AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { LeaveTimeline } from "@/components/feature/leave-timeline"
import { PmVacationsView, type PmVacationsViewProps } from "@/components/feature/pm-vacations-view"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { Switch } from "@/components/ui/switch"
import type { Meeting } from "@/lib/db/repos/meetings-switch"
import type { TimeOff } from "@/lib/domain"
import type { UnifiedCalendarMember } from "@/lib/services/timeoff"

export type PmVacationsTabsProps = PmVacationsViewProps & {
  /** Miembros de todas las células (pre-ordenados por célula, nombre). */
  calendarMembers: UnifiedCalendarMember[]
  /** Ausencias manuales + licencias PeopleForce de todas las células. */
  calendarEntries: TimeOff[]
  /** Ids que ya deberían estar publicados y no están (badge). */
  calendarUnpublished: string[]
  /** Reuniones de Google Calendar por member id (fetch server-side único). */
  meetingsByMember: Map<string, Meeting[]>
}

export function PmVacationsTabs({
  calendarMembers,
  calendarEntries,
  calendarUnpublished,
  meetingsByMember,
  ...viewProps
}: PmVacationsTabsProps) {
  const [showMeetings, setShowMeetings] = useState(true)

  let meetingCount = 0
  for (const list of meetingsByMember.values()) meetingCount += list.length
  return (
    <Tabs defaultValue="vacaciones">
      <TabsList aria-label="Vistas de vacaciones del PM">
        <TabsTrigger value="vacaciones">Vacaciones</TabsTrigger>
        <TabsTrigger value="calendario">Calendario</TabsTrigger>
      </TabsList>

      <TabsContent value="vacaciones">
        <PmVacationsView {...viewProps} />
      </TabsContent>

      <TabsContent value="calendario">
        <AppleCard>
          <AppleCardHeader>
            <div>
              <AppleCardTitle id="pm-vacations-unified-heading">Calendario unificado</AppleCardTitle>
              <AppleCardDescription>
                Todas las células en una vista semanal, agrupadas por célula: ausencias manuales y
                licencias de PeopleForce.
              </AppleCardDescription>
            </div>
            <div className="flex shrink-0 items-center gap-2 pt-1">
              <Switch
                id="pm-vacations-meetings-toggle"
                size="sm"
                checked={showMeetings}
                onCheckedChange={(checked) => setShowMeetings(checked)}
              />
              <label
                htmlFor="pm-vacations-meetings-toggle"
                className="cursor-pointer text-xs font-medium text-muted-foreground tabular-nums"
              >
                Meetings{meetingCount > 0 ? ` (${meetingCount})` : ""}
              </label>
            </div>
          </AppleCardHeader>

          {calendarMembers.length === 0 ? (
            <p className="px-3 py-6 text-center text-sm text-muted-foreground">
              No hay miembros registrados.
            </p>
          ) : (
            <LeaveTimeline
              entries={calendarEntries}
              members={calendarMembers}
              unpublished={calendarUnpublished}
              meetingsByMember={showMeetings ? meetingsByMember : undefined}
              memberGroup={(member) => member.celula}
              hideEmptyMembers
              hideLegendTypes={["vacation", "sickness", "holiday"]}
            />
          )}
        </AppleCard>
      </TabsContent>
    </Tabs>
  )
}
