/**
 * Pure weekend helpers — safe to import from browser components (no
 * framework, filesystem or database dependencies).
 *
 * The in-modal group sync (`TaskGroupDialog`) copies the guardias roster
 * (`weekend_assignments`) of the effective weekend into whichever group the
 * user has open — no name inference, no group creation, so this module only
 * carries date helpers.
 */

import { addDays, isISODate, todayISO } from "./date"

/**
 * Next Saturday (or today when it already is Saturday) in ISO — the same
 * rule as /guardias (app/guardias/page.tsx). Assumes a valid ISO date.
 */
export function nextSaturdayISO(reference: string): string {
  const [year, month, day] = reference.split("-").map(Number)
  const date = new Date(Date.UTC(year, month - 1, day))
  const offset = (6 - date.getUTCDay() + 7) % 7
  date.setUTCDate(date.getUTCDate() + offset)
  return date.toISOString().slice(0, 10)
}

export type EffectiveWeekend = {
  saturdayDate: string
  sundayDate: string
}

/**
 * Effective weekend for the sync: explicit ?sab=/?dom= overrides win when
 * they are valid ISO dates, otherwise fall back to next Saturday (+ Sunday).
 * Unlike /guardias (whose Sunday falls back to the default Saturday + 1),
 * an explicit Saturday derives its Sunday — a custom ?sab= never pairs with
 * an unrelated default Sunday.
 */
export function resolveEffectiveWeekend(
  params: { sab?: string; dom?: string },
  today: string,
): EffectiveWeekend {
  const reference = isISODate(today) ? today : todayISO()
  const fallbackSaturday = nextSaturdayISO(reference)
  const saturdayDate = params.sab && isISODate(params.sab) ? params.sab : fallbackSaturday
  const sundayDate = params.dom && isISODate(params.dom) ? params.dom : addDays(saturdayDate, 1)
  return { saturdayDate, sundayDate }
}

/** Short range label for the sync button: "Sáb 12 / Dom 13". */
export function formatWeekendShort(saturdayDate: string, sundayDate: string): string {
  return `Sáb ${Number(saturdayDate.slice(8, 10))} / Dom ${Number(sundayDate.slice(8, 10))}`
}
