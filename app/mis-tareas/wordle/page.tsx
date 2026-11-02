import { redirect } from "next/navigation"

import WordleApp from "@/components/wordle-real/WordleApp"
import { getPersonSession } from "@/lib/auth"
import { getWordleDb } from "@/lib/wordle/db"
import { resolveWordleAccess } from "@/lib/wordle/identity"
import { getDayState } from "@/lib/wordle/service"
import "./wordle.css"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/**
 * /mis-tareas/wordle — vista unica identica al clon (sin chrome mis-tareas).
 * Con la flag de solo-supervisores activa los empleados ven el aviso; la
 * pagina no se borra: se vuelve a habilitar sola cuando la flag se apaga.
 */
export default async function WordlePage() {
  const session = await getPersonSession()
  if (!session) redirect("/mis-tareas/login")

  const access = await resolveWordleAccess()

  if (!access.allowed) {
    const blocked = access.reason === "supervisors_only"
    return (
      <div className="wordle-root flex min-h-dvh items-center justify-center p-8">
        <p className="text-center text-sm opacity-70">
          {blocked
            ? "El wordle está habilitado solo para supervisores por ahora."
            : "Tu cuenta todavía no tiene un email de Google vinculado. Avisale a tu supervisor para poder jugar."}
        </p>
      </div>
    )
  }

  const db = await getWordleDb()
  const initial = await getDayState(db, access.viewer.email)

  return <WordleApp initial={initial} email={access.viewer.email} />
}
