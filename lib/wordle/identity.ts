import { getCurrentUserId, getPersonSession } from "@/lib/auth"
import { getPersonById } from "@/lib/db/repos/people-switch"
import { getUserById } from "@/lib/db/repos/users-switch"
import {
  canPlayWordle,
  isStaffRole,
  isSupervisorsOnly,
  normalizeLeagueEmail,
  type WordleViewer,
} from "./access"

export type WordleAccess =
  | { allowed: true; viewer: WordleViewer }
  | { allowed: false; reason: "unauthenticated" | "supervisors_only" }

/**
 * Identidad de liga de la sesion activa. Hay dos sistemas de login distintos:
 *
 * - Cuenta interna (tabla `users`, cookie `session`; supervisores y PM): juega
 *   con `slackEmail`, o `username` como fallback (mismo formato email).
 * - Persona (tabla `people`, cookie `person_session`): juega con
 *   `googleEmail`, como siempre.
 *
 * La cuenta interna tiene PRECEDENCIA: aunque ademas tenga una sesion de
 * persona abierta, su clave de liga es la interna. Asi puede entrar a /wordle
 * con la flag cerrada y no depende de tener fila en `people`.
 */
export async function getWordleViewer(): Promise<WordleViewer | null> {
  const userId = await getCurrentUserId()
  if (userId) {
    const user = await getUserById(userId)
    if (user && isStaffRole(user.role)) {
      const email = normalizeLeagueEmail(user.slackEmail ?? user.username)
      if (email) return { email, kind: "supervisor" }
    }
  }

  const session = await getPersonSession()
  if (!session?.personId) return null
  const person = await getPersonById(session.personId)
  const email = normalizeLeagueEmail(person?.googleEmail ?? null)
  return email ? { email, kind: "person" } : null
}

/**
 * Resuelve si la request actual puede jugar. Es la unica puerta que usan la
 * pagina y las APIs: el gate vive aca, no duplicado en cada handler.
 */
export async function resolveWordleAccess(): Promise<WordleAccess> {
  const viewer = await getWordleViewer()
  if (!viewer) return { allowed: false, reason: "unauthenticated" }
  if (!canPlayWordle(viewer, isSupervisorsOnly())) {
    return { allowed: false, reason: "supervisors_only" }
  }
  return { allowed: true, viewer }
}

/**
 * Email de liga de la sesion activa, respetando el gate de acceso.
 * Devuelve null cuando la request no puede jugar (sin identidad o empleado
 * con la flag de solo-supervisores activa).
 */
export async function getLeagueEmail(): Promise<string | null> {
  const access = await resolveWordleAccess()
  return access.allowed ? access.viewer.email : null
}
