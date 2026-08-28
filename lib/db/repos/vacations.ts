/**
 * Vacation requests repository (migrations 039 + 042).
 *
 * Modelo MULTI-BLOQUE: un pedido tiene 1..max_blocks bloques de 7 días
 * (tabla hija vacation_blocks), consecutivos o salteados. La request guarda
 * start_date/end_date como ENVOLVENTE (min/max) para ordenar y mostrar.
 *
 * Race condition de célula (VR-5): el INSERT es condicional — UN statement
 * atómico `INSERT ... SELECT ... WHERE NOT EXISTS` sobre TODOS los bloques
 * del pedido (autocommit, SIN transaction). SQLite serializa los writers: si
 * dos miembros de la misma célula insertan bloques que se solapan al mismo
 * tiempo, gana el primer statement y el segundo ve rowsAffected === 0. El
 * pre-check del service es solo UX; la DB es el árbitro final.
 *
 * Descubrimiento libsql: `client.transaction("write")` que FALLA con
 * SQLITE_BUSY deja una CONEXIÓN HUÉRFANA con lock persistente sobre el
 * archivo (solo la libera el GC → timing inestable). Por eso NO se usa
 * transaction(): los writes van por statements autocommit (mutate) con retry
 * BUSY acotado, y un mutex en-memoria (promise queue) serializa los writes
 * del proceso para que el NOT EXISTS de dos INSERTs concurrentes no evalúe
 * antes de que el otro escriba (el retry BUSY queda como safety net
 * multi-proceso).
 *
 * Conflicto propio vs ajeno (fix doble submit): cuando el conditional write
 * pierde, un SELECT autocommit posterior (fuera del mutex, es lectura)
 * decide si el solapamiento es con un pedido del MISMO member →
 * VacationOwnConflictError, o de OTRO member de la célula →
 * VacationConflictError.
 *
 * Los pedidos cancelados (cancelled_at IS NOT NULL) quedan FUERA del bloqueo
 * de célula (D10).
 */
import { randomUUID } from "node:crypto"

import { mutate, query } from "../query"
import type { InValue } from "@libsql/client"
import type { VacationRequestRow, VacationStatus } from "../schema"
import { vacationStatus, type VacationDerivedStatus } from "@/lib/domain/vacations"

/** Conflicto de solapamiento de célula — gana el primer INSERT (VR-5). */
export class VacationConflictError extends Error {
  constructor() {
    super("Alguien de tu célula ya tiene vacaciones en ese período.")
    this.name = "VacationConflictError"
  }
}

/**
 * Conflicto con el PEDIDO PROPIO (doble submit / edición contra sí mismo): el
 * conditional write perdió contra UN pedido activo del MISMO member.
 */
export class VacationOwnConflictError extends Error {
  constructor() {
    super("Ya tenés un pedido pendiente de vacaciones en ese período.")
    this.name = "VacationOwnConflictError"
  }
}

// ---------------------------------------------------------------------------
// Escritura con retry BUSY + mutex en-memoria (sin transaction())
// ---------------------------------------------------------------------------
// libsql NO configura busy_timeout por defecto: dos writers simultáneos hacen
// que el segundo falle con "database is locked". El retry acotado aplica al
// statement (mutate), nunca a un transaction que pueda dejar conexión huérfana.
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

/**
 * Mutex en-memoria (promise queue) que serializa los writes del proceso: con
 * statements autocommit en paralelo, el NOT EXISTS de dos INSERTs concurrentes
 * puede evaluar ANTES de que el otro escriba → ambos insertan. El retry BUSY
 * queda como safety net multi-proceso.
 */
let writeQueue: Promise<void> = Promise.resolve()

function withWriteMutex<T>(fn: () => Promise<T>): Promise<T> {
  const result = writeQueue.then(fn, fn)
  writeQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export type VacationBlock = {
  startDate: string
  endDate: string
  /**
   * Último día que el bloque BLOQUEA a la célula (043). Un bloque corrido por
   * feriado no bloquea los días "prestados" al final (regla del usuario).
   * Ausente → bloquea hasta endDate (backfill conservador / tests).
   */
  exclEnd?: string
}

/** Día efectivo de bloqueo de célula de un bloque. */
function blockExclEnd(block: VacationBlock): string {
  return block.exclEnd ?? block.endDate
}

export type VacationRequest = {
  id: string
  userId: string
  memberId: string
  celula: string
  /** Envolvente del pedido: min start de los bloques (para ordenar/mostrar). */
  startDate: string
  /** Envolvente del pedido: max end de los bloques. */
  endDate: string
  blocks: VacationBlock[]
  statusSupervisor: VacationStatus
  statusPm: VacationStatus
  rejectionReason: string | null
  cancelledAt: string | null
  createdAt: string
  updatedAt: string
  /** Nombre del miembro (LEFT JOIN members) — null si fue eliminado. */
  memberName: string | null
  /** Estado derivado (D3): cancelled → rejected → approved → pending. */
  status: VacationDerivedStatus
}

export type NewVacationRequest = {
  userId: string
  memberId: string
  celula: string
  blocks: VacationBlock[]
}

type JoinedBlockRow = VacationRequestRow & {
  member_name: string | null
  block_start: string | null
  block_end: string | null
  block_excl_end: string | null
}

function toVacationRequestHeader(row: VacationRequestRow & { member_name: string | null }): VacationRequest {
  return {
    id: row.id,
    userId: row.user_id,
    memberId: row.member_id,
    celula: row.celula,
    startDate: row.start_date,
    endDate: row.end_date,
    blocks: [],
    statusSupervisor: row.status_supervisor,
    statusPm: row.status_pm,
    rejectionReason: row.rejection_reason,
    cancelledAt: row.cancelled_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    memberName: row.member_name,
    status: vacationStatus({
      statusSupervisor: row.status_supervisor,
      statusPm: row.status_pm,
      cancelledAt: row.cancelled_at,
    }),
  }
}

/** Agrupa las filas JOIN (una por bloque) en pedidos con sus bloques. */
function rowsToVacationRequests(rows: JoinedBlockRow[]): VacationRequest[] {
  const byId = new Map<string, VacationRequest>()
  for (const row of rows) {
    let request = byId.get(row.id)
    if (!request) {
      request = toVacationRequestHeader(row)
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

const SELECT_JOINED = `
  SELECT v.*, m.name AS member_name, b.start_date AS block_start, b.end_date AS block_end, b.excl_end AS block_excl_end
  FROM vacation_requests v
  LEFT JOIN members m ON m.id = v.member_id
  LEFT JOIN vacation_blocks b ON b.request_id = v.id`

/** Predicado OR de solapamiento para TODOS los bloques nuevos. El día de
 *  bloqueo es SIEMPRE el excl_end — tanto el del bloque existente (corrimiento
 *  por feriado no bloquea los días prestados) como el del bloque NUEVO
 *  (salvedad espejo: un bloque corrido por feriado no choca por sus días
 *  prestados) — COALESCE para filas sin backfill. */
function overlapPredicate(blocks: VacationBlock[], alias = "b"): { sql: string; args: string[] } {
  const clauses = blocks.map(
    () => `(${alias}.start_date <= ? AND COALESCE(${alias}.excl_end, ${alias}.end_date) >= ?)`,
  )
  return {
    sql: `(${clauses.join(" OR ")})`,
    args: blocks.flatMap((block) => [block.exclEnd ?? block.endDate, block.startDate]),
  }
}

/** Envolvente del pedido: min start / max end de los bloques. */
function envelope(blocks: VacationBlock[]): { startDate: string; endDate: string } {
  return {
    startDate: blocks.reduce((min, block) => (block.startDate < min ? block.startDate : min), blocks[0].startDate),
    endDate: blocks.reduce((max, block) => (block.endDate > max ? block.endDate : max), blocks[0].endDate),
  }
}

/**
 * Inserta una solicitud SOLO si ningún día de NINGÚN bloque solapa una
 * solicitud activa (no cancelada) de la misma célula. Devuelve la fila
 * insertada o lanza VacationOwnConflictError/VacationConflictError
 * (rowsAffected === 0 → perdió la carrera).
 */
export async function insertVacationRequest(input: NewVacationRequest): Promise<VacationRequest> {
  const id = randomUUID()
  const now = new Date().toISOString()
  const { startDate, endDate } = envelope(input.blocks)
  const overlap = overlapPredicate(input.blocks)

  // Un statement atómico (autocommit) dentro del mutex: serializa el write
  // contra otros INSERT/UPDATE del proceso y conserva la semántica de VR-5.
  const inserted = await withWriteMutex(async () => {
    const affected = await mutateWithBusyRetry(
      `INSERT INTO vacation_requests
        (id, user_id, member_id, celula, start_date, end_date, blocks,
         status_supervisor, status_pm, created_at, updated_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM vacation_blocks b
         JOIN vacation_requests v ON v.id = b.request_id
         WHERE v.celula = ? AND v.cancelled_at IS NULL
           AND ${overlap.sql}
       )`,
      [
        id,
        input.userId,
        input.memberId,
        input.celula,
        startDate,
        endDate,
        input.blocks.length,
        now,
        now,
        input.celula,
        ...overlap.args,
      ],
    )
    if (Number(affected) === 0) return false

    for (const block of input.blocks) {
      await mutateWithBusyRetry(
        "INSERT INTO vacation_blocks (request_id, start_date, end_date, excl_end) VALUES (?, ?, ?, ?)",
        [id, block.startDate, block.endDate, blockExclEnd(block)],
      )
    }
    return true
  })

  if (!inserted) {
    // Diagnóstico own vs ajeno: SELECT autocommit fuera del mutex (es lectura).
    throw await diagnoseInsertConflict(input)
  }

  const rows = await query<JoinedBlockRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return rowsToVacationRequests(rows)[0]
}

/** Diagnóstico: el solapamiento es con un pedido del MISMO member o de otro. */
async function diagnoseInsertConflict(input: NewVacationRequest): Promise<Error> {
  const overlap = overlapPredicate(input.blocks)
  const rows = await query<{ member_id: string }>(
    `SELECT v.member_id
     FROM vacation_blocks b
     JOIN vacation_requests v ON v.id = b.request_id
     WHERE v.celula = ? AND v.cancelled_at IS NULL AND ${overlap.sql}
     LIMIT 1`,
    [input.celula, ...overlap.args],
  )
  return rows.length > 0 && rows[0].member_id === input.memberId
    ? new VacationOwnConflictError()
    : new VacationConflictError()
}

/**
 * Edición post-aprobación (D10): reemplaza los bloques y resetea AMBAS
 * aprobaciones a pending (re-aprobación) SOLO si ningún bloque nuevo solapa
 * otra solicitud activa de la célula. rowsAffected === 0 → conflicto
 * (propio o ajeno según el diagnóstico).
 */
export async function updateVacationRequestBlocks(
  id: string,
  input: { blocks: VacationBlock[]; celula: string },
): Promise<VacationRequest> {
  const now = new Date().toISOString()
  const { startDate, endDate } = envelope(input.blocks)
  const overlap = overlapPredicate(input.blocks)

  const updated = await withWriteMutex(async () => {
    const affected = await mutateWithBusyRetry(
      `UPDATE vacation_requests
        SET start_date = ?, end_date = ?, blocks = ?,
            status_supervisor = 'pending', status_pm = 'pending',
            rejection_reason = NULL, updated_at = ?
        WHERE id = ? AND cancelled_at IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM vacation_blocks b
            JOIN vacation_requests v ON v.id = b.request_id
            WHERE v.id <> ? AND v.celula = ? AND v.cancelled_at IS NULL
              AND ${overlap.sql}
          )`,
      [
        startDate,
        endDate,
        input.blocks.length,
        now,
        id,
        id,
        input.celula,
        ...overlap.args,
      ],
    )
    if (Number(affected) === 0) return false

    await mutateWithBusyRetry("DELETE FROM vacation_blocks WHERE request_id = ?", [id])
    for (const block of input.blocks) {
      await mutateWithBusyRetry(
        "INSERT INTO vacation_blocks (request_id, start_date, end_date, excl_end) VALUES (?, ?, ?, ?)",
        [id, block.startDate, block.endDate, blockExclEnd(block)],
      )
    }
    return true
  })

  if (!updated) {
    throw await diagnoseUpdateConflict(id, input.celula, input.blocks)
  }

  const rows = await query<JoinedBlockRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return rowsToVacationRequests(rows)[0]
}

/** Diagnóstico de la edición: no encontrado / cancelado / conflicto propio vs ajeno. */
async function diagnoseUpdateConflict(id: string, celula: string, blocks: VacationBlock[]): Promise<Error> {
  const request = await getVacationRequest(id)
  if (!request) throw new Error("Solicitud no encontrada.")
  if (request.cancelledAt) throw new Error("El pedido fue cancelado.")

  const overlap = overlapPredicate(blocks)
  const rows = await query<{ member_id: string }>(
    `SELECT v.member_id
     FROM vacation_blocks b
     JOIN vacation_requests v ON v.id = b.request_id
     WHERE v.id <> ? AND v.celula = ? AND v.cancelled_at IS NULL AND ${overlap.sql}
     LIMIT 1`,
    [id, celula, ...overlap.args],
  )
  return rows.length > 0 && rows[0].member_id === request.memberId
    ? new VacationOwnConflictError()
    : new VacationConflictError()
}

export async function cancelVacationRequest(id: string): Promise<VacationRequest | undefined> {
  const now = new Date().toISOString()
  const changes = await mutate(
    "UPDATE vacation_requests SET cancelled_at = ?, updated_at = ? WHERE id = ? AND cancelled_at IS NULL",
    [now, now, id],
  )
  if (changes === 0) return undefined
  const rows = await query<JoinedBlockRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return rowsToVacationRequests(rows)[0]
}

export async function getVacationRequest(id: string): Promise<VacationRequest | undefined> {
  const rows = await query<JoinedBlockRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return rowsToVacationRequests(rows)[0]
}

/** Solicitudes de una célula (activas y canceladas), por envolvente. */
export async function listVacationsByCelula(celula: string): Promise<VacationRequest[]> {
  const rows = await query<JoinedBlockRow>(
    `${SELECT_JOINED} WHERE v.celula = ? ORDER BY v.start_date ASC, v.created_at ASC`,
    [celula],
  )
  return rowsToVacationRequests(rows)
}

/** Solicitudes de un member (las propias de la persona en esa célula). */
export async function listVacationsByMember(memberId: string): Promise<VacationRequest[]> {
  const rows = await query<JoinedBlockRow>(
    `${SELECT_JOINED} WHERE v.member_id = ? ORDER BY v.start_date DESC, v.created_at DESC`,
    [memberId],
  )
  return rowsToVacationRequests(rows)
}

/** Transición de una columna de aprobación (supervisor o PM). */
export async function setVacationApproval(
  id: string,
  column: "status_supervisor" | "status_pm",
  status: VacationStatus,
  rejectionReason: string | null,
): Promise<VacationRequest | undefined> {
  const now = new Date().toISOString()
  const changes = await mutate(
    `UPDATE vacation_requests SET ${column} = ?, rejection_reason = COALESCE(?, rejection_reason), updated_at = ?
     WHERE id = ? AND cancelled_at IS NULL`,
    [status, rejectionReason, now, id],
  )
  if (changes === 0) return undefined
  const rows = await query<JoinedBlockRow>(`${SELECT_JOINED} WHERE v.id = ?`, [id])
  return rowsToVacationRequests(rows)[0]
}