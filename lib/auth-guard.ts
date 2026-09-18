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
 * Returns the current user id only when the session belongs to the PM
 * account, otherwise redirects to "/" (supervisors never reach /pm).
 */
export async function requirePm(): Promise<string> {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || user.role !== "pm") redirect("/")
  return userId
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
