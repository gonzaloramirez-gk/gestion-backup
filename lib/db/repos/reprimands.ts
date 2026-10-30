/**
 * Apercibimientos repository — registro disciplinario person-scoped.
 *
 * Vive aparte de `time_off` a propósito (feature `apercibimientos`): un
 * apercibimiento no es una ausencia, no bloquea tareas y no descuenta nada.
 * La clave es `person_id` (people.id), así el registro sigue a la persona en
 * todas sus células y lo ven tanto el supervisor como el PM.
 *
 * Baja lógica (migration 118): la fila nunca se borra; `deleted_at` la saca de
 * las listas y deja auditoría (`deleted_by`, `updated_at`).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { ReprimandRow } from "../schema"
import type { Reprimand } from "@/lib/domain"

export type NewReprimand = {
  /** GLOBAL person id (people.id). */
  personId: string
  /** ISO date (YYYY-MM-DD). Sin fecha de fin. */
  date: string
  note: string
  /** users.id de quien lo carga (supervisor o PM). */
  createdBy?: string
}

type ReprimandRowWithAuthor = ReprimandRow & { created_by_name: string | null }

const SELECT_REPRIMANDS = `SELECT r.*, u.username AS created_by_name
  FROM reprimands r
  LEFT JOIN users u ON u.id = r.created_by`

function toReprimand(row: ReprimandRowWithAuthor): Reprimand {
  return {
    id: row.id,
    personId: row.person_id,
    date: row.date,
    note: row.note,
    createdBy: row.created_by ?? undefined,
    createdByName: row.created_by_name ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at ?? row.created_at,
    deletedAt: row.deleted_at ?? undefined,
    deletedBy: row.deleted_by ?? undefined,
  }
}

export async function insertReprimand(input: NewReprimand): Promise<Reprimand> {
  const id = randomUUID()
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO reprimands (id, person_id, date, note, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [id, input.personId, input.date, input.note, input.createdBy ?? null, now, now],
  )
  const row = await queryOne<ReprimandRowWithAuthor>(`${SELECT_REPRIMANDS} WHERE r.id = ?`, [id])
  if (!row) throw new Error(`Apercibimiento ${id} no se pudo leer después de insertar.`)
  return toReprimand(row)
}

/**
 * Apercibimientos ACTIVOS de N personas, más recientes primero. Una sola
 * lectura batcheada (sin N+1) para las vistas dinámicas.
 */
export async function listReprimandsByPersonIds(personIds: string[]): Promise<Reprimand[]> {
  const unique = [...new Set(personIds.filter(Boolean))]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => "?").join(",")
  const rows = await query<ReprimandRowWithAuthor>(
    `${SELECT_REPRIMANDS}
     WHERE r.person_id IN (${placeholders}) AND r.deleted_at IS NULL
     ORDER BY r.date DESC, r.created_at DESC`,
    unique,
  )
  return rows.map(toReprimand)
}

/** Registro activo por id (undefined si no existe o está dado de baja). */
export async function getActiveReprimandById(id: string): Promise<Reprimand | undefined> {
  const row = await queryOne<ReprimandRowWithAuthor>(
    `${SELECT_REPRIMANDS} WHERE r.id = ? AND r.deleted_at IS NULL`,
    [id],
  )
  return row ? toReprimand(row) : undefined
}

/**
 * Edita fecha y motivo de un registro activo. `created_at` no se toca y
 * `updated_at` pasa a `now`. Devuelve undefined si no existe o fue dado de baja.
 */
export async function updateReprimand(
  id: string,
  fields: { date: string; note: string },
): Promise<Reprimand | undefined> {
  const changes = await mutate(
    "UPDATE reprimands SET date = ?, note = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL",
    [fields.date, fields.note, new Date().toISOString(), id],
  )
  if (changes === 0) return undefined
  return getActiveReprimandById(id)
}

/** Baja lógica: marca `deleted_at`/`deleted_by`. False si ya estaba de baja. */
export async function softDeleteReprimand(id: string, deletedBy?: string): Promise<boolean> {
  const now = new Date().toISOString()
  const changes = await mutate(
    `UPDATE reprimands
     SET deleted_at = ?, deleted_by = ?, updated_at = ?
     WHERE id = ? AND deleted_at IS NULL`,
    [now, deletedBy ?? null, now, id],
  )
  return changes > 0
}
