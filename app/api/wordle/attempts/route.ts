import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Partida de un día para el jugador de la sesión (lo usa DayEnd para mostrar
 * "La palabra era"). La identidad sale de la sesión, nunca del query: antes
 * aceptaba `?email=` de cualquiera (IDOR).
 *
 * No hace falta censurar la solución: `recordAttempt` solo escribe la fila
 * cuando el día terminó (service.ts), así que `getAttempt` es null mientras la
 * partida está en curso.
 */
export async function GET(request: Request) {
  const url = new URL(request.url)
  const date = url.searchParams.get("date")
  if (!date) return NextResponse.json({ error: "bad_request" }, { status: 400 })
  try {
    const [{ getWordleDb }, { getAttempt }, { resolveWordleAccess }] = await Promise.all([
      import("@/lib/wordle/db"),
      import("@/lib/db/repos/wordle-switch"),
      import("@/lib/wordle/identity"),
    ])
    const access = await resolveWordleAccess()
    if (!access.allowed) return NextResponse.json({ error: "unauthorized" }, { status: 401 })

    const db = await getWordleDb()
    const attempt = await getAttempt(db, access.viewer.email, date)
    return NextResponse.json({ attempt, solution: attempt?.solution ?? null })
  } catch (err) {
    return NextResponse.json(
      { error: "server_error", detail: err instanceof Error ? err.message : String(err) },
      { status: 500 },
    )
  }
}
