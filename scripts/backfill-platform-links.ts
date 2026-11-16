/**
 * Bootstrap de `person_platform_links` — SOLO gente del tracker.
 *
 * QUÉ CUENTA COMO "DEL TRACKER"
 * Personas que tienen al menos un `members` con `person_id` (el roster real).
 * Supervisores y cuentas sueltas de la plataforma (gmail personales, cuentas de
 * servicio) quedan afuera por construcción: no tienen member. No se listan
 * como pendientes porque no hay nada que resolver.
 *
 * LAS PASADAS, EN ORDEN DE CONFIANZA
 *   1. `rpc_person_links.rpc_username = profiles.username` — mapeo curado.
 *   2. `people.google_email = profiles.email` — email corporativo.
 *   3. `people.canonical_name = normalizePersonName(profiles.full_name)`.
 *
 * UNA PERSONA = UNA CUENTA
 * Si dos cuentas resuelven a la misma persona (típico: gmail + corporativa), se
 * elige UNA y las demás se reportan como duplicadas, sin vincular. Prioridad:
 * email corporativo > método de resolución (rpc > email > nombre).
 *
 * SEGURO POR DEFECTO
 * Sin `--apply` es DRY-RUN. Con `--apply` inserta `on conflict do nothing` y
 * nunca pisa un vínculo existente.
 *
 * USO
 *   npx tsx scripts/backfill-platform-links.ts                  # dry-run
 *   npx tsx scripts/backfill-platform-links.ts --apply          # escribe
 *   npx tsx scripts/backfill-platform-links.ts --link=<uuid>=<person_id> --apply
 *   npx tsx scripts/backfill-platform-links.ts --who="Elias"    # diagnóstico
 */
import { readFileSync } from "node:fs"

import postgres from "postgres"

import { TRACKER_SCHEMA } from "../lib/db/env"
import { normalizePersonName } from "../lib/domain/person"

function loadLocalEnv(): void {
  let raw: string
  try {
    raw = readFileSync(".env.local", "utf8")
  } catch {
    return
  }
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith("#")) continue
    const i = trimmed.indexOf("=")
    if (i === -1) continue
    const key = trimmed.slice(0, i).trim()
    if (process.env[key] !== undefined) continue
    process.env[key] = trimmed
      .slice(i + 1)
      .trim()
      .replace(/^["']|["']$/g, "")
  }
}

const SCHEMA = TRACKER_SCHEMA

type Profile = {
  id: string
  username: string | null
  email: string | null
  full_name: string | null
}

type Method = "rpc_link" | "email" | "name"

type Candidate = {
  profile: Profile
  personId: string
  method: Method
}

const METHOD_RANK: Record<Method, number> = { rpc_link: 0, email: 1, name: 2 }

function parseLinks(args: string[]): Array<{ platformUserId: string; personId: string }> {
  return args
    .filter((arg) => arg.startsWith("--link="))
    .map((arg) => {
      const [, platformUserId, personId] = arg.split("=")
      if (!platformUserId || !personId) {
        throw new Error(`--link inválido: ${arg}. Formato: --link=<platform_user_id>=<person_id>`)
      }
      return { platformUserId, personId }
    })
}

function isCorporate(email: string | null): boolean {
  return Boolean(email && email.toLowerCase().endsWith("@grupokelsoft.com"))
}

/**
 * Diagnóstico de una persona: todo lo que hay en las tablas de identidad.
 */
async function who(client: postgres.Sql, text: string): Promise<void> {
  const needle = `%${text}%`
  const people = await client<Record<string, unknown>[]>`
    select id, canonical_name, display_name, google_email
    from ${client(SCHEMA)}."people"
    where canonical_name ilike ${needle} or display_name ilike ${needle}
       or google_email ilike ${needle}`
  const members = await client<Record<string, unknown>[]>`
    select id, name, person_id, user_id, status
    from ${client(SCHEMA)}."members"
    where name ilike ${needle}`
  const users = await client<Record<string, unknown>[]>`
    select id, username, role, celula
    from ${client(SCHEMA)}."users"
    where username ilike ${needle}`
  const profiles = await client<Record<string, unknown>[]>`
    select id, username, email, full_name, deleted_at
    from auth_custom.profiles
    where username ilike ${needle} or full_name ilike ${needle} or email ilike ${needle}`
  const links = await client<Record<string, unknown>[]>`
    select platform_user_id, person_id, source
    from ${client(SCHEMA)}."person_platform_links"
    where person_id ilike ${needle} or platform_user_id::text ilike ${needle}`

  const dump = (label: string, rows: Record<string, unknown>[]) => {
    console.log(`\n${label}: ${rows.length}`)
    for (const row of rows) console.log(`  ${JSON.stringify(row)}`)
  }
  console.log(`=== DIAGNÓSTICO: "${text}" ===`)
  dump("people", people)
  dump("members", members)
  dump("users (supervisores)", users)
  dump("auth_custom.profiles", profiles)
  dump("person_platform_links", links)
  console.log("")
}

async function main(): Promise<void> {
  loadLocalEnv()
  const args = process.argv.slice(2)
  const apply = args.includes("--apply") || args.includes("--apply-names")
  const links = parseLinks(args)

  const url =
    process.env.SUPABASE_DB_URL_DIRECT || process.env.SUPABASE_DB_URL || process.env.DATABASE_URL
  if (!url) {
    console.error("BLOCKED - falta SUPABASE_DB_URL_DIRECT / SUPABASE_DB_URL en .env.local")
    process.exit(2)
  }

  const client = postgres(url, { prepare: false })
  try {
    const whoArg = args.find((arg) => arg.startsWith("--who="))
    if (whoArg) {
      await who(client, whoArg.slice("--who=".length))
      return
    }

    // Gente del tracker = personas con al menos un member.
    const trackerRows = await client<{ person_id: string }[]>`
      select distinct person_id
      from ${client(SCHEMA)}."members"
      where person_id is not null`
    const trackerPersons = new Set(trackerRows.map((row) => row.person_id))

    const profiles = await client<Profile[]>`
      select id, username, email, full_name
      from auth_custom.profiles
      where deleted_at is null
      order by full_name nulls last, username`

    const rpcRows = await client<{ rpc_username: string; person_id: string }[]>`
      select rpc_username, person_id from ${client(SCHEMA)}."rpc_person_links"`
    const rpcByUsername = new Map(
      rpcRows.map((row) => [row.rpc_username.toLowerCase(), row.person_id]),
    )

    const peopleRows = await client<{
      id: string
      canonical_name: string
      google_email: string | null
    }[]>`
      select id, canonical_name, google_email from ${client(SCHEMA)}."people"`
    const personByEmail = new Map<string, string>()
    const personByCanonical = new Map<string, string>()
    for (const person of peopleRows) {
      personByCanonical.set(person.canonical_name, person.id)
      if (person.google_email) {
        const key = person.google_email.toLowerCase()
        if (!personByEmail.has(key)) personByEmail.set(key, person.id)
      }
    }

    const linkedRows = await client<{ platform_user_id: string; person_id: string }[]>`
      select platform_user_id, person_id from ${client(SCHEMA)}."person_platform_links"`
    const linkedPersons = new Set(linkedRows.map((row) => row.person_id))

    // Resolución por cuenta.
    const candidates: Candidate[] = []
    let ignored = 0
    for (const profile of profiles) {
      const canonical = normalizePersonName(profile.full_name ?? "")
      const byRpc = profile.username ? rpcByUsername.get(profile.username.toLowerCase()) : undefined
      const byEmail = profile.email ? personByEmail.get(profile.email.toLowerCase()) : undefined
      const byName = canonical ? personByCanonical.get(canonical) : undefined

      let personId: string | undefined
      let method: Method = "name"
      if (byRpc) {
        personId = byRpc
        method = "rpc_link"
      } else if (byEmail) {
        personId = byEmail
        method = "email"
      } else if (byName) {
        personId = byName
        method = "name"
      }

      // Fuera del tracker: ni se reporta como pendiente.
      if (!personId || !trackerPersons.has(personId)) {
        ignored += 1
        continue
      }
      candidates.push({ profile, personId, method })
    }

    // Una persona = una cuenta. Elegir la canónica y listar las demás.
    const byPerson = new Map<string, Candidate[]>()
    for (const candidate of candidates) {
      const list = byPerson.get(candidate.personId) ?? []
      list.push(candidate)
      byPerson.set(candidate.personId, list)
    }

    const chosen: Candidate[] = []
    const duplicates: Array<{ candidate: Candidate; winner: Candidate }> = []
    for (const list of byPerson.values()) {
      const ordered = [...list].sort((a, b) => {
        const corp = Number(isCorporate(b.profile.email)) - Number(isCorporate(a.profile.email))
        if (corp !== 0) return corp
        return METHOD_RANK[a.method] - METHOD_RANK[b.method]
      })
      const winner = ordered[0]!
      if (!linkedPersons.has(winner.personId)) chosen.push(winner)
      for (const other of ordered.slice(1)) duplicates.push({ candidate: other, winner })
    }

    const alreadyLinked = candidates.length - chosen.length - duplicates.length
    const byMethod = {
      rpc_link: chosen.filter((row) => row.method === "rpc_link").length,
      email: chosen.filter((row) => row.method === "email").length,
      name: chosen.filter((row) => row.method === "name").length,
    }

    // Miembros sin persona: no se van a poder vincular nunca.
    const orphanMembers = await client<{ name: string }[]>`
      select name from ${client(SCHEMA)}."members"
      where person_id is null
      order by name`

    console.log(`MODO: ${apply ? "APPLY (escribe)" : "DRY-RUN (no escribe)"}`)
    console.log(`profiles activos:            ${profiles.length}`)
    console.log(`gente del tracker:           ${trackerPersons.size}`)
    console.log(`  ya vinculados:             ${alreadyLinked}`)
    console.log(`  a vincular:                ${chosen.length}`)
    console.log(`    por rpc_person_links:    ${byMethod.rpc_link}`)
    console.log(`    por email:               ${byMethod.email}`)
    console.log(`    por nombre:              ${byMethod.name}`)
    console.log(`cuentas ignoradas (no son del tracker): ${ignored}`)
    console.log("")

    if (chosen.length > 0) {
      console.log("A vincular:")
      for (const row of chosen) {
        console.log(
          `  - ${row.profile.username ?? "(sin username)"} | ${row.profile.full_name ?? ""} -> ${row.personId} [${row.method}]`,
        )
      }
      console.log("")
    }

    if (duplicates.length > 0) {
      console.log(`Duplicados de una misma persona (NO se vinculan): ${duplicates.length}`)
      for (const row of duplicates) {
        console.log(
          `  - ${row.candidate.profile.username ?? ""} (${row.candidate.profile.email ?? ""}) descartada: ya se usa ${row.winner.profile.username ?? ""}`,
        )
      }
      console.log("")
    }

    if (orphanMembers.length > 0) {
      console.log(`Miembros sin persona (no vinculables): ${orphanMembers.length}`)
      for (const row of orphanMembers) console.log(`  - ${row.name}`)
      console.log("")
    }

    if (!apply) {
      console.log("Dry-run: nada escrito. Correr con --apply para insertar.")
      return
    }

    const alreadySet = new Set(linkedRows.map((row) => row.person_id))
    let inserted = 0
    const skipped: string[] = []
    for (const row of chosen) {
      if (alreadySet.has(row.personId)) {
        skipped.push(`${row.profile.username ?? row.profile.id} (persona ya vinculada)`)
        continue
      }
      const result = await client`
        insert into ${client(SCHEMA)}."person_platform_links"
          (platform_user_id, person_id, source, created_at)
        values (${row.profile.id}, ${row.personId}, ${row.method}, now())
        on conflict (platform_user_id) do nothing`
      inserted += result.count
      alreadySet.add(row.personId)
    }

    for (const link of links) {
      const valid = await client<{ ok: boolean }[]>`
        select (
          exists (select 1 from auth_custom.profiles p
                   where p.id = ${link.platformUserId} and p.deleted_at is null)
          and exists (select 1 from ${client(SCHEMA)}."people" pe
                       where pe.id = ${link.personId})
        ) as ok`
      if (!valid[0]?.ok) {
        console.error(`SKIP --link ${link.platformUserId} -> ${link.personId}: id inexistente o perfil dado de baja`)
        continue
      }
      if (!trackerPersons.has(link.personId)) {
        console.error(`SKIP --link ${link.platformUserId} -> ${link.personId}: no es gente del tracker (sin member)`)
        continue
      }
      const existing = await client<{ platform_user_id: string }[]>`
        select platform_user_id from ${client(SCHEMA)}."person_platform_links"
         where person_id = ${link.personId} and platform_user_id <> ${link.platformUserId}
         limit 1`
      if (existing.length > 0) {
        console.error(
          `SKIP --link ${link.platformUserId} -> ${link.personId}: ya está vinculada a ${existing[0]!.platform_user_id}.`,
        )
        continue
      }
      const result = await client`
        insert into ${client(SCHEMA)}."person_platform_links"
          (platform_user_id, person_id, source, created_at)
        values (${link.platformUserId}, ${link.personId}, 'manual', now())
        on conflict (platform_user_id) do update
          set person_id = excluded.person_id, source = excluded.source`
      inserted += result.count
    }

    if (skipped.length > 0) {
      console.log(`Omitidos: ${skipped.length}`)
      for (const item of skipped) console.log(`  - ${item}`)
    }
    console.log(`APPLY: ${inserted} vínculo(s) escritos.`)
  } finally {
    await client.end()
  }
}

main().catch((error) => {
  console.error("BACKFILL RESULT: FAIL -", error instanceof Error ? error.message : error)
  process.exit(1)
})
