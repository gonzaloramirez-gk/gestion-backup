/**
 * RPC person links repository — vínculos manuales rpc_username → person
 * (migration 053).
 *
 * La clave es el username NORMALIZADO (`trim().toLowerCase()`, igual que el
 * groupBy de buildDailyReport y rpcEmailOf): la PK evita duplicados por
 * casing. El vínculo NUNCA pisa people.google_email — es solo el mapeo
 * RPC→persona que el matching consulta PRIMERO (antes que email exacto y
 * canónico).
 */
import { mutate, query, queryOne } from "../query"
import type { RpcPersonLinkRow } from "../schema"
import { normalizePersonName } from "@/lib/domain/person"

export type RpcPersonLink = {
  rpcUsername: string
  personId: string
  createdBy: string | null
  createdAt: string
}

/** Dominio corporativo del email derivado del username RPC. */
export const SEGUIMIENTO_EMAIL_DOMAIN = "@grupokelsoft.com"

/** `juan.munoz` → `juan.munoz@grupokelsoft.com` (idempotente con email). */
export function rpcEmailOf(rpcUsername: string): string {
  const clean = rpcUsername.trim().toLowerCase()
  return clean.includes("@") ? clean : `${clean}${SEGUIMIENTO_EMAIL_DOMAIN}`
}

/** Resultado del matching RPC → persona local (nunca lanza por desconocidos). */
export type RpcMatch =
  | { status: "matched"; personId: string; via: "email" | "canonical" | "manual"; email: string }
  | { status: "unlinked"; personId: null; via: null; email: string }

/** Normaliza la clave del vínculo (misma que el reporte y rpcEmailOf). */
export function normalizeRpcUsername(rpcUsername: string): string {
  return rpcUsername.trim().toLowerCase()
}

function toLink(row: RpcPersonLinkRow): RpcPersonLink {
  return {
    rpcUsername: row.rpc_username,
    personId: row.person_id,
    createdBy: row.created_by,
    createdAt: row.created_at,
  }
}

export async function getRpcPersonLink(rpcUsername: string): Promise<RpcPersonLink | undefined> {
  const key = normalizeRpcUsername(rpcUsername)
  if (!key) return undefined
  const row = await queryOne<RpcPersonLinkRow>("SELECT * FROM rpc_person_links WHERE rpc_username = ?", [key])
  return row ? toLink(row) : undefined
}

/**
 * Bulk de getRpcPersonLink: un solo `IN (...)` para todos los usernames.
 * Devuelve Map clave normalizada → person_id (solo los vinculados).
 */
export async function getRpcPersonLinksMap(rpcUsernames: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(rpcUsernames.map(normalizeRpcUsername).filter((k) => k.length > 0))]
  const result = new Map<string, string>()
  if (keys.length === 0) return result
  const rows = await query<RpcPersonLinkRow>(
    `SELECT * FROM rpc_person_links WHERE rpc_username IN (${keys.map(() => "?").join(", ")})`,
    keys,
  )
  for (const row of rows) {
    if (!result.has(row.rpc_username)) result.set(row.rpc_username, row.person_id)
  }
  return result
}

/** Crea o reasigna el vínculo manual (upsert por PK normalizada). */
export async function upsertRpcPersonLink(
  rpcUsername: string,
  personId: string,
  createdBy: string | null,
): Promise<void> {
  const key = normalizeRpcUsername(rpcUsername)
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO rpc_person_links (rpc_username, person_id, created_by, created_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (rpc_username) DO UPDATE SET person_id = excluded.person_id, created_by = excluded.created_by, created_at = excluded.created_at`,
    [key, personId, createdBy, now],
  )
}

export async function deleteRpcPersonLink(rpcUsername: string): Promise<void> {
  const key = normalizeRpcUsername(rpcUsername)
  if (!key) return
  await mutate("DELETE FROM rpc_person_links WHERE rpc_username = ?", [key])
}

/** Todos los vínculos (para auditoría; ordenados por username). */
export async function listRpcPersonLinks(): Promise<RpcPersonLink[]> {
  const rows = await query<RpcPersonLinkRow>("SELECT * FROM rpc_person_links ORDER BY rpc_username ASC")
  return rows.map(toLink)
}

/**
 * Bulk de matching RPC → persona local (3 queries `IN (...)` para TODOS los
 * usernames distintos: rpc_person_links, people.google_email,
 * people.canonical_name). Misma semántica que el path fila por fila (manual →
 * email exacto → fallback canónico full_name y username → bucket): el hit en
 * `users.username` no cambia el resultado, así que el bulk lo omite y el
 * resultado es idéntico con costo constante.
 *
 * FULL NAMES: el path fila por fila canonicaliza el `rpc_full_name` REAL de la
 * entrega (seguimiento); los callers bulk no siempre lo tienen a mano y pasan
 * `null`. Para que la semántica sea IDÉNTICA, los nombres faltantes se
 * completan acá con UNA query indexada sobre `initiative_deliveries` (el mismo
 * valor primera-ganadora que expone el reporte). Sin esto, usernames tipo
 * `ext_malapent` (full name "Martina Lapenta") quedaban SIN VINCULAR solo en
 * las vistas que usan el bulk (/analytics, baches) mientras seguimiento los
 * mostraba con nombre y célula (incidente 2026-10-14).
 *
 * Vive en el repo (no en el service) para que la mantención del agregado
 * (`recomputeDeliveryDaily`, rework-baches F6.5) pueda resolver
 * `person:<id>` sin invertir la capa. `lib/services/seguimiento.ts` lo
 * re-exporta: la API pública no cambió.
 *
 * Clave del Map: rpc_username normalizado (`trim().toLowerCase()`, igual que el
 * groupBy del reporte y consistente con `rpcEmailOf` que también trimmea).
 */
export async function preloadRpcMatches(
  inputs: Array<{ rpcUsername: string; rpcFullName: string | null }>,
): Promise<Map<string, RpcMatch>> {
  const firstByKey = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
  for (const input of inputs) {
    const key = normalizeRpcUsername(input.rpcUsername)
    if (!firstByKey.has(key)) firstByKey.set(key, input)
  }
  const entries = [...firstByKey.entries()]
  const result = new Map<string, RpcMatch>()
  if (entries.length === 0) return result

  // Nombres reales faltantes (ver doc arriba): se prueban las DOS formas que
  // pueden estar persistidas — la clave normalizada (agregados 077/106) y el
  // username original (crudos) — por índice (rpc_username, art_date).
  const missingNames = entries.filter(([, input]) => !input.rpcFullName)
  if (missingNames.length > 0) {
    const lookupNames = [
      ...new Set(missingNames.flatMap(([key, input]) => [key, input.rpcUsername.trim()]).filter((name) => name.length > 0)),
    ]
    const nameRows = await query<{ rpc_username: string; rpc_full_name: string | null }>(
      `SELECT rpc_username, MAX(rpc_full_name) AS rpc_full_name
       FROM initiative_deliveries
       WHERE rpc_username IN (${lookupNames.map(() => "?").join(", ")}) AND rpc_full_name IS NOT NULL
       GROUP BY rpc_username`,
      lookupNames,
    )
    for (const row of nameRows) {
      const entry = firstByKey.get(normalizeRpcUsername(row.rpc_username))
      if (entry && !entry.rpcFullName) entry.rpcFullName = row.rpc_full_name
    }
  }

  // (0) Vínculos manuales primero: un IN por todas las claves normalizadas.
  const manualByKey = await getRpcPersonLinksMap(entries.map(([key]) => key))

  const emails = entries.map(([, input]) => rpcEmailOf(input.rpcUsername).toLowerCase())
  const emailPlaceholders = emails.map(() => "?").join(", ")
  // LOWER() en SQL = el COLLATE NOCASE de getPersonByEmail (emails ASCII).
  const peopleByEmailRows = await query<{ id: string; google_email: string }>(
    `SELECT id, google_email FROM people WHERE LOWER(google_email) IN (${emailPlaceholders})`,
    emails,
  )
  const personByEmail = new Map<string, string>()
  for (const row of peopleByEmailRows) {
    const lowered = row.google_email.toLowerCase()
    if (!personByEmail.has(lowered)) personByEmail.set(lowered, row.id)
  }

  const canonicals = new Set<string>()
  for (const [, input] of entries) {
    for (const candidate of [input.rpcFullName ?? "", input.rpcUsername]) {
      const canonical = normalizePersonName(candidate)
      if (canonical) canonicals.add(canonical)
    }
  }
  const personByCanonical = new Map<string, string>()
  if (canonicals.size > 0) {
    const list = [...canonicals]
    const rows = await query<{ id: string; canonical_name: string }>(
      `SELECT id, canonical_name FROM people WHERE canonical_name IN (${list.map(() => "?").join(", ")})`,
      list,
    )
    for (const row of rows) {
      if (!personByCanonical.has(row.canonical_name)) personByCanonical.set(row.canonical_name, row.id)
    }
  }

  for (const [key, input] of entries) {
    const email = rpcEmailOf(input.rpcUsername)
    // (0) Manual prevalece (people nunca se borra: el vínculo se asume vigente;
    // el path fila por fila valida existencia para stales).
    const manualPersonId = manualByKey.get(key)
    if (manualPersonId) {
      result.set(key, { status: "matched", personId: manualPersonId, via: "manual", email })
      continue
    }
    const personId = personByEmail.get(email.toLowerCase())
    if (personId) {
      result.set(key, { status: "matched", personId, via: "email", email })
      continue
    }
    // Fallback canónico: full name primero, username con puntos después (mismo
    // orden que matchRpcUser — tradeoff heurístico validado, no tocar).
    let matched: RpcMatch = { status: "unlinked", personId: null, via: null, email }
    for (const candidate of [input.rpcFullName ?? "", input.rpcUsername]) {
      const canonical = normalizePersonName(candidate)
      if (!canonical) continue
      const canonicalId = personByCanonical.get(canonical)
      if (canonicalId) {
        matched = { status: "matched", personId: canonicalId, via: "canonical", email }
        break
      }
    }
    result.set(key, matched)
  }
  return result
}
