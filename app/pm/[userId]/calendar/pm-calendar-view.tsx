"use client"

import { useState } from "react"

import { LeaveTimeline } from "@/components/feature/leave-timeline"
import { AppleCardHeader, AppleCardTitle } from "@/components/feature/card"
import { Switch } from "@/components/ui/switch"
import type { Member, TimeOffEntry } from "@/lib/domain"
import type { Meeting } from "@/lib/db/repos/meetings-switch"

/**
 * PM calendar timeline with a show/hide switch for Google meetings.
 * Meetings are fetched once server-side; the toggle only filters
 * client-side (no refetch, no router round-trip). When hidden, an
 * undefined map is passed so LeaveTimeline renders exactly the
 * no-meetings layout (same row heights as before this change).
 */
export function PmCalendarView({
  entries,
  members,
  unpublished,
  meetingsByMember,
}: {
  entries: TimeOffEntry[]
  members: Member[]
  unpublished: string[]
  meetingsByMember: Map<string, Meeting[]>
}) {
  const [showMeetings, setShowMeetings] = useState(true)

  let meetingCount = 0
  for (const list of meetingsByMember.values()) meetingCount += list.length

  return (
    <>
      <AppleCardHeader>
        <div>
          <AppleCardTitle id="pm-calendar-timeline-heading">Absences and meetings</AppleCardTitle>
          <p className="mt-1 text-sm text-muted-foreground">
            Who is out and when, with Google Calendar meetings.
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2 pt-1">
          <Switch
            id="pm-calendar-meetings-toggle"
            size="sm"
            checked={showMeetings}
            onCheckedChange={(checked) => setShowMeetings(checked)}
          />
          <label
            htmlFor="pm-calendar-meetings-toggle"
            className="cursor-pointer text-xs font-medium text-muted-foreground tabular-nums"
          >
            Meetings{meetingCount > 0 ? ` (${meetingCount})` : ""}
          </label>
        </div>
      </AppleCardHeader>
      <LeaveTimeline
        entries={entries}
        members={members}
        unpublished={unpublished}
        meetingsByMember={showMeetings ? meetingsByMember : undefined}
      />
    </>
  )
}
