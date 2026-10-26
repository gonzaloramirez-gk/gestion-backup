import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  try {
    const [{ getWordleDb }, { getPlayDate }, { getTotals }, { resolveWordleAccess }, { hiddenRankingEmails, filterHiddenFromRanking }] = await Promise.all([
      import("@/lib/wordle/db"),
      import("@/lib/wordle/league"),
      import("@/lib/wordle/store"),
      import("@/lib/wordle/identity"),
      import("@/lib/wordle/ranking"),
    ])
    const access = await resolveWordleAccess()
    if (!access.allowed) return NextResponse.json({ error: "unauthorized" }, { status: 401 })
    const db = await getWordleDb()
    const playDate = getPlayDate()
    // Jugadores de test (ej. gonza) no aparecen en el ranking que ven los usuarios.
    const hidden = hiddenRankingEmails()
    const total = filterHiddenFromRanking(await getTotals(db), hidden)
    const rs = await db.execute({ sql: "SELECT email, attempts_used, won, score FROM attempts WHERE play_date = ? ORDER BY won DESC, attempts_used ASC, score DESC", args: [playDate] })
    const daily = rs.rows
      .map((r:any) => ({ email: String(r.email), attempts_used: Number(r.attempts_used), won: Number(r.won), score: Number(r.score) }))
      .filter((r) => !hidden.has(r.email.trim().toLowerCase()))
    return NextResponse.json({ playDate, daily, total, db: true })
  } catch (err) {
    return NextResponse.json({ error: "server_error", detail: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}