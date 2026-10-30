/**
 * Apercibimientos repository — registro disciplinario person-scoped.
 *
 * Vive aparte de `time_off` a propósito (feature `apercibimientos`): un
 * apercibimiento no es una ausencia, no bloquea tareas y no descuenta nada.
 * La clave es `person_id` (people.id), así el registro sigue a la persona en
 * todas sus células y lo ven tanto el supervisor como el PM.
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
  }
}

export async function insertReprimand(input: NewReprimand): Promise<Reprimand> {
  const id = randomUUID()
  await mutate(
    "INSERT INTO reprimands (id, person_id, date, note, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    [id, input.personId, input.date, input.note, input.createdBy ?? null, new Date().toISOString()],
  )
  const row = await queryOne<ReprimandRowWithAuthor>(`${SELECT_REPRIMANDS} WHERE r.id = ?`, [id])
  if (!row) throw new Error(`Apercibimiento ${id} no se pudo leer después de insertar.`)
  return toReprimand(row)
}

/**
 * Apercibimientos de N personas, más recientes primero. Una sola lectura
 * batcheada (sin N+1) para las vistas dinámicas y el calendario.
 */
export async function listReprimandsByPersonIds(personIds: string[]): Promise<Reprimand[]> {
  const unique = [...new Set(personIds.filter(Boolean))]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => "?").join(",")
  const rows = await query<ReprimandRowWithAuthor>(
    `${SELECT_REPRIMANDS}
     WHERE r.person_id IN (${placeholders})
     ORDER BY r.date DESC, r.created_at DESC`,
    unique,
  )
  return rows.map(toReprimand)
}
