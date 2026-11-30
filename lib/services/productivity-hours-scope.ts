/**
 * Filtro por célula para las vistas de Horas de productividad.
 *
 * La productividad es person-level; la célula se deriva del roster
 * (`members` + `users.celula`). El PM usa el scope null (todas las células);
 * el supervisor pasa su `users.celula` y solo ve los habilitados/intervalos de
 * esas personas. Una persona en varias células aparece en cada una de ellas,
 * igual que el roster operativo.
 */
import type {
  ProductivityInterval,
  ProductivityMember,
} from "@/lib/db/repos/productivity-hours-switch"

export type ProductivityRosterMember = {
  personId: string | null
  email: string | null
  celula: string | null
}

export type ProductivityCellScope<T extends ProductivityRosterMember> = {
  roster: T[]
  personIds: Set<string>
  emails: Set<string>
}

export function productivityCellScope<T extends ProductivityRosterMember>(
  roster: readonly T[],
  celula?: string | null,
): ProductivityCellScope<T> | null {
  if (!celula) return null
  const cell = roster.filter((member) => member.celula === celula)
  return {
    roster: cell,
    personIds: new Set(
      cell.map((member) => member.personId).filter((id): id is string => Boolean(id)),
    ),
    emails: new Set(
      cell
        .map((member) => member.email?.trim().toLowerCase())
        .filter((email): email is string => Boolean(email)),
    ),
  }
}

export function memberInProductivityCell(
  member: ProductivityMember,
  scope: ProductivityCellScope<ProductivityRosterMember> | null,
): boolean {
  if (!scope) return true
  if (member.personId) return scope.personIds.has(member.personId)
  return scope.emails.has(member.email.trim().toLowerCase())
}

export function intervalInProductivityCell(
  interval: ProductivityInterval,
  scope: ProductivityCellScope<ProductivityRosterMember> | null,
): boolean {
  return !scope || scope.personIds.has(interval.personId)
}
