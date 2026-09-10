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
 *
 * NOTA (spec 2026-09): NO existe aviso en tiempo real ni re-aviso cada 5 min
 * — con timestamps de inicio/fin por fila, la "tarea abierta" es invisible
 * hasta que se envía, así que la inactividad de una misma tarea solo se
 * computa y notifica UNA vez, al sync. El modelo de re-avisos en vivo se
 * retiró: no era medible con el origen de datos.
 */
export const SLACK_BACHE_MIN_SECONDS = 25 * 60

/** "1500" → "25 minutos"; "5400" → "1 h 30 min". */
export function formatAbsenceDuration(seconds: number): string {
  const minutes = Math.max(0, Math.round(seconds / 60))
  if (minutes < 60) return `${minutes} minutos`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest > 0 ? `${hours} h ${String(rest).padStart(2, "0")} min` : `${hours} h`
}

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
 * Tono de una fila de bache con justificaciones (spec V1 2026-09-10): AZUL
 * solo cuando TODO el tiempo inactivo está justificado (nada sin justificar
 * y algo justificado); en cualquier otro caso, rojo/ámbar de siempre.
 * Vive en dominio para que el service y la UI compartan la regla.
 */
export function bacheTone(justifiedMinutes: number, unjustifiedMinutes: number): "justified" | "gap" {
  return unjustifiedMinutes === 0 && justifiedMinutes > 0 ? "justified" : "gap"
}
