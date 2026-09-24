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
import type { InitiativeDailyGapStatsRow, InitiativeDeliveryDailyRow, InitiativeDeliveryRow, InitiativeRow } from "../schema"
import { toArgDate } from "@/lib/domain/date"
import {
  foldDeliveryDaily,
  foldDeliveryExcessBuckets,
  foldDeliveryGapStats,
  type DeliveryDailyRawRow,
} from "@/lib/domain/delivery-daily"
import { EXCESS_CAP_SEC, SUPABASE_MAX_GAP_TOLERANCE_SECONDS } from "@/lib/domain/baches"
import { gapExcessBucketStatements } from "./gap-excess-buckets"
import { preloadRpcMatches } from "./rpc-links"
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

/**
 * Upsert idempotente por (schema_id, event_id); art_date se deriva siempre de
 * submitted_at.
 *
 * PRE-IMAGE: an upsert can MOVE a delivery's art_date. `schema_id` is the
 * conflict target and never changes, so only the `(schema_id, art_date)`
 * partition can change. The CURRENT partition is read BEFORE the mutation and
 * both the old and the new partition are recomputed afterwards — the aggregate
 * must never keep the delivery under its previous day.
 */
export async function upsertDelivery(input: DeliveryInput): Promise<void> {
  const previous = await queryOne<{ art_date: string }>(
    "SELECT art_date FROM initiative_deliveries WHERE schema_id = ? AND event_id = ?",
    [input.schemaId, input.eventId],
  )
  await mutate(UPSERT_DELIVERY_SQL, deliveryArgs(input))
  await recomputeDeliveryDaily(input.schemaId, [previous?.art_date, toArgDate(input.submittedAt)])
}

/**
 * Upsert en batch ATÓMICO (chunks de 500) vía `client.batch()` — NUNCA
 * `transaction()` (conexión huérfana en libsql, ver supervisor-vacations.ts).
 * `batch()` corre sus statements envueltos en una transacción propia: o se
 * aplican todos o ninguno. Mantiene el mismo `ON CONFLICT(schema_id,
 * event_id) DO UPDATE` de upsertDelivery como red de seguridad (duplicados dentro del
 * mismo batch o carreras entre syncs).
 *
 * PRE-IMAGE: BEFORE each chunk, the current `art_date` of every event in it is
 * read, so a chunk that moves deliveries between days recomputes the UNION of
 * old and new partitions after the write.
 */
export async function upsertDeliveriesBatch(inputs: DeliveryInput[]): Promise<void> {
  if (inputs.length === 0) return
  const client = await getDb()
  const touched = new Map<string, Set<string>>()
  for (let i = 0; i < inputs.length; i += 500) {
    const slice = inputs.slice(i, i + 500)
    await capturePreviousPartitions(slice, touched)
    const chunk: InStatement[] = slice.map((input) => ({ sql: UPSERT_DELIVERY_SQL, args: deliveryArgs(input) }))
    await client.batch(chunk, "write")
    for (const input of slice) addTouchedPartition(touched, input.schemaId, toArgDate(input.submittedAt))
  }
  for (const [schemaId, artDates] of touched) await recomputeDeliveryDaily(schemaId, [...artDates])
}

function addTouchedPartition(touched: Map<string, Set<string>>, schemaId: string, artDate: string | null | undefined): void {
  if (typeof artDate !== "string" || artDate.length === 0) return
  const dates = touched.get(schemaId)
  if (dates) dates.add(artDate)
  else touched.set(schemaId, new Set([artDate]))
}

/** PRE-IMAGE helper for {@link upsertDeliveriesBatch}: reads the CURRENT art_date of each event. */
async function capturePreviousPartitions(inputs: DeliveryInput[], touched: Map<string, Set<string>>): Promise<void> {
  const eventsBySchema = new Map<string, number[]>()
  for (const input of inputs) {
    const events = eventsBySchema.get(input.schemaId)
    if (events) events.push(input.eventId)
    else eventsBySchema.set(input.schemaId, [input.eventId])
  }
  for (const [schemaId, eventIds] of eventsBySchema) {
    const rows = await query<{ art_date: string }>(
      `SELECT art_date FROM initiative_deliveries WHERE schema_id = ? AND event_id IN (${eventIds.map(() => "?").join(", ")})`,
      [schemaId, ...eventIds],
    )
    for (const row of rows) addTouchedPartition(touched, schemaId, row.art_date)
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
    // Pre-085 (o SELECT sin la columna): default defensivo 120 = constante de
    // plataforma; NULL/inválido nunca viaja al dominio.
    max_gap_tolerance_seconds: Number.isFinite(Number(row.max_gap_tolerance_seconds))
      ? Number(row.max_gap_tolerance_seconds)
      : SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    archived_at: row.archived_at ?? null,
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

/**
 * Aggregate read (migration 077): the per-`(art_date, schema_id, username)`
 * day totals for a closed range, optionally scoped to one initiative. This is
 * the `getInitiativeAnalytics` source of truth; the raw `listDeliveriesBy*`
 * reads are untouched and stay authoritative for the ~16 row-detail callers.
 *
 * LEFT JOINs the 16-row `initiatives` catalog for `initiative_name` (the raw
 * path's value comes from the same catalog join). Deterministic order so the
 * read fold's first-wins identity is stable.
 */
export async function listDeliveryDailyByRange(
  desde: string,
  hasta: string,
  schemaId?: string,
): Promise<InitiativeDeliveryDailyRow[]> {
  const where = schemaId
    ? "WHERE d.art_date >= ? AND d.art_date <= ? AND d.schema_id = ?"
    : "WHERE d.art_date >= ? AND d.art_date <= ?"
  const args: string[] = schemaId ? [desde, hasta, schemaId] : [desde, hasta]
  const rows = await query<InitiativeDeliveryDailyRow>(
    `${DELIVERY_DAILY_WITH_INITIATIVE} ${where} ORDER BY d.art_date, d.schema_id, d.rpc_username`,
    args,
  )
  return rows.map(toDeliveryDaily)
}

const DELIVERY_DAILY_WITH_INITIATIVE = `SELECT d.art_date, d.schema_id, d.rpc_username,
    d.done_count, d.retry_count, d.sum_duration, d.rpc_full_name, d.last_submitted_at,
    i.name AS initiative_name
  FROM initiative_delivery_daily d LEFT JOIN initiatives i ON i.schema_id = d.schema_id`

function toDeliveryDaily(row: InitiativeDeliveryDailyRow): InitiativeDeliveryDailyRow {
  return {
    art_date: row.art_date,
    schema_id: row.schema_id,
    rpc_username: row.rpc_username,
    done_count: Number(row.done_count),
    retry_count: Number(row.retry_count),
    sum_duration: Number(row.sum_duration),
    rpc_full_name: row.rpc_full_name,
    last_submitted_at: row.last_submitted_at,
    initiative_name: row.initiative_name ?? null,
  }
}

/**
 * TODAS las filas del agregado diario de UNA iniciativa (métricas T6.1, O3:
 * histórico completo desde agregados, nunca escaneo de filas crudas).
 */
export async function listDeliveryDailyForSchema(
  schemaId: string,
): Promise<InitiativeDeliveryDailyRow[]> {
  const rows = await query<InitiativeDeliveryDailyRow>(
    `${DELIVERY_DAILY_WITH_INITIATIVE} WHERE d.schema_id = ? ORDER BY d.art_date, d.rpc_username`,
    [schemaId],
  )
  return rows.map(toDeliveryDaily)
}

function toInitiativeGapStats(row: InitiativeDailyGapStatsRow): InitiativeDailyGapStatsRow {
  return {
    art_date: row.art_date,
    schema_id: row.schema_id,
    rpc_username: row.rpc_username,
    bache_seconds: Number(row.bache_seconds),
    bache_count: Number(row.bache_count),
    computed_at: row.computed_at,
  }
}

/** Filas del agregado diario de bache de UNA iniciativa (084, T6.1). */
export async function listInitiativeDailyGapStats(
  schemaId: string,
): Promise<InitiativeDailyGapStatsRow[]> {
  const rows = await query<InitiativeDailyGapStatsRow>(
    `SELECT * FROM initiative_daily_gap_stats
     WHERE schema_id = ?
     ORDER BY art_date ASC, rpc_username ASC`,
    [schemaId],
  )
  return rows.map(toInitiativeGapStats)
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
 * Iniciativas ACTIVAS del catálogo (archived_at IS NULL), ordenadas por
 * nombre — la fuente de las pills de /seguimiento y del sync (espejo de las
 * tareas activas de `tasks`). Las archivadas conservan su historial pero no
 * se listan ni se sincronizan.
 */
export async function listActiveInitiatives(): Promise<InitiativeRow[]> {
  try {
    const rows = await query<InitiativeRow>(
      "SELECT * FROM initiatives WHERE archived_at IS NULL ORDER BY name COLLATE NOCASE",
    )
    return rows.map(toInitiative)
  } catch {
    // Pre-085: sin la columna, todo el catálogo cuenta como activo.
    return listInitiatives()
  }
}

/** Iniciativas ARCHIVADAS del catálogo (sección "Archivadas", reversible). */
export async function listArchivedInitiatives(): Promise<InitiativeRow[]> {
  try {
    const rows = await query<InitiativeRow>(
      "SELECT * FROM initiatives WHERE archived_at IS NOT NULL ORDER BY name COLLATE NOCASE",
    )
    return rows.map(toInitiative)
  } catch {
    return []
  }
}

/**
 * Máximo tolerable de UN schema (085) para el modelo de exceso. Desconocido o
 * pre-085 → constante de plataforma (el backstop de DDL es el mismo 120, así
 * que el fallback solo se nota en DBs sin la migración).
 */
export async function getInitiativeToleranceSeconds(schemaId: string): Promise<number> {
  try {
    const row = await queryOne<{ t: number }>(
      "SELECT max_gap_tolerance_seconds AS t FROM initiatives WHERE schema_id = ?",
      [schemaId],
    )
    const value = Number(row?.t)
    return Number.isFinite(value) && value >= 1 ? Math.trunc(value) : SUPABASE_MAX_GAP_TOLERANCE_SECONDS
  } catch {
    return SUPABASE_MAX_GAP_TOLERANCE_SECONDS
  }
}

/**
 * Tolerancias de TODO el catálogo en UNA query (schema_id → segundos): la
 * agregación multi-iniciativa (`aggregateBachesOverview`) la carga una vez y
 * resuelve por tarea sin N+1. Pre-085 → mapa vacío (cada schema cae a la
 * constante).
 */
export async function listInitiativeToleranceSeconds(): Promise<Map<string, number>> {
  try {
    const rows = await query<{ schema_id: string; t: number }>(
      "SELECT schema_id, max_gap_tolerance_seconds AS t FROM initiatives",
    )
    const out = new Map<string, number>()
    for (const row of rows) {
      const value = Number(row.t)
      if (row.schema_id && Number.isFinite(value) && value >= 1) out.set(row.schema_id, Math.trunc(value))
    }
    return out
  } catch {
    return new Map()
  }
}

/**
 * Edita la config de UNA iniciativa de plataforma (085): máximo tolerable
 * y/o flag de archivado. `archivedAt` undefined = no toca el flag; string =
 * archiva con ese ISO; null = desarchiva (reversible). No toca entregas ni
 * agregados (el historial se conserva; el sync saltea las archivadas).
 */
export async function updateInitiativeConfig(
  schemaId: string,
  patch: { maxGapToleranceSeconds?: number; archivedAt?: string | null },
): Promise<InitiativeRow | undefined> {
  const entries: Array<{ column: string; value: string | number | null }> = []
  if (patch.maxGapToleranceSeconds !== undefined) {
    entries.push({ column: "max_gap_tolerance_seconds", value: patch.maxGapToleranceSeconds })
  }
  if (patch.archivedAt !== undefined) {
    entries.push({ column: "archived_at", value: patch.archivedAt })
  }
  if (entries.length === 0) return getInitiative(schemaId)
  const setClause = entries.map(({ column }) => `${column} = ?`).join(", ")
  await mutate(
    `UPDATE initiatives SET ${setClause}, updated_at = ? WHERE schema_id = ?`,
    [...entries.map((e) => e.value), new Date().toISOString(), schemaId],
  )
  return getInitiative(schemaId)
}

/**
 * Borra una iniciativa y sus entregas (limpieza de test). Deliveries primero
 * (FK a initiatives), después el catálogo.
 *
 * PRE-IMAGE: the schema's existing partitions are read BEFORE the raw DELETE
 * so the aggregate rows for them are recomputed afterwards — being empty now,
 * recompute removes them (no stale aggregate rows survive a delete).
 */
export async function deleteInitiative(schemaId: string): Promise<void> {
  const partitions = await query<{ art_date: string }>(
    "SELECT DISTINCT art_date FROM initiative_deliveries WHERE schema_id = ?",
    [schemaId],
  )
  await mutate("DELETE FROM initiative_deliveries WHERE schema_id = ?", [schemaId])
  await mutate("DELETE FROM initiatives WHERE schema_id = ?", [schemaId])
  await recomputeDeliveryDaily(schemaId, partitions.map((row) => row.art_date))
}

/**
 * Recomputes the `initiative_delivery_daily` partitions of ONE schema for the
 * given art dates — the single write-path maintenance primitive.
 *
 * RE-APPLIES the winner fold over each partition's RAW rows (`foldDeliveryDaily`
 * over `initiative_deliveries`): never an incremental arithmetic delta, so an
 * `attempt_number > 1` insert cannot silently diverge the stored counts.
 *
 * One atomic `batch` per call: DELETE the affected partitions, then INSERT the
 * freshly folded rows, so a concurrent reader never sees a half-built
 * partition. Partitions with no remaining raw rows end up deleted (the DELETE
 * runs, the INSERT inserts nothing).
 */
export async function recomputeDeliveryDaily(
  schemaId: string,
  artDates: Array<string | null | undefined>,
): Promise<void> {
  const dates = [...new Set(artDates.filter((date): date is string => typeof date === "string" && date.length > 0))]
  if (dates.length === 0) return

  const placeholders = dates.map(() => "?").join(", ")
  const raw = await query<DeliveryDailyRawRow>(
    `SELECT art_date, schema_id, rpc_username, task_id, rpc_full_name,
            submitted_at, duration_seconds, attempt_number
     FROM initiative_deliveries
     WHERE schema_id = ? AND art_date IN (${placeholders})
     ORDER BY submitted_at`,
    [schemaId, ...dates],
  )
  const aggregates = foldDeliveryDaily(raw)
  // Agregado diario de bache (084, rework-baches T6.3): misma carga de filas
  // crudas, un fold más — el render de métricas nunca agrega al vuelo. Sin
  // busy/meetings: la mantención monta la carga de raw existente.
  const gapStats = foldDeliveryGapStats(raw)
  // Exceso de plataforma (082, rework-baches F6.5): MISMA carga de filas crudas
  // y MISMO motor puro que planilla; el bucket se ancla a la persona matcheada
  // (`person:<id>`). Best-effort: un fallo del matching NUNCA rompe el agregado
  // (el overview calcula el exceso en vivo igual).
  const excessStatements = await buildSupabaseExcessStatements(schemaId, raw, dates)

  const statements: InStatement[] = [
    {
      sql: `DELETE FROM initiative_delivery_daily WHERE schema_id = ? AND art_date IN (${placeholders})`,
      args: [schemaId, ...dates],
    },
    ...aggregates.map((row) => ({
      sql: `INSERT INTO initiative_delivery_daily
              (art_date, schema_id, rpc_username, done_count, retry_count,
               sum_duration, rpc_full_name, last_submitted_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      args: [
        row.art_date,
        row.schema_id,
        row.rpc_username,
        row.done_count,
        row.retry_count,
        row.sum_duration,
        row.rpc_full_name,
        row.last_submitted_at,
      ],
    })),
    {
      sql: `DELETE FROM initiative_daily_gap_stats WHERE schema_id = ? AND art_date IN (${placeholders})`,
      args: [schemaId, ...dates],
    },
    ...gapStats.map((row) => ({
      sql: `INSERT INTO initiative_daily_gap_stats
              (art_date, schema_id, rpc_username, bache_seconds, bache_count, computed_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [
        row.art_date,
        row.schema_id,
        row.rpc_username,
        row.bache_seconds,
        row.bache_count,
        new Date().toISOString(),
      ],
    })),
    ...excessStatements,
  ]
  const client = await getDb()
  await client.batch(statements, "write")
}

/**
 * Statements de los buckets de exceso de plataforma de UN schema+fechas
 * (rework-baches F6.5): resuelve `rpc_username → personId` con el MISMO bulk
 * que el read path y delega el fold al dominio puro. Sin match no hay bucket
 * (el overview lo calcula en vivo de todas formas). Best-effort: devuelve []
 * ante cualquier error de matching, nunca rompe el agregado.
 */
async function buildSupabaseExcessStatements(
  schemaId: string,
  raw: DeliveryDailyRawRow[],
  dates: readonly string[],
): Promise<InStatement[]> {
  if (raw.length === 0) return []
  try {
    const usernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
    for (const row of raw) {
      const key = row.rpc_username.trim().toLowerCase()
      if (!usernames.has(key)) {
        usernames.set(key, { rpcUsername: row.rpc_username, rpcFullName: row.rpc_full_name })
      }
    }
    // Tolerancia propia de la iniciativa (085): el writer persiste los buckets
    // con la misma base que leen el overview/diálogo/justify de ese schema.
    const [matches, toleranceSeconds] = await Promise.all([
      preloadRpcMatches([...usernames.values()]),
      getInitiativeToleranceSeconds(schemaId),
    ])
    const buckets = foldDeliveryExcessBuckets(
      raw,
      (normalizedUsername) => matches.get(normalizedUsername)?.personId ?? null,
      toleranceSeconds,
    )
    return gapExcessBucketStatements(
      `supabase:${schemaId}`,
      dates,
      buckets.map((bucket) => ({
        scopeKey: bucket.scope_key,
        taskId: bucket.task_id,
        bucketDate: bucket.art_date,
        period: bucket.period,
        excessSeconds: bucket.excess_seconds,
        capSeconds: EXCESS_CAP_SEC,
      })),
    )
  } catch (error) {
    console.warn(
      `[initiatives] ${schemaId}: buckets de exceso no mantenidos:`,
      error instanceof Error ? error.message : error,
    )
    return []
  }
}
