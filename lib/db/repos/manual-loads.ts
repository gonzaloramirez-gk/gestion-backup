/**
 * Carga manual de tareas no trackeadas — repositorio (migración 113).
 *
 * Dos responsabilidades:
 *   1. Perfiles: qué iniciativas puede cargar cada persona. Tener fila ES el
 *      permiso de la sección.
 *   2. Cargas + outbox: la fila del día y su estado de sincronización con la
 *      hoja `Events`.
 *
 * Convenciones del repo: snake_case en la fila, camelCase en el dominio,
 * randomUUID para ids. El claim del outbox es el mismo primitivo que
 * `ingest-jobs`: SELECT + UPDATE condicional, y el `rowsAffected` decide la
 * propiedad (libsql es SQLite: no hay FOR UPDATE SKIP LOCKED).
 */
import { randomUUID } from "node:crypto"

import type { ManualLoadActivity, ManualLoadValues } from "../../domain/manual-loads"
import { mutate, query, queryOne } from "../query"

export type ManualLoadProfile = {
  id: string
  personId: string
  teamOwner: string
  bu: string
  track: string
  activity: ManualLoadActivity
  enabled: boolean
}

export type ManualLoadSyncStatus = "pending" | "syncing" | "sent" | "error"

export type ManualTaskLoad = {
  id: string
  personId: string
  clientEventId: string
  workDate: string
  teamOwner: string
  bu: string
  track: string
  activity: ManualLoadActivity
  quantity: number
  found: number | null
  notFound: number | null
  hardMatch: number | null
  softMatch: number | null
  noMatch: number | null
  createdAt: string
  updatedAt: string
  syncStatus: ManualLoadSyncStatus
  syncStartedAt: string | null
  syncAttempts: number
  sheetRow: number | null
  lastError: string | null
  syncedAt: string | null
}

type ProfileRow = {
  id: string
  person_id: string
  team_owner: string
  bu: string
  track: string
  activity: string
  enabled: number
}

type LoadRow = {
  id: string
  person_id: string
  client_event_id: string
  work_date: string
  team_owner: string
  bu: string
  track: string
  activity: string
  quantity: number
  found: number | null
  not_found: number | null
  hard_match: number | null
  soft_match: number | null
  no_match: number | null
  created_at: string
  updated_at: string
  sync_status: string
  sync_started_at: string | null
  sync_attempts: number
  sheet_row: number | null
  last_error: string | null
  synced_at: string | null
}

/** Reintentos antes de dar la fila por terminal (el drain corre cada 30s). */
export const MANUAL_LOAD_SYNC_MAX_ATTEMPTS = 5

/** Un `syncing` más viejo que esto es un worker muerto a mitad del push. */
export const MANUAL_LOAD_SYNC_STALE_MS = 5 * 60 * 1000

function toProfile(row: ProfileRow): ManualLoadProfile {
  return {
    id: row.id,
    personId: row.person_id,
    teamOwner: row.team_owner,
    bu: row.bu,
    track: row.track,
    activity: row.activity as ManualLoadActivity,
    enabled: Number(row.enabled) === 1,
  }
}

function toLoad(row: LoadRow): ManualTaskLoad {
  return {
    id: row.id,
    personId: row.person_id,
    clientEventId: row.client_event_id,
    workDate: row.work_date,
    teamOwner: row.team_owner,
    bu: row.bu,
    track: row.track,
    activity: row.activity as ManualLoadActivity,
    quantity: Number(row.quantity),
    found: row.found === null ? null : Number(row.found),
    notFound: row.not_found === null ? null : Number(row.not_found),
    hardMatch: row.hard_match === null ? null : Number(row.hard_match),
    softMatch: row.soft_match === null ? null : Number(row.soft_match),
    noMatch: row.no_match === null ? null : Number(row.no_match),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    syncStatus: row.sync_status as ManualLoadSyncStatus,
    syncStartedAt: row.sync_started_at,
    syncAttempts: Number(row.sync_attempts ?? 0),
    sheetRow: row.sheet_row === null ? null : Number(row.sheet_row),
    lastError: row.last_error,
    syncedAt: row.synced_at,
  }
}

/** Los seis campos numéricos en la forma que consume el builder de la hoja. */
export function valuesOf(load: ManualTaskLoad): ManualLoadValues {
  return {
    quantity: load.quantity,
    found: load.found,
    not_found: load.notFound,
    hard_match: load.hardMatch,
    soft_match: load.softMatch,
    no_match: load.noMatch,
  }
}

// ---------------------------------------------------------------------------
// Perfiles (permiso + config)
// ---------------------------------------------------------------------------

/** Iniciativas habilitadas de una persona (el sidebar y el form salen de acá). */
export async function listActiveProfiles(personId: string): Promise<ManualLoadProfile[]> {
  const rows = await query<ProfileRow>(
    `SELECT * FROM manual_load_profiles
     WHERE person_id = ? AND enabled = 1
     ORDER BY team_owner COLLATE NOCASE, bu COLLATE NOCASE, track COLLATE NOCASE, activity`,
    [personId],
  )
  return rows.map(toProfile)
}

/** TODOS los perfiles (incluye apagados) — reporte del seed, no UI. */
export async function listProfiles(personId: string): Promise<ManualLoadProfile[]> {
  const rows = await query<ProfileRow>(
    `SELECT * FROM manual_load_profiles
     WHERE person_id = ?
     ORDER BY bu COLLATE NOCASE, track COLLATE NOCASE, activity`,
    [personId],
  )
  return rows.map(toProfile)
}

/** ¿Puede ver la sección? Una sola query indexada (EXISTS, no COUNT). */
export async function hasActiveProfile(personId: string): Promise<boolean> {
  const row = await queryOne<{ ok: number }>(
    "SELECT 1 AS ok FROM manual_load_profiles WHERE person_id = ? AND enabled = 1 LIMIT 1",
    [personId],
  )
  return row !== undefined
}

/**
 * El perfil EXACTO que el usuario dice estar cargando. La server action lo
 * exige: sin esto, un cliente modificado podría cargar una iniciativa que no
 * le corresponde (o inventar un bu/team_owner).
 */
export async function findActiveProfile(
  personId: string,
  bu: string,
  track: string,
  activity: string,
): Promise<ManualLoadProfile | undefined> {
  const row = await queryOne<ProfileRow>(
    `SELECT * FROM manual_load_profiles
     WHERE person_id = ? AND bu = ? AND track = ? AND activity = ? AND enabled = 1
     LIMIT 1`,
    [personId, bu, track, activity],
  )
  return row ? toProfile(row) : undefined
}

/**
 * Alta/actualización idempotente de un perfil. La usa el script de seed: el
 * `team_owner` se pisa (es config, no historial) y `enabled` también, así
 * apagar una iniciativa es re-correr el seed con `enabled: false`.
 */
export async function upsertProfile(input: {
  personId: string
  teamOwner: string
  bu: string
  track: string
  activity: string
  /** default true. false = perfil existente pero sin acceso (sección oculta). */
  enabled?: boolean
}): Promise<void> {
  await mutate(
    `INSERT INTO manual_load_profiles (id, person_id, team_owner, bu, track, activity, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (person_id, bu, track, activity) DO UPDATE SET
       team_owner = excluded.team_owner,
       enabled = excluded.enabled`,
    [
      randomUUID(),
      input.personId,
      input.teamOwner,
      input.bu,
      input.track,
      input.activity,
      input.enabled === false ? 0 : 1,
      new Date().toISOString(),
    ],
  )
}

// ---------------------------------------------------------------------------
// Cargas del día
// ---------------------------------------------------------------------------

/** Cargas de una persona para un día ART (una por iniciativa). */
export async function listLoadsForDay(personId: string, workDate: string): Promise<ManualTaskLoad[]> {
  const rows = await query<LoadRow>(
    "SELECT * FROM manual_task_loads WHERE person_id = ? AND work_date = ? ORDER BY created_at ASC",
    [personId, workDate],
  )
  return rows.map(toLoad)
}

export async function getLoadById(id: string): Promise<ManualTaskLoad | undefined> {
  const row = await queryOne<LoadRow>("SELECT * FROM manual_task_loads WHERE id = ?", [id])
  return row ? toLoad(row) : undefined
}

/**
 * Alta o corrección del día. El UNIQUE (persona, fecha, bu, track, activity)
 * es la regla de negocio: un registro por iniciativa por día, y volver a
 * cargar ACTUALIZA.
 *
 * En el update NO se toca `client_event_id` (la hoja se reubica por ese UUID)
 * ni `created_at` (una corrección conserva el timestamp original del evento).
 * `sync_attempts` se resetea SOLO si estaba en error: una edición humana es
 * una razón nueva para reintentar; un loop de fallos no debe resetearse solo.
 */
export async function upsertLoad(input: {
  personId: string
  workDate: string
  teamOwner: string
  bu: string
  track: string
  activity: ManualLoadActivity
  values: ManualLoadValues
}): Promise<ManualTaskLoad> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO manual_task_loads (
       id, person_id, client_event_id, work_date, team_owner, bu, track, activity,
       quantity, found, not_found, hard_match, soft_match, no_match,
       created_at, updated_at, sync_status
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')
     ON CONFLICT (person_id, work_date, bu, track, activity) DO UPDATE SET
       team_owner = excluded.team_owner,
       quantity = excluded.quantity,
       found = excluded.found,
       not_found = excluded.not_found,
       hard_match = excluded.hard_match,
       soft_match = excluded.soft_match,
       no_match = excluded.no_match,
       updated_at = excluded.updated_at,
       sync_status = 'pending',
       sync_started_at = NULL,
       last_error = NULL,
       sync_attempts = CASE
         WHEN manual_task_loads.sync_status = 'error' THEN 0
         ELSE manual_task_loads.sync_attempts
       END`,
    [
      randomUUID(),
      input.personId,
      randomUUID(),
      input.workDate,
      input.teamOwner,
      input.bu,
      input.track,
      input.activity,
      input.values.quantity ?? 0,
      input.values.found,
      input.values.not_found,
      input.values.hard_match,
      input.values.soft_match,
      input.values.no_match,
      now,
      now,
    ],
  )

  const row = await queryOne<LoadRow>(
    `SELECT * FROM manual_task_loads
     WHERE person_id = ? AND work_date = ? AND bu = ? AND track = ? AND activity = ?`,
    [input.personId, input.workDate, input.bu, input.track, input.activity],
  )
  if (!row) throw new Error("No se pudo leer la carga recién guardada.")
  return toLoad(row)
}

// ---------------------------------------------------------------------------
// Outbox (drain del worker)
// ---------------------------------------------------------------------------

/**
 * Claim puntual de UNA carga (push inmediato desde la server action).
 *
 * Mismo primitivo atómico que el drain: el UPDATE condicional decide la
 * propiedad. Si el worker ya la tomó, devuelve undefined y NO se pushea dos
 * veces (la reubicación por UUID evitaría el duplicado, pero mejor no intentar).
 */
export async function claimLoadForSync(id: string): Promise<ManualTaskLoad | undefined> {
  const now = new Date().toISOString()
  const affected = await mutate(
    `UPDATE manual_task_loads
     SET sync_status = 'syncing', sync_started_at = ?, sync_attempts = sync_attempts + 1
     WHERE id = ? AND sync_status = 'pending'`,
    [now, id],
  ).catch(() => 0)
  if (affected === 0) return undefined

  const row = await queryOne<LoadRow>(
    "SELECT * FROM manual_task_loads WHERE id = ? AND sync_status = 'syncing'",
    [id],
  )
  return row ? toLoad(row) : undefined
}

/**
 * Pending más viejo, en orden de edición (una corrección se pushea antes).
 *
 * `excludedIds` es el mismo patrón que `claimNextIngestJobExcluding`: el drain
 * pasa las filas que YA intentó en este pase. Sin eso, una fila que falla
 * vuelve a `pending` en el acto y el loop la re-reclama en el mismo tick,
 * quemando los 5 reintentos en un segundo en vez de espaciarlos 30s.
 */
export async function claimNextPendingSync(
  excludedIds: readonly string[] = [],
): Promise<ManualTaskLoad | undefined> {
  const excluded = [...new Set(excludedIds)].filter((id) => id.length > 0)
  const exclusion = excluded.length > 0 ? `AND id NOT IN (${excluded.map(() => "?").join(", ")})` : ""
  const next = await queryOne<LoadRow>(
    `SELECT * FROM manual_task_loads
     WHERE sync_status = 'pending' ${exclusion}
     ORDER BY updated_at ASC LIMIT 1`,
    excluded,
  )
  if (!next) return undefined

  const nowIso = new Date().toISOString()
  const affected = await mutate(
    `UPDATE manual_task_loads
     SET sync_status = 'syncing', sync_started_at = ?, sync_attempts = sync_attempts + 1
     WHERE id = ? AND sync_status = 'pending'`,
    [nowIso, next.id],
  )
  if (affected === 0) return undefined

  const claimed = await queryOne<LoadRow>(
    "SELECT * FROM manual_task_loads WHERE id = ? AND sync_status = 'syncing'",
    [next.id],
  )
  return claimed ? toLoad(claimed) : undefined
}

/**
 * Push OK: guarda la fila real (para el update de una corrección).
 *
 * El UPDATE está GUARDADO por estado + `updated_at` del claim: si el usuario
 * guardó una corrección mientras el push estaba en vuelo, la fila ya no es la
 * misma (el upsert la dejó `pending` y cambió el timestamp) y NO se marca
 * enviada — la versión vieja quedó en la hoja y el drain empuja la nueva.
 * Sin este guard, la corrección se perdía: DB con v2, hoja con v1, estado sent.
 */
export async function markLoadSynced(id: string, sheetRow: number, expectedUpdatedAt: string): Promise<boolean> {
  const affected = await mutate(
    `UPDATE manual_task_loads
     SET sync_status = 'sent', synced_at = ?, sheet_row = ?, last_error = NULL, sync_started_at = NULL
     WHERE id = ? AND sync_status = 'syncing' AND updated_at = ?`,
    [new Date().toISOString(), sheetRow, id, expectedUpdatedAt],
  )
  return affected > 0
}

/**
 * Fallo transitorio → vuelve a pending hasta agotar el presupuesto; después
 * queda en `error` (terminal, se ve en el contador de ops y se destraba con
 * una edición del usuario).
 */
export async function markLoadSyncError(id: string, message: string): Promise<void> {
  const load = await getLoadById(id)
  if (!load) return
  const trimmed = message.slice(0, 500)
  if (load.syncAttempts >= MANUAL_LOAD_SYNC_MAX_ATTEMPTS) {
    await mutate(
      "UPDATE manual_task_loads SET sync_status = 'error', last_error = ?, sync_started_at = NULL WHERE id = ?",
      [`reintentos agotados (${load.syncAttempts}): ${trimmed}`, id],
    )
    return
  }
  await mutate(
    "UPDATE manual_task_loads SET sync_status = 'pending', last_error = ?, sync_started_at = NULL WHERE id = ?",
    [trimmed, id],
  )
}

/** Devuelve a pending los `syncing` huérfanos (worker muerto a mitad del push). */
export async function reclaimStaleSyncs(nowMs: number = Date.now()): Promise<number> {
  const cutoff = new Date(nowMs - MANUAL_LOAD_SYNC_STALE_MS).toISOString()
  return mutate(
    `UPDATE manual_task_loads
     SET sync_status = 'pending', sync_started_at = NULL
     WHERE sync_status = 'syncing' AND sync_started_at IS NOT NULL AND sync_started_at < ?`,
    [cutoff],
  ).catch(() => 0)
}

/** Cola viva para diagnóstico del worker (nunca lanza). */
export async function countPendingSyncs(): Promise<number> {
  try {
    const row = await queryOne<{ n: number }>(
      "SELECT COUNT(*) AS n FROM manual_task_loads WHERE sync_status IN ('pending','syncing')",
    )
    return Number(row?.n ?? 0)
  } catch {
    return 0
  }
}
