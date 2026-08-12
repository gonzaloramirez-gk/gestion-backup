/**
 * Seed de prueba local para el auth con Google OAuth de usuarios.
 *
 * Crea:
 *   - Supervisor: demosuper / demosuper (célula "Demo")
 *   - Miembro: "Gonzalo Ramirez" (rol "M6") bajo demosuper, con su persona
 *     global vinculada y el email corporativo gonzalo.ramirez@grupokelsoft.com
 *     persistido en people.google_email (match por email exacto del OAuth).
 *
 * Idempotente: no duplica si ya existe. Correr tras las migraciones:
 *   npx tsx scripts/seed-oauth-test.ts
 */
import { getDb } from "../lib/db/connection"
import { hashPassword } from "../lib/auth-password"
import { insertUser, updateCelula } from "../lib/db/repos/users"
import { insertMember } from "../lib/db/repos/members"
import { upsertGoogleClaims } from "../lib/db/repos/people"
import { normalizePersonName } from "../lib/domain/person"
import { listMembers } from "../lib/db/repos/members"

const SUPERVISOR = { id: "user-demosuper", username: "demosuper", password: "demosuper", celula: "Demo" }
const PERSON = {
  name: "Gonzalo Ramirez",
  role: "M6",
  email: "gonzalo.ramirez@grupokelsoft.com",
}

async function main() {
  const db = await getDb()

  // 1. Supervisor demosuper/demosuper.
  const existing = await db.execute("SELECT id FROM users WHERE username = ?", [SUPERVISOR.username])
  if (existing.rows.length === 0) {
    await insertUser({
      id: SUPERVISOR.id,
      username: SUPERVISOR.username,
      passwordHash: hashPassword(SUPERVISOR.password),
    })
    await updateCelula(SUPERVISOR.id, SUPERVISOR.celula)
    console.log(`Supervisor creado: ${SUPERVISOR.username} / ${SUPERVISOR.password} (célula "${SUPERVISOR.celula}")`)
  } else {
    console.log(`Supervisor ya existe: ${SUPERVISOR.username}`)
  }

  // 2. Miembro "Gonzalo Ramirez" bajo demosuper (si no está ya).
  const members = await listMembers(SUPERVISOR.id)
  let member = members.find((m) => m.name.toLowerCase() === PERSON.name.toLowerCase())
  if (!member) {
    member = await insertMember(SUPERVISOR.id, {
      name: PERSON.name,
      role: PERSON.role,
      status: "active",
      joinedAt: new Date().toISOString().slice(0, 10),
      displayColor: "#6366f1",
    })
    console.log(`Miembro creado: ${PERSON.name} (${PERSON.role})`)
  } else {
    console.log(`Miembro ya existe: ${PERSON.name}`)
  }

  // 3. Persistir el email corporativo en la persona global (match por email).
  const canonical = normalizePersonName(PERSON.name)
  const personRow = await db.execute("SELECT id FROM people WHERE canonical_name = ?", [canonical])
  if (personRow.rows.length === 0) {
    console.error(`No se encontró persona global para "${PERSON.name}" (canonical: ${canonical}) — corré el backfill de personas primero (se ejecuta solo en el boot).`)
    process.exit(1)
  }
  const personId = String(personRow.rows[0].id)
  await upsertGoogleClaims(personId, {
    sub: "test-local-gonzalo-ramirez",
    email: PERSON.email,
    emailVerified: null,
    givenName: "Gonzalo",
    familyName: "Ramirez",
    picture: null,
    hd: "grupokelsoft.com",
    locale: null,
  })
  console.log(`Email vinculado a persona "${canonical}": ${PERSON.email}`)

  // 4. Verificación final.
  const linked = await db.execute(
    `SELECT p.id, p.display_name, p.google_email, m.user_id
     FROM people p JOIN members m ON m.person_id = p.id
     WHERE p.canonical_name = ?`,
    [canonical],
  )
  console.log("Estado final:", JSON.stringify(linked.rows))
  await db.close()
  console.log("\nListo. Login de prueba: supervisor demosuper/demosuper · usuario Google: gonzalo.ramirez@grupokelsoft.com")
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
