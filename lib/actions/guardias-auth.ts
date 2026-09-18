import { requireAuth } from "@/lib/auth-guard"
import { getUserById } from "@/lib/db/repos/users-switch"

/** Supervisor o PM; cualquier otro rol no toca guardias (misma guard del módulo). */
export async function requireGuardiasUser(): Promise<string> {
  const userId = await requireAuth()
  const user = await getUserById(userId)
  if (!user || (user.role !== "supervisor" && user.role !== "pm")) {
    throw new Error("No autorizado")
  }
  return userId
}
