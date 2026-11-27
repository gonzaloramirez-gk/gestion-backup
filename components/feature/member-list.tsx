"use client"

import { useMemo, useState } from "react"
import { SearchIcon } from "lucide-react"

import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { MemberTrendRow } from "@/components/feature/member-trend-row"
import { MemberActions } from "@/components/feature/member-actions"
import { MemberForm } from "@/components/feature/member-form"
import type { MemberTrackingSummary } from "@/lib/services/tracking"

type MemberListProps = {
  summaries: MemberTrackingSummary[]
  /** Corporate email + lock per member id (from the linked person). */
  emailMetaByMember?: Record<string, { email: string | null; locked: boolean }>
}

/**
 * Roster list with a client-side search over name and role. Editing swaps
 * the whole row for the form (block layout) so it never squishes inside
 * the flex row.
 */
export function MemberList({ summaries, emailMetaByMember = {} }: MemberListProps) {
  const [query, setQuery] = useState("")
  const [editingId, setEditingId] = useState<string | null>(null)

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) {
      return summaries
    }
    return summaries.filter((summary) =>
      [summary.member.name, summary.member.role].join(" ").toLowerCase().includes(q),
    )
  }, [query, summaries])

  return (
    <div className="space-y-4">
      <div className="relative">
        <Label htmlFor="member-search" className="sr-only">
          Buscar miembros
        </Label>
        <SearchIcon className="absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" />
        <Input
          id="member-search"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          aria-label="Buscar miembros"
          placeholder="Buscar por nombre o rol…"
          className="ps-9"
        />
      </div>

      <ul className="divide-y divide-foreground/5">
        {filtered.map((summary) => {
          const member = summary.member
          if (editingId === member.id) {
            return (
              <li key={member.id} className="py-4">
                <MemberForm
                  mode="edit"
                  member={member}
                  email={emailMetaByMember[member.id]?.email ?? null}
                  emailLocked={emailMetaByMember[member.id]?.locked ?? false}
                  onDone={() => setEditingId(null)}
                />
              </li>
            )
          }
          return (
            <li key={member.id} className="flex items-center gap-1">
              <div className="min-w-0 flex-1">
                <MemberTrendRow
                  member={member}
                  latestRating={summary.latest?.record.rating ?? null}
                  series={summary.series}
                  trend={summary.trend}
                />
              </div>
              <MemberActions member={member} onEdit={() => setEditingId(member.id)} />
            </li>
          )
        })}
      </ul>
    </div>
  )
}
