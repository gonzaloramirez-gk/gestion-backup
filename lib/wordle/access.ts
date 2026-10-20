/**
 * Gate de acceso al wordle.
 *
 * La liga se estrena en produccion en modo "solo supervisores": la flag
 * `WORDLE_SUPERVISORS_ONLY` desactiva a los empleados en TODA la UI de
 * /mis-tareas (sidebar, pagina y APIs) sin borrar nada de lo que ya existe.
 *
 * Default CERRADO (falla segura): si la variable no existe, solo juegan los
 * supervisores. Para abrir el juego a todos hay que setear explicitamente
 * `WORDLE_SUPERVISORS_ONLY=false`.
 *
 * Este modulo es puro a proposito (sin next/headers ni DB) para poder
 * testearlo sin sesion.
 */

export type WordleViewerKind = "supervisor" | "person"

export type WordleViewer = {
  /** Clave de liga: email del supervisor o googleEmail de la persona. */
  email: string
  kind: WordleViewerKind
}

/** Valores que abren el juego a los empleados. Cualquier otro mantiene el gate. */
const OPEN_VALUES = new Set(["0", "false", "off", "no"])

/**
 * `true` = solo supervisores pueden jugar (default).
 * `false` = empleados habilitados (comportamiento original del feature).
 */
export function isSupervisorsOnly(
  raw: string | null | undefined = process.env.WORDLE_SUPERVISORS_ONLY,
): boolean {
  if (raw === undefined || raw === null) return true
  const value = raw.trim().toLowerCase()
  if (!value) return true
  return !OPEN_VALUES.has(value)
}

/**
 * Decide si la identidad activa puede jugar. El supervisor nunca queda
 * afuera, ni siquiera con la flag cerrada: es el modo de testeo en prod.
 */
export function canPlayWordle(
  viewer: WordleViewer | null | undefined,
  supervisorsOnly: boolean,
): boolean {
  if (!viewer?.email) return false
  if (viewer.kind === "supervisor") return true
  return !supervisorsOnly
}

/**
 * Normaliza la clave de liga. La liga identifica jugadores por email en todas
 * sus tablas, asi que supervisor (users.slack_email/username) y persona
 * (people.google_email) tienen que entrar con el mismo formato.
 */
export function normalizeLeagueEmail(raw: string | null | undefined): string | null {
  if (!raw) return null
  const email = raw.trim().toLowerCase()
  return email.length > 0 ? email : null
}
