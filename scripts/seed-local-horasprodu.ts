/**
 * LOCAL-ONLY seed for manual testing (feature "Horas de productividad").
 *
 * Safety: refuses to run unless the runtime database host is loopback. It does
 * not matter what .env.local says about DB_DRIVER — a hosted Supabase/Turso URL
 * makes this script abort before writing anything.
 *
 * What it creates (idempotent, forced credentials on every run so local login
 * is deterministic):
 * - admin  / admin        -> role `pm` (there is no `admin` role in this app;
 *                            `pm` is the cross-cell read role)
 * - gonza  / qwerty1213   -> role `supervisor`, celula 5
 * - Gonzalo Ramirez       -> person + member of gonza's cell, corporate email
 */
import { and, eq } from "drizzle-orm"

import { hashPassword, verifyPassword } from "@/lib/auth-password"
import { getDrizzleDb } from "@/lib/db/drizzle"
import { getRuntimeDatabaseUrl } from "@/lib/db/env"
import { members, people, users } from "@/lib/db/drizzle-schema"

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"])

function assertLocalDatabase(): string {
  const url = getRuntimeDatabaseUrl()
  let host: string
  try {
    host = new URL(url).hostname
  } catch {
    throw new Error("No se pudo interpretar la URL de la base; seed abortado.")
  }
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(
      `Seed LOCAL abortado: el host de la base es "${host}", no loopback. ` +
        "Este script solo escribe en una base local.",
    )
  }
  return host
}

async function main(): Promise<void> {
  const host = assertLocalDatabase()
  const db = getDrizzleDb()
  const now = new Date().toISOString()
  const nextCheckin = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString()

  // 1) Usuarios (supervisor/PM). Password forzado en cada corrida: es un seed
  //    local, la credencial conocida es el punto.
  const seedUsers = [
    { id: "user-admin", username: "admin", password: "admin", role: "pm", celula: null },
    { id: "user-gonza", username: "gonza", password: "gonza", role: "supervisor", celula: "5" },
  ] as const
  for (const u of seedUsers) {
    await db
      .insert(users)
      .values({
        id: u.id,
        username: u.username,
        passwordHash: hashPassword(u.password),
        role: u.role,
        celula: u.celula,
        createdAt: now,
      })
      .onConflictDoUpdate({
        target: users.username,
        set: {
          passwordHash: hashPassword(u.password),
          role: u.role,
          celula: u.celula,
        },
      })
  }

  // Self-check: re-read the stored hashes and verify the plaintext matches, so
  // "seeded" never means "wrote a hash nobody can log in with".
  const stored = await db
    .select({ username: users.username, passwordHash: users.passwordHash })
    .from(users)
  for (const u of seedUsers) {
    const row = stored.find((r) => r.username === u.username)
    if (!row || !verifyPassword(u.password, row.passwordHash)) {
      throw new Error(`Verificación de credenciales falló para "${u.username}".`)
    }
  }

  // 2) Persona del trabajador de la célula 5.
  await db
    .insert(people)
    .values({
      id: "person-gonzalo-ramirez",
      canonicalName: "gonzalo.ramirez",
      displayName: "Gonzalo Ramirez",
      createdAt: now,
      googleEmail: "gonzalo.ramirez@grupokelsoft.com",
      hd: "grupokelsoft.com",
      emailVerified: 1,
    })
    .onConflictDoUpdate({
      target: people.canonicalName,
      set: {
        displayName: "Gonzalo Ramirez",
        googleEmail: "gonzalo.ramirez@grupokelsoft.com",
        hd: "grupokelsoft.com",
        emailVerified: 1,
      },
    })

  const personRow = await db
    .select({ id: people.id })
    .from(people)
    .where(eq(people.canonicalName, "gonzalo.ramirez"))
    .limit(1)
  const personId = personRow[0]?.id
  if (!personId) throw new Error("No se pudo resolver la persona sembrada.")

  // 3) Miembro de la célula del supervisor gonza.
  const existingMember = await db
    .select({ id: members.id })
    .from(members)
    .where(and(eq(members.userId, "user-gonza"), eq(members.personId, personId)))
    .limit(1)
  if (existingMember.length === 0) {
    await db.insert(members).values({
      id: "member-gonzalo-ramirez",
      userId: "user-gonza",
      name: "Gonzalo Ramirez",
      role: "",
      status: "active",
      joinedAt: now,
      checkinFreqDays: 30,
      nextCheckinAt: nextCheckin,
      personId,
    })
  } else {
    await db
      .update(members)
      .set({ name: "Gonzalo Ramirez", status: "active" })
      .where(eq(members.id, existingMember[0].id))
  }

  console.log(`[seed-local] base: ${host}`)
  console.log("[seed-local] admin / admin            -> project manager (role pm, cross-celula)")
  console.log("[seed-local] gonza / gonza            -> supervisor, celula 5")
  console.log("[seed-local] Gonzalo Ramirez          -> usuario normal: person + member de celula 5, login con Google")
  console.log("[seed-local] credenciales verificadas: 2/2")
}

main()
  .then(() => process.exit(0))
  .catch((error: unknown) => {
    console.error(`[seed-local] ERROR: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  })
