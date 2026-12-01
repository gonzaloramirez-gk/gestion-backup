/**
 * Resumen de justificaciones de baches para el dashboard del PM.
 *
 * El PM necesita una vista rápida por supervisor: cuántas justificaciones
 * activas hizo en el rango, cuántos minutos suman y cuál fue la última fecha.
 * El detalle completo ya existe en `/pm/actividad?tab=justificaciones`; este
 * helper solo agrega/cruza esos grupos con el listado real de supervisores,
 * incluyendo a los que tienen cero.
 *
 * Es puro: no toca DB ni cambia la semántica de activas/anuladas
 * (`status !== "voided"`), la misma que usa `JustificationsHistory`.
 */

export type JustificationSummarySupervisor = {
  id: string
  username: string
  celula: string | null
}

export type JustificationSummaryEntry = {
  minutes: number
  gapDate: string
  status: string
}

export type JustificationSummaryGroup = {
  supervisorId: string
  users: ReadonlyArray<{ justifications: ReadonlyArray<JustificationSummaryEntry> }>
}

export type JustificationSummaryRow<G extends JustificationSummaryGroup = JustificationSummaryGroup> = {
  supervisorId: string
  supervisorName: string
  celula: string | null
  activeCount: number
  voidedCount: number
  minutes: number
  lastDate: string | null
  group: G | null
}

/** "nombre.apellido@dominio" → "Nombre Apellido" (mismo criterio que el navbar). */
export function supervisorDisplayName(username: string): string {
  const local = username.split("@")[0] ?? username
  return local
    .replace(/[._-]/g, " ")
    .replace(/\b\w/g, (char) => char.toUpperCase())
}

/**
 * Cruza los supervisores reales con los grupos del rango. Devuelve una fila
 * por supervisor (aunque tenga 0), ordenada por cantidad activa descendente.
 * Si un autor no está en el listado de supervisores (usuario borrado o rol
 * cambiado), se agrega igual para no perder justificaciones.
 */
export function summarizeJustificationsBySupervisor<G extends JustificationSummaryGroup>(
  supervisors: ReadonlyArray<JustificationSummarySupervisor>,
  groups: ReadonlyArray<G>,
  celula?: string | null,
): Array<JustificationSummaryRow<G>> {
  const groupsBySupervisor = new Map(groups.map((group) => [group.supervisorId, group]))
  const known = new Set(supervisors.map((supervisor) => supervisor.id))

  const rows: Array<JustificationSummaryRow<G>> = supervisors
    .filter((supervisor) => !celula || supervisor.celula === celula)
    .map((supervisor) => {
      const group = groupsBySupervisor.get(supervisor.id) ?? null
      return rowOf(supervisor.id, supervisorDisplayName(supervisor.username), supervisor.celula, group)
    })

  for (const group of groups) {
    if (known.has(group.supervisorId)) continue
    if (celula) continue
    const fallbackName = supervisorDisplayName(
      (group as { supervisorName?: string }).supervisorName ?? group.supervisorId,
    )
    rows.push(rowOf(group.supervisorId, fallbackName, null, group))
  }

  return rows.sort(
    (a, b) => b.activeCount - a.activeCount || a.supervisorName.localeCompare(b.supervisorName, "es"),
  )
}

function rowOf<G extends JustificationSummaryGroup>(
  supervisorId: string,
  supervisorName: string,
  celula: string | null,
  group: G | null,
): JustificationSummaryRow<G> {
  const all = group?.users.flatMap((user) => user.justifications) ?? []
  const active = all.filter((justification) => justification.status !== "voided")
  const minutes = active.reduce((sum, justification) => sum + justification.minutes, 0)
  const lastDate = all.reduce(
    (max, justification) => (justification.gapDate > max ? justification.gapDate : max),
    "",
  )
  return {
    supervisorId,
    supervisorName,
    celula,
    activeCount: active.length,
    voidedCount: all.length - active.length,
    minutes,
    lastDate: lastDate.length > 0 ? lastDate : null,
    group,
  }
}
