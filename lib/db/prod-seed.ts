/**
 * Production user seed — runs automatically on app init (same path as
 * migrations), so it deploys with the code and needs no manual step.
 *
 * Contract:
 * - FIRST run (tracked in `seed_runs`): upserts every listed user and
 *   FORCES the initial password, so the whole team can log in.
 * - LATER runs: only INSERTs users that are missing. Existing passwords are
 *   NEVER touched again — people change theirs and keep it.
 * - Only the `users` table is written. Members, tasks, tracking, attendance
 *   and every other table are left exactly as they are.
 *
 * Usernames are emails (login is by username). The PM gets role `pm`;
 * supervisors get role `supervisor`. Celulas are intentionally NULL — each
 * user sets their own from /profile.
 */
import type { Client } from "@libsql/client"

import { hashPassword } from "../auth-password"

/** Bump this (e.g. prod-users-v2) to force passwords again on next deploy. */
const SEED_NAME = "prod-users-v1"

/** Initial password for every seeded user; they change it after first login. */
const INITIAL_PASSWORD = process.env.SEED_INITIAL_PASSWORD || "123456"

type ProdUser = {
  id: string
  username: string
  role: "supervisor" | "pm"
}

const PROD_USERS: ProdUser[] = [
  // Supervisors
  { id: "user-diego-martin-ortino", username: "diego.martin.ortino@grupokelsoft.com", role: "supervisor" },
  { id: "user-sofia-lobello", username: "sofia.lobello@grupokelsoft.com", role: "supervisor" },
  { id: "user-eliana-loza", username: "eliana.loza@grupokelsoft.com", role: "supervisor" },
  { id: "user-martin-costa", username: "martin.costa@grupokelsoft.com", role: "supervisor" },
  { id: "user-antonella-rossi", username: "antonella.rossi@grupokelsoft.com", role: "supervisor" },
  { id: "user-iara-aguilar", username: "iara.aguilar@grupokelsoft.com", role: "supervisor" },
  // Project Manager
  { id: "user-sofia-lopez", username: "sofia.lopez@grupokelsoft.com", role: "pm" },
]

export async function ensureProdUsers(client: Client): Promise<void> {
  const seeded = await client.execute("SELECT name FROM seed_runs WHERE name = ?", [SEED_NAME])
  const firstRun = seeded.rows.length === 0
  if (!firstRun) {
    // CAPA 1: en convergencia (el caso de TODOS los cold starts tras el
    // primero), UN solo SELECT de existencia reemplaza los 7 writes
    // INSERT...DO NOTHING. Solo si falta alguien se cae al path de abajo,
    // que inserta únicamente los ausentes sin tocar los existentes.
    const placeholders = PROD_USERS.map(() => "?").join(", ")
    const existing = await client.execute({
      sql: `SELECT COUNT(*) AS n FROM users WHERE username IN (${placeholders})`,
      args: PROD_USERS.map((user) => user.username),
    })
    if (Number((existing.rows[0] as unknown as { n: number }).n) === PROD_USERS.length) return
  }
  const passwordHash = hashPassword(INITIAL_PASSWORD)

  for (const user of PROD_USERS) {
    if (firstRun) {
      // Force initial credentials: update password/role if the username
      // already exists (e.g. a test account), otherwise create it.
      await client.execute({
        sql: `INSERT INTO users (id, username, password_hash, role, celula, created_at)
              VALUES (?, ?, ?, ?, NULL, ?)
              ON CONFLICT (username) DO UPDATE SET password_hash = excluded.password_hash,
                                                   role = excluded.role,
                                                   celula = excluded.celula`,
        args: [user.id, user.username, passwordHash, user.role, new Date().toISOString()],
      })
    } else {
      // Idempotent: only create missing users, never touch existing ones.
      await client.execute({
        sql: `INSERT INTO users (id, username, password_hash, role, celula, created_at)
              VALUES (?, ?, ?, ?, NULL, ?)
              ON CONFLICT (username) DO NOTHING`,
        args: [user.id, user.username, passwordHash, user.role, new Date().toISOString()],
      })
    }
  }

  if (firstRun) {
    await client.execute("INSERT INTO seed_runs (name, applied_at) VALUES (?, ?)", [
      SEED_NAME,
      new Date().toISOString(),
    ])
    console.log(`[tracker] prod seed "${SEED_NAME}" applied: ${PROD_USERS.length} users.`)
  }
}
