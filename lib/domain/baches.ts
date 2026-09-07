/**
 * Reglas de negocio de baches. Viven en dominio para que UI, service y
 * sync compartan los mismos números sin arrastrar node:fs al cliente.
 *
 * Definición (acordada con el usuario 2026-08-25): un bache es una
 * desconexión de AL MENOS 10 minutos entre una tarea y la siguiente — los
 * gaps de 2-3 minutos son el ritmo normal de trabajo (lo que lleva hacer
 * una tarea), no un bache.
 */
export const BACHE_MIN_MINUTES = 10
export const BACHE_MIN_SECONDS = BACHE_MIN_MINUTES * 60

/**
 * Umbral de "bache largo": una jornada (miembro-día) cuyo tiempo inactivo
 * acumulado lo alcanza cuenta como bache largo.
 */
export const LONG_BACHE_MINUTES = 30

// ---------------------------------------------------------------------------
// Ausencia viva con aviso por Slack (worker): el bache NO cerrado — la
// persona terminó su última tarea y sigue sin actividad. Primer DM al
// superar 25 minutos efectivos; re-aviso cada vez que el total acumulado
// crece 5 minutos más, con el copy escalando.
// ---------------------------------------------------------------------------

export const ABSENCE_SLACK_MIN_SECONDS = 25 * 60
export const ABSENCE_SLACK_REMIND_STEP_SECONDS = 5 * 60

/**
 * Umbral de bache INTRA-tarea (spec del usuario 2026-09): una fila cuya
 * ventana Init→Finish efectiva supera esto es anómala — la tarea típica
 * dura 1-4 min, y con dos timestamps no se distingue "tarea pesada" de
 * "dejó la compu", así que el piso alto hace la anomalía evidente. Vale
 * para CUALQUIER iniciativa (umbral fijo, no el gap_threshold por tarea).
 */
export const INTRA_TASK_BACHE_MIN_SECONDS = 15 * 60

/**
 * Umbral de Slack para baches CERRADOS (los que llegan con el sync, cuando
 * la fila aterriza en el server): cualquier tipo > 25 min → DM al supervisor.
 * El copy distingue el tipo: "en una misma tarea" (intra) vs "entre tareas"
 * (inter). Los < 25 min siguen solo en la campanita in-app (≥ 15 min).
 */
export const SLACK_BACHE_MIN_SECONDS = 25 * 60

/**
 * Mensaje de bache CERRADO por Slack, con hora de inicio y fin de la ventana.
 * kind "intra":  "X tuvo un bache de 45 minutos en una misma tarea, en T (de 10:00 a 10:45)"
 * kind "inter":  "X tuvo un bache de 45 minutos entre tareas, en T (de 10:05 a 10:50)"
 */
export function buildClosedBacheMessage(
  name: string,
  seconds: number,
  taskLabel: string,
  fromHHMM: string,
  toHHMM: string,
  kind: "intra" | "inter",
): string {
  const where = kind === "intra" ? "en una misma tarea" : "entre tareas"
  return `${name} tuvo un bache de ${formatAbsenceDuration(seconds)} ${where}, en ${taskLabel} (de ${fromHHMM} a ${toHHMM})`
}

/**
 * Decide si corresponde aviso (o re-aviso) de ausencia en esta corrida:
 * ≥ 25 min efectivos y, para los siguientes, un crecimiento de al menos
 * 5 minutos sobre lo ya avisado. `lastAlertedSeconds` viene cuantizado a la
 * grilla de 5 min, así que los re-avisos caen en 30, 35, 40…
 */
export function shouldAlertAbsence(absenceSeconds: number, lastAlertedSeconds: number): boolean {
  if (absenceSeconds < ABSENCE_SLACK_MIN_SECONDS) return false
  return absenceSeconds - lastAlertedSeconds >= ABSENCE_SLACK_REMIND_STEP_SECONDS
}

/** Cuantiza a la grilla de 5 min (piso): 25→25, 29→25, 31→30. */
export function quantizeAbsenceSeconds(seconds: number): number {
  return Math.floor(seconds / ABSENCE_SLACK_REMIND_STEP_SECONDS) * ABSENCE_SLACK_REMIND_STEP_SECONDS
}

/** "1500" → "25 minutos"; "5400" → "1 h 30 min". */
export function formatAbsenceDuration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} minutos`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} h ${String(rest).padStart(2, "0")} min` : `${hours} h`
}

/** Primer aviso: "X tiene un bache de 25 minutos en T". */
export function buildFirstAbsenceMessage(name: string, seconds: number, taskLabel: string): string {
  return `${name} tiene un bache de ${formatAbsenceDuration(seconds)} en ${taskLabel}`
}

/** Re-aviso: "X sigue ausente con un total de N en T". */
export function buildAbsenceFollowupMessage(name: string, seconds: number, taskLabel: string): string {
  return `${name} sigue ausente con un total de ${formatAbsenceDuration(seconds)} en ${taskLabel}`
}
