import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Estado de la partida de HOY para el jugador de la sesión (lo usa DayEnd para
 * mostrar la solución). La identidad sale de la sesión, nunca del query: antes
 * aceptaba `?email=` de cualquiera (IDOR) y devolvía la solución de cualquier
 * fecha. Ahora la solución solo viaja cuando el día ya terminó para ese
 * jugador (ganó o agotó los intentos).
 */
export async function GET(request: Request) {
  const url = new URL(request.url)
  const date = url.searchParams.get("date")
  if (!date) return NextResponse.json({ error: "bad_request" }, { status: 400 })
  try {
    const [{ getWordleDb }, { getAttempt, getLeagueSettings }, { resolveWordleAccess }] = await Promise.all([
      import("@/lib/wordle/db"),
      import("@/lib/wordle/store"),
      import("@/lib/wordle/identity"),
    ])
    const access = await resolveWordleAccess()
    if (!access.allowed) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

    const db = await getWordleDb()
    const attempt = await getAttempt(db, access.viewer.email, date)
    if (!attempt) return NextResponse.json({ attempt: null, solution: null })

    const settings = await getLeagueSettings(db)
    const dayIsOver = attempt.won === 1 || attempt.attempts_used >= settings.guesses
    return NextResponse.json({
      attempt: dayIsOver ? attempt : { ...attempt, solution: null },
      solution: dayIsOver ? attempt.solution : null,
    })
  } catch (err) {
    return NextResponse.json(
      { error: "server_error", detail: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  }
}
