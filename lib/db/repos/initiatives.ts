/**
 * Initiatives repository — catálogo (049) + entregas (050, PK compuesta en 052).
 *
 * - upsertInitiative: first-wins para team_owner/bu/track (la RPC puede traer
 *   varios tracks por iniciativa en distintas filas; el catálogo conserva los
 *   de la primera entrega vista — ver comentario en 049_initiatives.sql).
 * - upsertDelivery: idempotente por (schema_id, event_id) — el event_id de
 *   la RPC es único POR INICIATIVA, no global; parsea
 *   duration_seconds (STRING numérico) y deriva art_date de submitted_at con
 *   toArgDate en el borde — el submitted_date de la RPC se ignora siempre.
 */
import { mutate, query, queryOne } from "../query"
import { getDb } from "../connection"
import type { InStatement } from "@libsql/client"
import type { InitiativeDeliveryRow, InitiativeRow } from "../schema"
import { toArgDate } from "@/lib/domain/date"
import { parseDurationSeconds } from "@/lib/domain/seguimiento"

export type InitiativeInput = {
  schemaId: string
  name: string
  teamOwner?: string | null
  bu?: string | null
  track?: string | null
}

/** First-wins: inserta o solo refresca name/updated_at (nunca pisa owner/bu/track). */
export async function upsertInitiative(input: InitiativeInput): Promise<void> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO initiatives (schema_id, name, team_owner, bu, track, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (schema_id) DO UPDATE SET name = excluded.name, updated_at = excluded.updated_at`,
    [input.schemaId, input.name, input.teamOwner ?? null, input.bu ?? null, input.track ?? null, now, now],
  )
}

export type DeliveryInput = {
  eventId: number
  schemaId: string
  taskId: string
  rpcUserId?: string | null
  rpcUsername: string
  rpcFullName?: string | null
  taskType?: string | null
  submittedAt: string
  durationSeconds: string | number
  attemptNumber?: number | null
  teamOwner?: string | null
  bu?: string | null
  track?: string | null
  activity?: string | null
}

/** Upsert idempotente por (schema_id, event_id); art_date se deriva siempre de submitted_at. */
export async function upsertDelivery(input: DeliveryInput): Promise<void> {
  await mutate(UPSERT_DELIVERY_SQL, deliveryArgs(input))
}

/**
 * Upsert en batch ATÓMICO (chunks de 500) vía `client.batch()` — NUNCA
 * `transaction()` (conexión huérfana en libsql, ver supervisor-vacations.ts).
 * `batch()` corre sus statements envueltos en una transacción propia: o se
 * aplican todos o ninguno. Mantiene el mismo `ON CONFLICT(schema_id,
 * event_id) DO UPDATE` de upsertDelivery como red de seguridad (duplicados dentro del
 * mismo batch o carreras entre syncs).
 */
export async function upsertDeliveriesBatch(inputs: DeliveryInput[]): Promise<void> {
  if (inputs.length === 0) return
  const client = await getDb()
  for (let i = 0; i < inputs.length; i += 500) {
    const chunk: InStatement[] = inputs
      .slice(i, i + 500)
      .map((input) => ({ sql: UPSERT_DELIVERY_SQL, args: deliveryArgs(input) }))
    await client.batch(chunk, "write")
  }
}

const UPSERT_DELIVERY_SQL = `INSERT INTO initiative_deliveries
   (event_id, schema_id, task_id, rpc_user_id, rpc_username, rpc_full_name, task_type,
    submitted_at, art_date, duration_seconds, attempt_number, team_owner, bu, track, activity)
 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (schema_id, event_id) DO UPDATE SET
   schema_id = excluded.schema_id, task_id = excluded.task_id, rpc_user_id = excluded.rpc_user_id,
   rpc_username = excluded.rpc_username, rpc_full_name = excluded.rpc_full_name, task_type = excluded.task_type,
   submitted_at = excluded.submitted_at, art_date = excluded.art_date, duration_seconds = excluded.duration_seconds,
   attempt_number = excluded.attempt_number, team_owner = excluded.team_owner, bu = excluded.bu,
   track = excluded.track, activity = excluded.activity`

function deliveryArgs(input: DeliveryInput): Array<string | number | null> {
  return [
    input.eventId,
    input.schemaId,
    input.taskId,
    input.rpcUserId ?? null,
    input.rpcUsername,
    input.rpcFullName ?? null,
    input.taskType ?? null,
    input.submittedAt,
    toArgDate(input.submittedAt),
    parseDurationSeconds(input.durationSeconds),
    input.attemptNumber ?? 1,
    input.teamOwner ?? null,
    input.bu ?? null,
    input.track ?? null,
    input.activity ?? null,
  ]
}

/**
 * Orden cronológico real: la RPC mezcla `…T…Z` y `… …+00` y el ORDER BY de
 * SQLite compara strings (no equivale al cronológico entre formatos). Se
 * ordena en JS por ms; fechas inválidas (legacy) van al final.
 */
export function compareDeliveriesBySubmittedAt(a: InitiativeDeliveryRow, b: InitiativeDeliveryRow): number {
  const aMs = new Date(a.submitted_at).getTime()
  const bMs = new Date(b.submitted_at).getTime()
  const aFinite = Number.isFinite(aMs)
  const bFinite = Number.isFinite(bMs)
  if (!aFinite && !bFinite) return 0
  if (!aFinite) return 1
  if (!bFinite) return -1
  return aMs - bMs
}

/**
 * Las filas crudas de libsql NO son objetos planos (Next rechaza pasarlas de
 * Server a Client Components: "Only plain objects..."). Como el resto de los
 * repos (toPerson, rowsTo...), se mapean a objetos literales frescos — con
 * Number() en los enteros por si el driver devuelve BigInt.
 */
function toInitiative(row: InitiativeRow): InitiativeRow {
  return {
    schema_id: row.schema_id,
    name: row.name,
    team_owner: row.team_owner,
    bu: row.bu,
    track: row.track,
    created_at: row.created_at,
    updated_at: row.updated_at,
  }
}

function toDelivery(row: InitiativeDeliveryRow): InitiativeDeliveryRow {
  return {
    event_id: Number(row.event_id),
    schema_id: row.schema_id,
    task_id: row.task_id,
    rpc_user_id: row.rpc_user_id,
    rpc_username: row.rpc_username,
    rpc_full_name: row.rpc_full_name,
    task_type: row.task_type,
    submitted_at: row.submitted_at,
    art_date: row.art_date,
    duration_seconds: Number(row.duration_seconds),
    attempt_number: Number(row.attempt_number),
    team_owner: row.team_owner,
    bu: row.bu,
    track: row.track,
    activity: row.activity,
    initiative_name: row.initiative_name ?? null,
  }
}

/**
 * SELECT base con el nombre de la iniciativa (JOIN al catálogo — sin
 * migración: initiatives ya tiene schema_id,name). initiative_name es null
 * si la entrega no está catalogada.
 */
const DELIVERIES_WITH_INITIATIVE = `SELECT d.*, i.name AS initiative_name
  FROM initiative_deliveries d LEFT JOIN initiatives i ON i.schema_id = d.schema_id`

/** Entregas de un día ART (cualquier iniciativa y usuario — la UI filtra después). */
export async function listDeliveriesByDate(artDate: string): Promise<InitiativeDeliveryRow[]> {
  const rows = await query<InitiativeDeliveryRow>(`${DELIVERIES_WITH_INITIATIVE} WHERE d.art_date = ?`, [
    artDate,
  ])
  return rows.map(toDelivery).sort(compareDeliveriesBySubmittedAt)
}

/** Entregas de un día ART para una iniciativa. */
export async function listDeliveriesByDateAndSchema(artDate: string, schemaId: string): Promise<InitiativeDeliveryRow[]> {
  return listDeliveriesByRangeAndSchema(artDate, artDate, schemaId)
}

/** Entregas en un rango ART cerrado [desde, hasta] (cualquier iniciativa y usuario). */
export async function listDeliveriesByRange(desde: string, hasta: string): Promise<InitiativeDeliveryRow[]> {
  const rows = await query<InitiativeDeliveryRow>(
    `${DELIVERIES_WITH_INITIATIVE} WHERE d.art_date >= ? AND d.art_date <= ?`,
    [desde, hasta],
  )
  return rows.map(toDelivery).sort(compareDeliveriesBySubmittedAt)
}

/** Entregas en un rango ART cerrado [desde, hasta] para una iniciativa. */
export async function listDeliveriesByRangeAndSchema(
  desde: string,
  hasta: string,
  schemaId: string,
): Promise<InitiativeDeliveryRow[]> {
  const rows = await query<InitiativeDeliveryRow>(
    `${DELIVERIES_WITH_INITIATIVE} WHERE d.art_date >= ? AND d.art_date <= ? AND d.schema_id = ?`,
    [desde, hasta, schemaId],
  )
  return rows.map(toDelivery).sort(compareDeliveriesBySubmittedAt)
}

/** Iniciativas con entregas en un día ART (global, cualquier usuario). */
export async function listActiveInitiativeSchemas(artDate: string): Promise<InitiativeRow[]> {
  const rows = await query<InitiativeRow>(
    `SELECT i.* FROM initiatives i
     WHERE EXISTS (SELECT 1 FROM initiative_deliveries d WHERE d.schema_id = i.schema_id AND d.art_date = ?)
     ORDER BY i.name COLLATE NOCASE`,
    [artDate],
  )
  return rows.map(toInitiative)
}

export async function getInitiative(schemaId: string): Promise<InitiativeRow | undefined> {
  const row = await queryOne<InitiativeRow>("SELECT * FROM initiatives WHERE schema_id = ?", [schemaId])
  return row ? toInitiative(row) : undefined
}

/** Todas las iniciativas registradas (catálogo), ordenadas por nombre. */
export async function listInitiatives(): Promise<InitiativeRow[]> {
  const rows = await query<InitiativeRow>("SELECT * FROM initiatives ORDER BY name COLLATE NOCASE")
  return rows.map(toInitiative)
}

/**
 * Borra una iniciativa y sus entregas (limpieza de test). Deliveries primero
 * (FK a initiatives), después el catálogo.
 */
export async function deleteInitiative(schemaId: string): Promise<void> {
  await mutate("DELETE FROM initiative_deliveries WHERE schema_id = ?", [schemaId])
  await mutate("DELETE FROM initiatives WHERE schema_id = ?", [schemaId])
}
