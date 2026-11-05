import type { WeekendDayChoice } from "@/lib/db/schema"

export const AVAILABILITY_DAYS = ["friday", "saturday", "sunday", "monday", "tuesday"] as const
export type AvailabilityDay = (typeof AVAILABILITY_DAYS)[number]

/** Explicit scanned availability wins; old/manual candidates retain their historical rules. */
export function candidateAvailability(candidate: {
  choice: WeekendDayChoice
  availableDays?: AvailabilityDay[] | null
  isSupervisor?: boolean
}, windowDays: AvailabilityDay[]): AvailabilityDay[] {
  if (candidate.availableDays != null) return windowDays.filter(day => candidate.availableDays!.includes(day))
  if (candidate.choice === "friday" || candidate.choice === "monday" || candidate.choice === "tuesday") {
    return windowDays.filter(day => day === candidate.choice)
  }
  return windowDays.filter(day => (candidate.isSupervisor && (candidate.choice === "none" || candidate.choice === "conflict")) || candidate.choice === "both" ||
    (candidate.choice === "saturday" && day !== "sunday") ||
    (candidate.choice === "sunday" && day !== "saturday"))
}

export function parseAvailableDays(raw: string | null | undefined): AvailabilityDay[] | null {
  if (!raw) return null
  try {
    const days: unknown = JSON.parse(raw)
    return Array.isArray(days) && days.every(day => AVAILABILITY_DAYS.includes(day)) ? days : null
  } catch { return null }
}
