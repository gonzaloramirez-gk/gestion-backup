/**
 * Pantalla del shell del wordle (puro, sin React: testeable en node).
 *
 * BUG 2026-10-26: con `status !== "ok"` (finde, sin palabra, la liga no arrancó
 * o la palabra del día está mal configurada) el shell renderizaba `<Game/>`
 * porque `playDate` siempre viene. El jugador veía un tablero vacío que no
 * respondía y el mensaje de estado era inalcanzable. Ahora el estado decide la
 * pantalla antes que cualquier otra cosa.
 *
 * Sábados y domingos no se juega: la liga y la racha son de lunes a viernes.
 */
export type ShellScreen = "podium" | "day-end" | "game" | "message"

export function screenForPlayState(input: {
  status: string
  ended: boolean
  alreadyPlayed: boolean
}): ShellScreen {
  if (input.status === "finished") return "podium"
  if (input.status !== "ok") return "message"
  if (input.ended || input.alreadyPlayed) return "day-end"
  return "game"
}

/** Texto del día cuando no hay tablero (finde, sin palabra, mal configurada). */
export function statusMessageFor(status: string): string {
  if (status === "paused_weekend") return "Finde: la liga descansa. Volvé el lunes."
  if (status === "paused_holiday") return "Feriado: la liga descansa. Volvemos el próximo día hábil."
  if (status === "finished") return "La liga terminó. Gracias por jugar."
  if (status === "no_word" || status === "not_started") {
    return "La liga todavía no empezó o no hay palabra cargada."
  }
  if (status === "misconfigured_word") return "La palabra de hoy está mal configurada. Avisale a gonza."
  return "Trayendo la palabra del día…"
}
