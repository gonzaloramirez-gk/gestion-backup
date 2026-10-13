/** Fixed rollout floor: 08 October 2026, midnight Argentina. Never backfill. */
export const EMPLOYEE_WARNING_START = "2026-10-08T03:00:00.000Z"

/** Employee policy is independent of existing supervisor notification windows. */
export function arrivalPolicy(iso: string) {
  const at = new Date(iso)
  if (!Number.isFinite(at.getTime())) throw new Error("Invalid arrival timestamp")
  // Argentina is UTC−03:00, with no DST. UTC getters avoid host timezone drift.
  const local = new Date(at.getTime() - 3 * 60 * 60 * 1000)
  const date = local.toISOString().slice(0, 10)
  const weekday = local.getUTCDay()
  const millis = local.getUTCHours() * 3600000 + local.getUTCMinutes() * 60000 + local.getUTCSeconds() * 1000 + local.getUTCMilliseconds()
  const monday = new Date(`${date}T00:00:00.000Z`)
  monday.setUTCDate(monday.getUTCDate() - ((weekday + 6) % 7))
  return { date, weekStart: monday.toISOString().slice(0, 10), workday: weekday >= 1 && weekday <= 5, inWindow: millis >= 9.5 * 3600000 && millis <= 13 * 3600000 }
}

export function employeeWarningMessage(name: string): string {
  return `Hola ${name}.
Esta semana registramos tres días en los que tu primer ingreso a Gestión se realizó después de las 09:30. Recordamos que el horario de ingreso laboral es a las 09:15.
Te pedimos que respetes el horario establecido. La reiteración de esta situación podrá ser motivo de apercibimiento o sanción, previa evaluación del equipo responsable.
Si existió alguna situación excepcional que haya impedido tu ingreso en horario, por favor comunicala a tu supervisor.`
}
