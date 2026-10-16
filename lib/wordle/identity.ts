import { getPersonSession } from "@/lib/auth"
import { getPersonById } from "@/lib/db/repos/people"

/**
 * Email de liga de la sesión persona activa (o null si no hay sesión o la
 * persona no tiene email Google). Es el puente identidad tracker↔wordle: la
 * liga identifica jugadores por email; el tracker, por personId.
 */
export async function getLeagueEmail(): Promise<string | null> {
  const session = await getPersonSession()
  if (!session?.personId) return null
  const person = await getPersonById(session.personId)
  return person?.googleEmail ?? null
}
