import { NextResponse } from "next/server"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

/**
 * Ranking de la liga, partido en DOS tablas (2026-10-28):
 * - `users`: empleados. Es lo único que ve una persona.
 * - `supervisors`: cuentas internas (`users.role` supervisor o pm).
 *
 * El corte se hace acá, en el server, y no en el cliente: a una persona NUNCA
 * le llega la tabla de supervisores (viaja `supervisors: null`). `total` queda
 * como la tabla por defecto del viewer (su propia categoría) para que el podio
 * final y el texto de compartir sigan leyendo un solo campo.
 */
export async function GET() {
  try {
    const [{ getWordleDb }, { getPlayDate }, { getTotals }, { resolveWordleAccess }, { hiddenRankingEmails, filterHiddenFromRanking, splitRankingByStaff, staffLeagueEmails }] = await Promise.all([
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
    const [totals, staffEmails] = await Promise.all([getTotals(db), staffLeagueEmails()])
    const visible = filterHiddenFromRanking(totals, hidden)
    const { users, supervisors } = splitRankingByStaff(visible, staffEmails)
    const isStaff = access.viewer.kind === "supervisor"

    const rs = await db.execute({ sql: "SELECT email, attempts_used, won, score FROM attempts WHERE play_date = ? ORDER BY won DESC, attempts_used ASC, score DESC", args: [playDate] })
    const daily = (rs.rows as unknown as Array<{ email: string; attempts_used: number; won: number; score: number }>)
      .map((r) => ({ email: String(r.email), attempts_used: Number(r.attempts_used), won: Number(r.won), score: Number(r.score) }))
      .filter((r) => !hidden.has(r.email.trim().toLowerCase()))

    return NextResponse.json({
      playDate,
      daily,
      // Tabla por defecto del viewer: empleado → usuarios, cuenta interna →
      // supervisores. `FinalPodium` y el share leen sólo este campo.
      total: isStaff ? supervisors : users,
      users,
      // Sólo cuentas internas reciben la tabla de supervisores.
      supervisors: isStaff ? supervisors : null,
      viewerKind: access.viewer.kind,
      db: true,
    })
  } catch (err) {
    return NextResponse.json({ error: "server_error", detail: err instanceof Error ? err.message : String(err) }, { status: 500 })
  }
}
