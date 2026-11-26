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

/** Fila mínima que necesita el corte: la clave de liga. */
type RankingRowLike = { email: string }

export type SplitRanking<T extends RankingRowLike> = {
  /** Empleados: la única tabla que ve una persona. */
  users: T[]
  /** Cuentas internas: supervisor + PM. */
  supervisors: T[]
}

/**
 * Emails de liga de las cuentas internas (`users.role` = supervisor o pm).
 *
 * El wordle vive en SU propia base (`wordle.db`), así que la pertenencia a
 * "supervisor" no se puede resolver con un JOIN: se pide a la base principal y
 * se compara por email (misma clave de liga que usa `getWordleViewer`). La
 * tabla `users` tiene decenas de filas, no hace falta índice.
 *
 * Import dinámico del cliente de la base principal a propósito: este módulo lo
 * importan también el podio y la página `/juridico`, y no queremos arrastrar
 * Turso a lecturas puramente de env.
 */
export async function staffLeagueEmails(): Promise<Set<string>> {
  const { query } = await import("@/lib/db/query-switch")
  const rows = await query<{ email: string | null }>({
    libsql: `SELECT coalesce(slack_email, username) AS email
             FROM users
             WHERE role IN ('supervisor', 'pm')`,
    supabase: `SELECT coalesce(p.email, u.slack_email, u.username) AS email
               FROM users u
               LEFT JOIN auth_custom.profiles p ON p.id = u.profile_id
               WHERE coalesce(u.role_override, p.role, u.role) IN ('supervisor', 'pm')`,
  })
  const emails = new Set<string>()
  for (const row of rows) {
    const email = (row.email ?? "").trim().toLowerCase()
    if (email.length > 0) emails.add(email)
  }
  return emails
}

/**
 * Parte el ranking en las DOS tablas del feature (2026-10-28): usuarios
 * (empleados) y supervisores (cuentas internas, PM incluida).
 *
 * El corte es por pertenencia a `users` y no por rol del viewer: un empleado
 * que además tenga cuenta interna cuenta como interno, igual que
 * `getWordleViewer`. Compara sin importar mayúsculas ni espacios y conserva el
 * orden de entrada (el ranking ya viene ordenado).
 */
export function splitRankingByStaff<T extends RankingRowLike>(
  rows: readonly T[],
  staffEmails: ReadonlySet<string>,
): SplitRanking<T> {
  // Normaliza el set una vez (no por fila): un email de supervisor con espacios
  // o mayúsculas no debe perder su tabla.
  const staff = new Set<string>()
  for (const email of staffEmails) staff.add(email.trim().toLowerCase())

  const users: T[] = []
  const supervisors: T[] = []
  for (const row of rows) {
    const key = row.email.trim().toLowerCase()
    if (staff.has(key)) supervisors.push(row)
    else users.push(row)
  }
  return { users, supervisors }
}
