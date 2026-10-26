/**
 * Ranking público: jugadores de test que no deben aparecer.
 *
 * El admin puede jugar en producción para testear sin ensuciar la tabla. Se
 * configuran por env `WORDLE_RANKING_HIDDEN_EMAILS` (separados por coma, punto y
 * coma o espacios). Siguen jugando y su partida se registra; solo se filtran del
 * ranking que ven los usuarios (y del podio final). `/juridico` los sigue
 * mostrando, porque es la vista de admin.
 */
export function hiddenRankingEmails(
  raw: string | null | undefined = process.env.WORDLE_RANKING_HIDDEN_EMAILS,
): Set<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(/[,;\s]+/)
      .map((email) => email.trim().toLowerCase())
      .filter(Boolean),
  )
}

/** Filtra las filas del ranking (mismo shape: `{ email }`) sin tocar el orden. */
export function filterHiddenFromRanking<T extends { email: string }>(
  rows: readonly T[],
  hidden: ReadonlySet<string>,
): T[] {
  if (hidden.size === 0) return [...rows]
  return rows.filter((row) => !hidden.has(row.email.trim().toLowerCase()))
}
