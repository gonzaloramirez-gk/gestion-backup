import { redirect } from "next/navigation"

import WordleApp from "@/components/wordle-real/WordleApp"
import { getCurrentUserId } from "@/lib/auth"
import { getUserById } from "@/lib/db/repos/users-switch"
import { isStaffRole } from "@/lib/wordle/access"
import { getWordleDb } from "@/lib/wordle/db"
import { resolveWordleAccess } from "@/lib/wordle/identity"
import { getDayState } from "@/lib/wordle/service"
import "../mis-tareas/wordle/wordle.css"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /wordle — vista del juego para CUENTAS INTERNAS (supervisores y PM), test en
 * produccion. La liga es la misma que la de los empleados: comparte ranking y
 * tablas. Con la flag de solo-internos activa, esta es la unica puerta al juego.
 */
export default async function WordleSupervisorPage() {
  const userId = await getCurrentUserId()
  if (!userId) redirect("/login")

  const user = await getUserById(userId)
  if (!user || !isStaffRole(user.role)) redirect("/")

  const access = await resolveWordleAccess()
  if (!access.allowed) {
    return (
      <div className="flex min-h-dvh items-center justify-center p-8">
        <p className="text-center text-sm text-muted-foreground">
          No pudimos identificar tu cuenta para la liga. Avisale a gonza.
        </p>
      </div>
    )
  }

  const db = await getWordleDb()
  const initial = await getDayState(db, access.viewer.email)

  // WordleApp se posiciona absoluto contra el ancestro posicionado: el
  // wrapper le da el alto de viewport y lo ancla debajo del navbar.
  return (
    <div className="relative h-dvh w-full">
      <WordleApp initial={initial} email={access.viewer.email} />
    </div>
  )
}
