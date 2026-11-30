import { cache } from "react"

import { getCurrentUserId, getCurrentPersonId } from "./auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { redirect } from "next/navigation"

/** Returns the authenticated user id, or redirects to /login. */
export async function requireAuth(): Promise<string> {
  const userId = await getCurrentUserId()
  if (!userId) redirect("/login")
  return userId
}

/**
 * Usuario de la sesión, deduplicado por request con el cache de React.
 *
 * El layout raíz y la página lo resuelven en el mismo render; sin esto se
 * repetía la lectura y el mapeo de `users` en cada request. `cache()` vive
 * solo mientras dura el render actual, así que no comparte datos entre
 * usuarios ni entre requests.
 */
export const getCurrentUser = cache(async () => {
  const userId = await getCurrentUserId()
  return userId ? getUserById(userId) : undefined
})

/**
 * Returns the current user id only when the session belongs to the PM
 * account, otherwise redirects to "/" (supervisors never reach /pm).
 */
export async function requirePm(): Promise<string> {
  const user = await getCurrentUser()
  if (!user || user.role !== "pm") redirect("/")
  return user.id
}

/**
 * Returns the current PERSON id (Google session), or redirects to
 * /mis-tareas/login when there is no valid session. Expired/legacy
 * sessions are destroyed by getCurrentPersonId() before the redirect.
 */
export async function requirePerson(): Promise<string> {
  const personId = await getCurrentPersonId()
  if (!personId) redirect("/mis-tareas/login")
  return personId
}
