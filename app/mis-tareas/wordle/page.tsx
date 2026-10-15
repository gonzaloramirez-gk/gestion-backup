import { redirect } from "next/navigation"

import WordleApp from "@/components/wordle-real/WordleApp"
import { getPersonSession } from "@/lib/auth"
import { getWordleDb } from "@/lib/wordle/db"
import { getLeagueEmail } from "@/lib/wordle/identity"
import { getDayState } from "@/lib/wordle/service"
import "./wordle.css"

export const dynamic = "force-dynamic"
export const runtime = "nodejs"

/** /mis-tareas/wordle — vista única idéntica al clon (sin chrome mis-tareas). */
export default async function WordlePage() {
  const session = await getPersonSession()
  if (!session) redirect("/mis-tareas/login")

  const email = await getLeagueEmail()
  if (!email) {
    return (
      <div className="wordle-root flex min-h-dvh items-center justify-center p-8">
        <p className="text-center text-sm opacity-70">
          Tu cuenta todavía no tiene un email de Google vinculado. Avisale a tu supervisor para poder jugar.
        </p>
      </div>
    )
  }

  const db = await getWordleDb()
  const initial = await getDayState(db, email)

  return <WordleApp initial={initial} email={email} />
}