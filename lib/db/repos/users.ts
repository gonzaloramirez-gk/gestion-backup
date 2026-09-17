/**
 * Users repository — supervisors (tenants). Seeded on first start.
 */
import { cache } from "react"

import { mutate, query, queryOne } from "../query"
import type { UserRow } from "../schema"
import type { User } from "@/lib/domain"
import { todayISO } from "@/lib/domain/date"

export type NewUser = {
  id: string
  username: string
  passwordHash: string
}

export type SupervisorOverview = {
  id: string
  username: string
  celula: string | null
  createdAt: string
  memberCount: number
  activeMemberCount: number
}

function toUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    celula: row.celula,
    slackEmail: row.slack_email ?? null,
    createdAt: row.created_at,
  }
}

/**
 * Request-scoped memoized read. `cache()` dedupes identical calls inside a
 * single React render pass — the root layout and the page both resolve the
 * same user, so this removes a duplicate Turso round trip per render. Outside
 * a render (worker/tests) it degrades to a direct call.
 */
export const getUserById = cache(async (id: string): Promise<User | undefined> => {
  const row = await queryOne<UserRow>("SELECT * FROM users WHERE id = ?", [id])
  return row ? toUser(row) : undefined
})

/** Full row including the password hash (auth only — never leak to UI). */
export async function getUserByUsername(username: string): Promise<(UserRow & { password_hash: string }) | undefined> {
  return queryOne<UserRow & { password_hash: string }>("SELECT * FROM users WHERE username = ?", [username])
}

export async function insertUser(input: NewUser): Promise<User> {
  const createdAt = todayISO()
  await mutate("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, ?, ?)", [input.id, input.username, input.passwordHash, createdAt])
  const user = await getUserById(input.id)
  if (!user) throw new Error(`User ${input.id} could not be read after insert.`)
  return user
}

export async function updatePassword(id: string, newHash: string): Promise<boolean> {
  const changes = await mutate("UPDATE users SET password_hash = ? WHERE id = ?", [newHash, id])
  return changes > 0
}

/** Cell name for the current supervisor (null clears it). */
export async function updateCelula(id: string, celula: string | null): Promise<boolean> {
  const changes = await mutate("UPDATE users SET celula = ? WHERE id = ?", [celula, id])
  return changes > 0
}

/**
 * Email corporativo del supervisor para los DM de Slack (baches de su
 * célula). Null lo limpia. NO unique: instancias de test comparten cuenta
 * de Slack — el env dedupea por Slack user id resuelto.
 */
export async function updateSlackEmail(id: string, email: string | null): Promise<boolean> {
  const changes = await mutate("UPDATE users SET slack_email = ? WHERE id = ?", [email, id])
  return changes > 0
}

/**
 * Cross-tenant listing for the PM: every supervisor with their cell name and
 * roster size. The first read path in the codebase that intentionally does
 * NOT filter by user_id — only callable behind requirePm().
 */
export async function listSupervisorsForPm(): Promise<SupervisorOverview[]> {
  return query<SupervisorOverview>(
    `SELECT u.id,
            u.username,
            u.celula,
            u.created_at AS createdAt,
            (SELECT COUNT(*) FROM members m WHERE m.user_id = u.id) AS memberCount,
            (SELECT COUNT(*) FROM members m WHERE m.user_id = u.id AND m.status = 'active') AS activeMemberCount
     FROM users u
     WHERE u.role = 'supervisor'
     ORDER BY u.username COLLATE NOCASE`,
  )
}

/**
 * Supervisores cuya célula coincide con la dada — routing de notificaciones
 * por célula (Fase auto-notifications): el gap de un miembro se notifica al
 * supervisor dueño de su célula (fallback: el owner del member row).
 */
export async function listSupervisorsByCelula(celula: string | null): Promise<User[]> {
  if (!celula) return []
  const rows = await query<UserRow>(
    "SELECT * FROM users WHERE role = 'supervisor' AND celula = ? ORDER BY username COLLATE NOCASE",
    [celula],
  )
  return rows.map(toUser)
}

/** Todos los usuarios de un rol (para aplicar prefs a los targets por rol). */
export async function listUsersByRole(role: "supervisor" | "pm"): Promise<User[]> {
  const rows = await query<UserRow>("SELECT * FROM users WHERE role = ?", [role])
  return rows.map(toUser)
}

/**
 * Roster precargado del tablero de guardias: supervisores + PMs. Es la ÚNICA
 * fuente de verdad compartida por el pool del cliente (`app/guardias/page.tsx`)
 * y por la clasificación de zonas del server (`isSupervisor` en `packRows`,
 * `lib/actions/guardias-board.ts`). Si ambos lados divergen, cada op re-empaqueta
 * a los PMs en una zona distinta y el tablero se contradice.
 *
 * Best-effort: un fallo de un rol se degrada a `[]` (el tablero sigue con la
 * encuesta + candidatos manuales) en vez de romper el render.
 */
export async function listGuardiasPreloadedUsers(): Promise<User[]> {
  const [supervisors, pms] = await Promise.all([
    listUsersByRole("supervisor").catch(() => []),
    listUsersByRole("pm").catch(() => []),
  ])
  return [...supervisors, ...pms]
}
