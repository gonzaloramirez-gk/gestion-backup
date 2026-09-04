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

export type RpcPersonLink = {
  rpcUsername: string
  personId: string
  createdBy: string | null
  createdAt: string
}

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
