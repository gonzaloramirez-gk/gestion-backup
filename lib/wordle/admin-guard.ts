import { getCurrentUserId } from "@/lib/auth"
import { getUserByUsername } from "@/lib/db/repos/users-switch"

/**
 * Guard del dashboard /juridico: SOLO el super gonza. No alcanza con ser
 * supervisor — la sesión debe ser exactamente la del usuario "gonza".
 * Se resuelve comparando el id de la sesión contra el id real de gonza
 * (no se hardcodea el id, se busca por username).
 */
const GOD_USERNAME = "gonza"

export async function isGonza(): Promise<boolean> {
  const userId = await getCurrentUserId()
  if (!userId) return false
  const gonza = await getUserByUsername(GOD_USERNAME)
  return Boolean(gonza && gonza.id === userId)
}

/** Lanza si la sesión no es gonza (para endpoints / server actions). */
export async function assertGonza(): Promise<void> {
  if (!(await isGonza())) throw new Error("forbidden:juridico")
}
