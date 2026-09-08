/**
 * DEV ONLY — run with npx tsx scripts/seed-guaridas-dev.ts, then login with test/test.
 * Also runnable via npm: npm run seed:guaridas-dev
 *
 * Modifica el supervisor de Celula 1 a test/test (username test, password test, email test). DEV ONLY.
 *
 * Busca el supervisor existente de Celula 1: SELECT id, username, celula FROM users
 * WHERE celula = 'Celula 1' AND role = 'supervisor' LIMIT 1. Si no existe,
 * toma el primer supervisor ordenado por username. Luego hace SET username='test',
 * password_hash=hashPassword('test') y si existe un people vinculado (via members)
 * actualiza su google_email a 'test' y users.slack_email a 'test'.
 *
 * Idempotent: safe to run multiple times (re-hashes password even if already test/test).
 * Never run in production — guards against NODE_ENV=production and remote TURSO_DATABASE_URL.
 *
 * Cleanup (dev DB): revertir manualmente el username/email del supervisor si hace falta
 *   UPDATE users SET username = '<original>', slack_email = '<original>' WHERE id = '<supervisorId>';
 *   UPDATE people SET google_email = '<original>' WHERE id = '<linkedPersonId>';
 */

import { getDb } from "../lib/db/connection"
import { hashPassword } from "../lib/auth-password"

const USERNAME = "test"
const PASSWORD = "test"

async function main(): Promise<void> {
  if (process.env.NODE_ENV === "production") {
    throw new Error("seed-guaridas-dev is DEV ONLY: NODE_ENV=production detected, aborting.")
  }
  const remote = process.env.TURSO_DATABASE_URL ?? ""
  if (remote && !remote.startsWith("file:")) {
    throw new Error("seed-guaridas-dev is DEV ONLY: TURSO_DATABASE_URL remoto detectado, aborting.")
  }

  const db = await getDb()

  // 1. Find target supervisor: Celula 1 first, fallback to first supervisor by username.
  let targetResult = await db.execute({
    sql: "SELECT id, username, celula FROM users WHERE celula = 'Celula 1' AND role = 'supervisor' LIMIT 1",
    args: [],
  })
  if (targetResult.rows.length === 0) {
    targetResult = await db.execute({
      sql: "SELECT id, username, celula FROM users WHERE role = 'supervisor' ORDER BY username ASC LIMIT 1",
      args: [],
    })
  }
  if (targetResult.rows.length === 0) {
    throw new Error("[seed-guaridas-dev] no supervisor found (users table empty or no role='supervisor').")
  }

  const supervisor = targetResult.rows[0] as unknown as { id: string; username: string; celula: string | null }
  const previousUsername = supervisor.username
  const isAlreadyTest = previousUsername === USERNAME

  // 2. Handle UNIQUE(username) collision: if another row already owns 'test', free it.
  if (!isAlreadyTest) {
    const existingTest = await db.execute({
      sql: "SELECT id FROM users WHERE username = ?",
      args: [USERNAME],
    })
    if (existingTest.rows.length > 0) {
      const conflictingId = String((existingTest.rows[0] as unknown as { id: string }).id)
      if (conflictingId !== supervisor.id) {
        console.warn(
          `[seed-guaridas-dev] username '${USERNAME}' already taken by id=${conflictingId} — freeing it before update.`,
        )
        // Try to rename the conflicting user to avoid UNIQUE violation; fallback to delete if rename fails.
        const freedName = `${USERNAME}_old_${Date.now()}`
        try {
          await db.execute({
            sql: "UPDATE users SET username = ? WHERE id = ?",
            args: [freedName, conflictingId],
          })
          console.log(`[seed-guaridas-dev] conflicting user ${conflictingId} renamed to ${freedName}`)
        } catch (error) {
          console.warn(`[seed-guaridas-dev] rename failed, deleting conflicting user ${conflictingId}:`, error)
          await db.execute({ sql: "DELETE FROM users WHERE id = ?", args: [conflictingId] })
        }
      }
    }
  }

  // 3. Update supervisor credentials — idempotent: always re-hash even if already test/test.
  const hash = hashPassword(PASSWORD)
  await db.execute({
    sql: "UPDATE users SET username = ?, password_hash = ? WHERE id = ?",
    args: [USERNAME, hash, supervisor.id],
  })
  console.log(
    isAlreadyTest
      ? `[seed-guaridas-dev] supervisor ${supervisor.id} already '${USERNAME}' — password re-hashed (idempotent).`
      : `[seed-guaridas-dev] supervisor ${supervisor.id} (${previousUsername} → ${USERNAME}) updated: ${USERNAME}/${PASSWORD} (celula=${supervisor.celula ?? "NULL"})`,
  )

  // 4. Email fields — best-effort. username is the login; slack_email / people.google_email are the "email" mirrors.
  // 4a. users.slack_email (migration 055) — set to 'test' if column exists.
  try {
    await db.execute({
      sql: "UPDATE users SET slack_email = ? WHERE id = ?",
      args: [USERNAME, supervisor.id],
    })
    console.log(`[seed-guaridas-dev] users.slack_email set to '${USERNAME}' for ${supervisor.id}`)
  } catch (error) {
    console.warn("[seed-guaridas-dev] users.slack_email update skipped (column may not exist yet):", error)
  }

  // 4b. people.google_email — linked via members.user_id = supervisorId -> members.person_id -> people.id
  try {
    const memberLink = await db.execute({
      sql: "SELECT person_id FROM members WHERE user_id = ? AND person_id IS NOT NULL LIMIT 1",
      args: [supervisor.id],
    })
    let linkedPersonId: string | null = null
    if (memberLink.rows.length > 0) {
      linkedPersonId = String((memberLink.rows[0] as unknown as { person_id: string }).person_id)
    } else if (previousUsername) {
      // Fallback: people row whose canonical matches the supervisor's old username (if any).
      const byCanonical = await db.execute({
        sql: "SELECT id FROM people WHERE canonical_name = ? LIMIT 1",
        args: [previousUsername],
      })
      if (byCanonical.rows.length > 0) {
        linkedPersonId = String((byCanonical.rows[0] as unknown as { id: string }).id)
      }
    }

    if (linkedPersonId) {
      await db.execute({
        sql: "UPDATE people SET google_email = ? WHERE id = ?",
        args: [USERNAME, linkedPersonId],
      })
      console.log(`[seed-guaridas-dev] people.google_email set to '${USERNAME}' for person_id=${linkedPersonId}`)
    } else {
      console.log("[seed-guaridas-dev] no linked people row found for supervisor — google_email not updated (expected if supervisor has no members).")
    }
  } catch (error) {
    console.warn("[seed-guaridas-dev] people.google_email update skipped:", error)
  }

  // 5. Verification
  const userRow = await db.execute({
    sql: "SELECT id, username, role, celula, slack_email FROM users WHERE id = ?",
    args: [supervisor.id],
  })
  console.log("[seed-guaridas-dev] verification — users:", userRow.rows)
  console.log("[seed-guaridas-dev] OK — login with test/test (supervisor Celula 1).")
}

main().then(
  () => process.exit(0),
  (error) => {
    console.error("[seed-guaridas-dev] fatal:", error)
    process.exit(1)
  },
)
