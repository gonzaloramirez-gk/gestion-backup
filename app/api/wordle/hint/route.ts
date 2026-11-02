import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Pista del día (paridad de contrato con el clon `api/hint.ts`): GET = estado
 * ({ used, hint } — el texto solo viaja si ya se usó), POST = reclamar la
 * pista de hoy. Identidad = sesión del tracker (el clon usaba email por
 * query/body; acá sale del login Google).
 */
export async function GET() {
  try {
    const [{ getLeagueEmail }, { getWordleDb }, { getPlayDate }, { getDailyWordByDate, hasHint }] = await Promise.all([
      import("@/lib/wordle/identity"),
      import("@/lib/wordle/db"),
      import("@/lib/wordle/league"),
      import("@/lib/db/repos/wordle-switch"),
    ])
    const email = await getLeagueEmail()
    if (!email) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
    const db = await getWordleDb()
    const playDate = getPlayDate()
    const used = await hasHint(db, email, playDate)
    const entry = used ? await getDailyWordByDate(db, playDate) : null
    return NextResponse.json({ used, hint: used ? entry?.hint?.trim() || null : null })
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return NextResponse.json({ error: "server_error", detail }, { status: 500 })
  }
}

export async function POST() {
  try {
    // `useHint` es un servicio del wordle (no un hook React): alias explícito
    // para que react-hooks/rules-of-hooks no lo confunda.
    const [{ getLeagueEmail }, { getWordleDb }, { useHint: claimDailyHint }] = await Promise.all([
      import("@/lib/wordle/identity"),
      import("@/lib/wordle/db"),
      import("@/lib/wordle/service"),
    ])
    const email = await getLeagueEmail()
    if (!email) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
    const db = await getWordleDb()
    const result = await claimDailyHint(db, email)
    if (!result.used) return NextResponse.json({ error: "no_hint_today" }, { status: 404 })
    return NextResponse.json({ used: true, hint: result.hint })
  } catch (err) {
    const detail = err instanceof Error ? `${err.name}: ${err.message}` : String(err)
    return NextResponse.json({ error: "server_error", detail }, { status: 500 })
  }
}
