/**
 * Seed de perfiles para la carga manual de tareas no trackeadas (migración 113).
 *
 * Idempotente: se puede correr las veces que haga falta. Crea/actualiza UNA
 * fila por (persona, bu, track, activity) en `manual_load_profiles`.
 *
 * Resolución de la persona, en orden:
 *   1. `people.google_email` exacto (case-insensitive).
 *   2. `people.canonical_name` derivado del local part del email.
 *   3. Solo fuera de producción: crea la persona (para poder probar en local
 *      con una cuenta que todavía no existe en la base).
 *
 * Uso:
 *   npx tsx scripts/seed-manual-loads.ts
 *
 * Si algún email no matchea en producción, el script termina con código 1:
 * un perfil sin persona deja la sección invisible y parece "la feature no anda".
 */
import { randomUUID } from "node:crypto"

import { getDb } from "../lib/db/connection"
import { mutate } from "../lib/db/query"
import { listProfiles, upsertProfile } from "../lib/db/repos/manual-loads-switch"
import { getPersonByCanonical, getPersonByEmail } from "../lib/db/repos/people"
import { normalizePersonName } from "../lib/domain/person"

type SeedEntry = {
  email: string
  teamOwner: string
  bu: string
  track: string
  activity: "reverse_search" | "regular_tag"
  /** false = perfil creado pero apagado (sin acceso). Default true. */
  enabled?: boolean
}

/**
 * Los 6 operadores reales.
 *
 * `team_owner` es POR PERSONA: marina y nicole comparten bu/track/activity
 * (AURORA / Claims_Sellers / regular_tag) pero pertenecen a equipos distintos.
 *
 * AURORA queda APAGADA por decisión de producto (2026-10-22): los perfiles se
 * crean con `enabled: false`, así no ven la sección ni pueden cargar. Para
 * prenderla alcanza con sacar el flag y volver a correr el seed (idempotente).
 */
const ENTRIES: SeedEntry[] = [
  // Iniciativa 1 — AURORA / Claims_Sellers / regular_tag — OFF por ahora.
  { email: "marina.giardino@grupokelsoft.com", teamOwner: "CI", bu: "AURORA", track: "Claims_Sellers", activity: "regular_tag", enabled: false },
  { email: "nicole.fernandez@grupokelsoft.com", teamOwner: "Shipping", bu: "AURORA", track: "Claims_Sellers", activity: "regular_tag", enabled: false },

  // Iniciativa 2 — T&B / T&B / reverse_search — HABILITADA.
  { email: "tomas.muttis@grupokelsoft.com", teamOwner: "T&B and Sports", bu: "T&B", track: "T&B", activity: "reverse_search" },
  { email: "juan.real@grupokelsoft.com", teamOwner: "T&B and Sports", bu: "T&B", track: "T&B", activity: "reverse_search" },
  { email: "agustina.barraza@grupokelsoft.com", teamOwner: "T&B and Sports", bu: "T&B", track: "T&B", activity: "reverse_search" },
  { email: "aorue@grupokelsoft.com", teamOwner: "T&B and Sports", bu: "T&B", track: "T&B", activity: "reverse_search" },
]

/**
 * Solo dev: gonzalo con las DOS iniciativas para probar ambos formularios.
 * En producción NO se siembran: `gonzalo.ramriez@` no existe como persona y el
 * seed terminaría con código 1 por un email de testing.
 */
const DEV_ENTRIES: SeedEntry[] = [
  { email: "gonzalo.ramirez@grupokelsoft.com", teamOwner: "CI", bu: "AURORA", track: "Claims_Sellers", activity: "regular_tag" },
  { email: "gonzalo.ramirez@grupokelsoft.com", teamOwner: "T&B and Sports", bu: "T&B", track: "T&B", activity: "reverse_search" },
  { email: "gonzalo.ramriez@grupokelsoft.com", teamOwner: "CI", bu: "AURORA", track: "Claims_Sellers", activity: "regular_tag" },
  { email: "gonzalo.ramriez@grupokelsoft.com", teamOwner: "T&B and Sports", bu: "T&B", track: "T&B", activity: "reverse_search" },
]

const PRODUCTION = process.env.NODE_ENV === "production"
const SEED_ENTRIES: SeedEntry[] = PRODUCTION ? ENTRIES : [...ENTRIES, ...DEV_ENTRIES]

type Outcome = "matched" | "linked-name" | "created" | "missing"

function localPart(email: string): string {
  return email.split("@")[0] ?? email
}

function displayNameFromEmail(email: string): string {
  return localPart(email)
    .split(/[._-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ")
}

async function resolvePersonId(email: string): Promise<{ personId: string | null; outcome: Outcome }> {
  const existing = await getPersonByEmail(email)
  if (existing) return { personId: existing.id, outcome: "matched" }

  const canonical = normalizePersonName(displayNameFromEmail(email))
  if (canonical) {
    const byName = await getPersonByCanonical(canonical)
    if (byName) {
      // Persona que ya existe pero sin email vinculado: la vinculamos en vez
      // de crear un duplicado (es el caso típico de un alta sin OAuth).
      await mutate("UPDATE people SET google_email = ? WHERE id = ?", [email, byName.id])
      return { personId: byName.id, outcome: "linked-name" }
    }
  }

  if (process.env.NODE_ENV === "production") {
    return { personId: null, outcome: "missing" }
  }

  const id = randomUUID()
  await mutate(
    "INSERT INTO people (id, canonical_name, display_name, google_email, created_at) VALUES (?, ?, ?, ?, ?)",
    [id, canonical ?? email, displayNameFromEmail(email), email, new Date().toISOString()],
  )
  return { personId: id, outcome: "created" }
}

async function verifySheet(): Promise<void> {
  try {
    const { sheetConfig, describeSpreadsheet } = await import("../lib/services/manual-loads-sheet")
    const config = sheetConfig()
    const sheets = await describeSpreadsheet({}, config)
    const match = sheets.find((sheet) => sheet.title === config.tab)
    console.log(`\nPlanilla: ${config.spreadsheetId} · pestaña configurada: ${config.tab}`)
    console.log(`  pestañas: ${sheets.map((sheet) => `${sheet.title} (gid ${sheet.sheetId})`).join(", ")}`)
    const byGid = sheets.find((sheet) => sheet.sheetId === 84488949)
    if (byGid) console.log(`  gid 84488949 → "${byGid.title}"`)
    console.log(match ? "  ✓ la pestaña configurada existe" : "  ✗ la pestaña configurada NO existe")
  } catch (error) {
    console.log(
      `\nPlanilla: sin verificar (${error instanceof Error ? error.message : String(error)}). ` +
        "Configurá GOOGLE_SHEETS_* en el .env del worker para probar el push.",
    )
  }
}

async function main(): Promise<void> {
  await getDb()

  const resolved = new Map<string, { personId: string | null; outcome: Outcome }>()
  for (const entry of SEED_ENTRIES) {
    if (resolved.has(entry.email)) continue
    resolved.set(entry.email, await resolvePersonId(entry.email))
  }

  let written = 0
  for (const entry of SEED_ENTRIES) {
    const person = resolved.get(entry.email)
    if (!person?.personId) continue
    await upsertProfile({
      personId: person.personId,
      teamOwner: entry.teamOwner,
      bu: entry.bu,
      track: entry.track,
      activity: entry.activity,
      enabled: entry.enabled,
    })
    written += 1
  }

  console.log("\nPerfiles:")
  for (const [email, person] of resolved) {
    const label =
      person.outcome === "matched"
        ? "ok"
        : person.outcome === "linked-name"
          ? "vinculado por nombre"
          : person.outcome === "created"
            ? "PERSONA CREADA (dev)"
            : "NO MATCHEA"
    console.log(`  ${email} → ${label}`)
  }

  const missing = [...resolved.values()].filter((person) => person.outcome === "missing").length
  const created = [...resolved.entries()].filter(([, person]) => person.outcome === "created")

  if (created.length > 0) {
    console.warn(
      "\n⚠ Se crearon personas nuevas (solo en dev). Si tu email real tiene otra grafía, " +
        "corregí la línea en SEED_ENTRIES y volvé a correr el script: es idempotente.",
    )
  }

  // Resumen por persona: confirma qué iniciativas quedaron habilitadas.
  console.log("\nIniciativas:")
  for (const [email, person] of resolved) {
    if (!person.personId) continue
    const profiles = await listProfiles(person.personId)
    const label = profiles
      .map((profile) => `${profile.bu}/${profile.track}/${profile.activity}${profile.enabled ? "" : " (OFF)"}`)
      .join(", ")
    console.log(`  ${email}: ${label || "—"}`)
  }

  console.log(`\n${written} perfil(es) escritos.`)
  await verifySheet()

  if (missing > 0) {
    console.error(`\n${missing} email(s) sin persona: revisá el script antes de deployar.`)
    process.exitCode = 1
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
