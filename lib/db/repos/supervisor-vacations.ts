/**
 * Supervisor vacation requests repository (migration 047).
 *
 * Dominio APARTE del de los miembros (decisión con el usuario): las vacaciones
 * de supervisores NO bloquean a los miembros ni son bloqueadas por ellos — la
 * colisión de célula corre SOLO entre vacaciones de supervisores. Aprobación
 * SOLO PM (sin columna de supervisor: el estado vive en UNA columna con
 * pending | approved | cancelled; no hay rechazo — política vigente).
 *
 * Modelo MULTI-BLOQUE igual que el de miembros: la request guarda 1..max_blocks
 * bloques de 7 días en la tabla hija vacation_supervisor_blocks. Sin columnas
 * envolventes (start/end) por decisión de schema: el orden de listado corre por
 * created_at.
 *
 * Race condition (misma semántica VR-5): el INSERT es condicional — UN
 * statement atómico `INSERT ... SELECT ... WHERE NOT EXISTS` sobre TODOS los
 * bloques del pedido, dentro del mutex en-memoria (promise queue) del proceso
 * + retry BUSY acotado (nunca transaction(): conexión huérfana en libsql).
 * Los pedidos cancelados (status = 'cancelled') quedan FUERA del bloqueo
 * (liberan las semanas, igual que cancelled_at en el dominio de miembros).
 *
 * Conflicto propio vs ajeno (fix doble submit): cuando el conditional write
 * pierde, un SELECT autocommit posterior decide si el solapamiento es con un
 * pedido del MISMO supervisor → VacationOwnConflictError, o de OTRO supervisor
 * (de CUALQUIER célula — la supercélula de supervisores es GLOBAL) →
 * VacationConflictError (clases reutilizadas de ./vacations).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne } from "../query"
import type { InValue } from "@libsql/client"
import type {
  SupervisorVacationConfigRow,
  SupervisorVacationRequestRow,
  SupervisorVacationStatus,
} from "../schema"
import { VacationConflictError, VacationOwnConflictError } from "./vacations"

// Re-export para el service (los errores viven en el repo de miembros).
export { VacationConflictError, VacationOwnConflictError }

// ---------------------------------------------------------------------------
// Escritura con retry BUSY + mutex en-memoria (espejo del repo de miembros;
// cola propia porque los dominios viven en tablas distintas)
// ---------------------------------------------------------------------------
const BUSY_MAX_RETRIES = 6
const BUSY_BASE_DELAY_MS = 20

function isBusyError(error: unknown): boolean {
  return error instanceof Error && error.message.includes("database is locked")
}

function busyDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, BUSY_BASE_DELAY_MS * (attempt + 1)))
}

/** Ejecuta un statement de escritura con retry acotado por SQLITE_BUSY. */
async function mutateWithBusyRetry(sql: string, args: InValue[] = []): Promise<number> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await mutate(sql, args)
    } catch (error) {
      if (isBusyError(error) && attempt < BUSY_MAX_RETRIES) {
        await busyDelay(attempt)
        continue
      }
      throw error
    }
  }
}

/** Mutex en-memoria (promise queue) que serializa los writes del proceso. */
let writeQueue: Promise<void> = Promise.resolve()

function withWriteMutex<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn)
  writeQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

// ---------------------------------------------------------------------------
// Tipos
// ---------------------------------------------------------------------------

export type SupervisorVacationBlock = {
  startDate: string
  endDate: string
  /**
   * Último día que el bloque BLOQUEA a la célula de supervisores (misma
   * salvedad del corrimiento por feriado que en el dominio de miembros).
   * Ausente → bloquea hasta endDate (backfill conservador / tests).
   */
  exclEnd?: string
}

export type SupervisorVacationRequest = {
  id: string
  userId: string
  celula: string
  /** Sin rechazo (política vigente): pending | approved | cancelled. */
  status: SupervisorVacationStatus
  cancelledAt: string | null
  createdAt: string
  updatedAt: string
  blocks: SupervisorVacationBlock[]
}

export type NewSupervisorVacationRequest = {
  userId: string
  celula: string
  blocks: SupervisorVacationBlock[]
  /**
   * Estado de alta: 'pending' para supervisores (los valida la PM);
   * 'approved' para la PM, que no tiene quién la valide (decisión con el
   * usuario: el único resultado no aprobado es cancelar).
   */
  status?: "pending" | "approved"
}

export type SupervisorVacationConfig = {
  userId: string
  maxBlocks: number
  updatedBy: string
  updatedAt: string
}

type JoinedSupervisorRow = SupervisorVacationRequestRow & {
  block_start: string | null
  block_end: string | null
  block_excl_end: string | null
}

function toSupervisorRequestHeader(row: SupervisorVacationRequestRow): SupervisorVacationRequest {
  return {
    id: row.id,
    userId: row.user_id,
    celula: row.celula,
    status: row.status,
    cancelledAt: row.cancelled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    blocks: [],
  }
}

/** Agrupa las filas JOIN (una por bloque) en pedidos con sus bloques. */
function rowsToSupervisorRequests(rows: JoinedSupervisorRow[]): SupervisorVacationRequest[] {
  const byId = new Map<string, SupervisorVacationRequest>()
  for (const row of rows) {
    let request = byId.get(row.id)
    if (!request) {
      request = toSupervisorRequestHeader(row)
      byId.set(row.id, request)
    }
    if (row.block_start && row.block_end) {
      request.blocks.push({
        startDate: row.block_start,
        endDate: row.block_end,
        exclEnd: row.block_excl_end ?? undefined,
      })
    }
  }
  for (const request of byId.values()) {
    request.blocks.sort((a, b) => a.startDate.localeCompare(b.startDate))
  }
  return [...byId.values()]
}

const SELECT_SUPERVISOR_JOINED = `
  SELECT r.*, b.start_date AS block_start, b.end_date AS block_end, b.excl_end AS block_excl_end
  FROM vacation_supervisor_requests r
  LEFT JOIN vacation_supervisor_blocks b ON b.request_id = r.id`

/**
 * Predicado OR de solapamiento para TODOS los bloques nuevos. El día de
 * bloqueo es SIEMPRE el excl_end — tanto el del bloque existente (corrimiento
 * por feriado no bloquea los días prestados) como el del bloque NUEVO
 * (salvedad espejo) — COALESCE para filas sin backfill. Misma semántica que
 * el overlapPredicate del repo de miembros (fix de la salvedad).
 */
function overlapPredicate(blocks: SupervisorVacationBlock[], alias = "b"): { sql: string; args: string[] } {
  const clauses = blocks.map(
    () => `(${alias}.start_date <= ? AND COALESCE(${alias}.excl_end, ${alias}.end_date) >= ?)`,
  )
  return {
    sql: `(${clauses.join(" OR ")})`,
    args: blocks.flatMap((block) => [block.exclEnd ?? block.endDate, block.startDate]),
  }
}

/**
 * Inserta una solicitud SOLO si ningún día de NINGÚN bloque solapa una
 * solicitud ACTIVA (status != 'cancelled') de CUALQUIER supervisor (dominio
 * GLOBAL: los supervisores se bloquean entre sí sin importar la célula —
 * "supercélula de supervisores", decisión con el usuario). Devuelve la fila
 * insertada o lanza VacationOwnConflictError / VacationConflictError
 * (rowsAffected === 0 → perdió la carrera).
 *
 * `input.status` define el alta: 'pending' (supervisor, lo aprueba la PM) o
 * 'approved' (la propia PM, sin validación).
 */
export async function insertSupervisorVacationRequest(input: NewSupervisorVacationRequest): Promise<SupervisorVacationRequest> {
  const id = randomUUID()
  const now = new Date().toISOString()
  const status = input.status ?? "pending"
  const overlap = overlapPredicate(input.blocks)

  // Un statement atómico (autocommit) dentro del mutex: serializa el write
  // contra otros INSERT/UPDATE del proceso y conserva la semántica de VR-5.
  const inserted = await withWriteMutex(async () => {
    const affected = await mutateWithBusyRetry(
      `INSERT INTO vacation_supervisor_requests
        (id, user_id, celula, status, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM vacation_supervisor_blocks b
         JOIN vacation_supervisor_requests r ON r.id = b.request_id
         WHERE r.status != 'cancelled'
           AND ${overlap.sql}
       )`,
      [id, input.userId, input.celula, status, now, now, ...overlap.args],
    )
    if (Number(affected) === 0) return false

    for (const block of input.blocks) {
      await mutateWithBusyRetry(
        "INSERT INTO vacation_supervisor_blocks (request_id, start_date, end_date, excl_end) VALUES (?, ?, ?, ?)",
        [id, block.startDate, block.endDate, block.exclEnd ?? block.endDate],
      )
    }
    return true
  })

  if (!inserted) {
    // Diagnóstico propio vs ajeno: SELECT autocommit fuera del mutex (es lectura).
    throw await diagnoseInsertConflict(input)
  }

  const rows = await query<JoinedSupervisorRow>(`${SELECT_SUPERVISOR_JOINED} WHERE r.id = ?`, [id])
  return rowsToSupervisorRequests(rows)[0]
}

/** Diagnóstico: el solapamiento es con un pedido del MISMO supervisor o de otro. */
async function diagnoseInsertConflict(input: NewSupervisorVacationRequest): Promise<Error> {
  const overlap = overlapPredicate(input.blocks)
  const rows = await query<{ user_id: string }>(
    `SELECT r.user_id
     FROM vacation_supervisor_blocks b
     JOIN vacation_supervisor_requests r ON r.id = b.request_id
     WHERE r.status != 'cancelled' AND ${overlap.sql}
     LIMIT 1`,
    [...overlap.args],
  )
  return rows.length > 0 && rows[0].user_id === input.userId
    ? new VacationOwnConflictError()
    : new VacationConflictError()
}

/**
 * Transición de estado (la DB es el árbitro de la máquina de estados):
 *  - → approved: SOLO desde pending (la aprobación de un pedido ya decidido
 *    es no-op del service; aprobar un cancelado es imposible: el WHERE no
 *    matchea y devuelve undefined).
 *  - → cancelled: desde pending O approved (la PM puede cancelar un pedido ya
 *    aprobado — decisión con el usuario); la cancelación idempotente la
 *    maneja el service antes de llamar.
 */
export async function setSupervisorVacationStatus(
  requestId: string,
  status: SupervisorVacationStatus,
): Promise<SupervisorVacationRequest | undefined> {
  const now = new Date().toISOString()
  const changes = await mutateWithBusyRetry(
    status === "approved"
      ? "UPDATE vacation_supervisor_requests SET status = 'approved', updated_at = ? WHERE id = ? AND status = 'pending'"
      : "UPDATE vacation_supervisor_requests SET status = 'cancelled', cancelled_at = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'approved')",
    status === "approved" ? [now, requestId] : [now, now, requestId],
  )
  if (Number(changes) === 0) return undefined
  const rows = await query<JoinedSupervisorRow>(`${SELECT_SUPERVISOR_JOINED} WHERE r.id = ?`, [requestId])
  return rowsToSupervisorRequests(rows)[0]
}

export async function getSupervisorVacationRequest(requestId: string): Promise<SupervisorVacationRequest | undefined> {
  const rows = await query<JoinedSupervisorRow>(`${SELECT_SUPERVISOR_JOINED} WHERE r.id = ?`, [requestId])
  return rowsToSupervisorRequests(rows)[0]
}

/** Solicitudes de supervisores de una célula (activas y canceladas), por creación. */
export async function listSupervisorVacationsByCelula(celula: string): Promise<SupervisorVacationRequest[]> {
  const rows = await query<JoinedSupervisorRow>(
    `${SELECT_SUPERVISOR_JOINED} WHERE r.celula = ? ORDER BY r.created_at ASC, r.id ASC`,
    [celula],
  )
  return rowsToSupervisorRequests(rows)
}

/**
 * TODAS las solicitudes de supervisores, de CUALQUIER célula (supercélula
 * global: los supervisores se ven y se bloquean entre sí sin importar su
 * célula). Orden por creación, mismo shape que el listado por célula.
 */
export async function listAllSupervisorVacations(): Promise<SupervisorVacationRequest[]> {
  const rows = await query<JoinedSupervisorRow>(
    `${SELECT_SUPERVISOR_JOINED} ORDER BY r.created_at ASC, r.id ASC`,
  )
  return rowsToSupervisorRequests(rows)
}

/** Solicitudes de UN supervisor (las propias, para su vista /vacations). */
export async function listSupervisorVacationsByUser(userId: string): Promise<SupervisorVacationRequest[]> {
  const rows = await query<JoinedSupervisorRow>(
    `${SELECT_SUPERVISOR_JOINED} WHERE r.user_id = ? ORDER BY r.created_at DESC, r.id DESC`,
    [userId],
  )
  return rowsToSupervisorRequests(rows)
}

// ---------------------------------------------------------------------------
// Config (max_blocks por supervisor — 2 default, 3 a elección de la PM)
// ---------------------------------------------------------------------------

function toSupervisorConfig(row: SupervisorVacationConfigRow): SupervisorVacationConfig {
  return {
    userId: row.user_id,
    maxBlocks: row.max_blocks,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
  }
}

/** Config del supervisor con default (fila ausente → default de la migración). */
export async function getSupervisorVacationConfig(userId: string): Promise<SupervisorVacationConfig> {
  const row = await queryOne<SupervisorVacationConfigRow>(
    "SELECT * FROM vacation_supervisor_config WHERE user_id = ?",
    [userId],
  )
  if (!row) {
    return { userId, maxBlocks: 2, updatedBy: "", updatedAt: "" }
  }
  return toSupervisorConfig(row)
}

export async function upsertSupervisorVacationConfig(
  userId: string,
  input: { maxBlocks: number; updatedBy: string },
): Promise<SupervisorVacationConfig> {
  const now = new Date().toISOString()
  await mutate(
    `INSERT INTO vacation_supervisor_config (user_id, max_blocks, updated_by, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (user_id) DO UPDATE SET
       max_blocks = excluded.max_blocks,
       updated_by = excluded.updated_by,
       updated_at = excluded.updated_at`,
    [userId, input.maxBlocks, input.updatedBy, now],
  )
  const row = await queryOne<SupervisorVacationConfigRow>(
    "SELECT * FROM vacation_supervisor_config WHERE user_id = ?",
    [userId],
  )
  if (!row) throw new Error(`Supervisor vacation config ${userId} could not be read after upsert.`)
  return toSupervisorConfig(row)
}