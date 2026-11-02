/**
 * Task-sheet repository — la importación de Google Sheets vinculada a
 * tareas: mapeo miembro ↔ usuario en la planilla, conteos diarios y
 * objetivos de hoja. Todo scoped por tenant (user_id en tasks/goals).
 */
import { randomUUID } from "node:crypto"

import { mutate, query, queryOne, bumpWriteVersion } from "../query"
import { withReadCache } from "../read-cache"
import { getDb } from "../connection"
import type { InStatement } from "@libsql/client"
import type { TaskDayStatRow, TaskGoalRow, TaskSheetMemberRow, TaskSheetRowRow } from "../schema"
import type {
  TaskDayStat,
  TaskGoal,
  TaskSheetMember,
  TaskSheetRow,
  TaskSheetRowSpan,
  TaskSheetRowSpanWithTask,
} from "@/lib/domain"

function toMember(row: TaskSheetMemberRow): TaskSheetMember {
  return { taskId: row.task_id, memberId: row.member_id, sheetUser: row.sheet_user }
}

function toStat(row: TaskDayStatRow): TaskDayStat {
  const stat: TaskDayStat = {
    taskId: row.task_id,
    memberId: row.member_id,
    date: row.date,
    result: row.result,
    count: row.count,
  }
  if (row.rows_with_elapsed > 0) {
    stat.avgElapsedSeconds = row.avg_elapsed_seconds ?? undefined
    stat.minElapsedSeconds = row.min_elapsed_seconds ?? undefined
    stat.maxElapsedSeconds = row.max_elapsed_seconds ?? undefined
    stat.rowsWithElapsed = row.rows_with_elapsed
  }
  // Gap fields solo cuando hay gaps; la COBERTURA siempre (la línea de
  // tiempo la necesita aunque gap_count sea 0 — trabajo continuo).
  if (row.gap_count > 0) {
    stat.totalGapSeconds = row.total_gap_seconds
    stat.maxGapSeconds = row.max_gap_seconds
    stat.gapCount = row.gap_count
  }
  if (row.coverage_start || row.coverage_end) {
    stat.coverageStart = row.coverage_start ?? undefined
    stat.coverageEnd = row.coverage_end ?? undefined
  }
  return stat
}

function toGoal(row: TaskGoalRow): TaskGoal {
  let memberIds: string[] = []
  try {
    const parsed = JSON.parse(row.member_ids)
    if (Array.isArray(parsed)) memberIds = parsed
  } catch {
    // Pre-migration rows have no member_ids column; default to empty (all members).
  }
  return {
    id: row.id,
    userId: row.user_id,
    taskId: row.task_id,
    name: row.name,
    target: row.target,
    type: row.type,
    status: row.status,
    memberIds,
    startDate: row.start_date ?? null,
    endDate: row.end_date ?? null,
    createdAt: row.created_at,
  }
}

function toSheetRow(row: TaskSheetRowRow): TaskSheetRow {
  return {
    id: row.id,
    taskId: row.task_id,
    memberId: row.member_id,
    date: row.date,
    result: row.result as TaskSheetRow["result"],
    timestampStart: row.timestamp_start,
    timestampEnd: row.timestamp_end,
    elapsedSeconds: row.elapsed_seconds,
    sortOrder: row.sort_order,
    detailJson: row.detail_json,
    offeringAttValorDecision: row.offering_att_valor_decision,
    rivalAttValorDecision: row.rival_att_valor_decision,
    productId: row.product_id,
  }
}

/** Raw shape of the narrow render projection (structural subset of the row). */
type TaskSheetRowSpanRow = Pick<TaskSheetRowRow, "member_id" | "date" | "timestamp_start" | "timestamp_end" | "product_id">
type TaskSheetRowSpanWithTaskRow = TaskSheetRowSpanRow & Pick<TaskSheetRowRow, "task_id">

function toSheetRowSpan(row: TaskSheetRowSpanRow): TaskSheetRowSpan {
  const base = {
    memberId: row.member_id,
    date: row.date,
    timestampStart: row.timestamp_start,
    timestampEnd: row.timestamp_end,
  }
  // Product-aware dedupe 2026-09-30: the trimmed non-empty product travels in
  // the narrow projection; empty/null omits the key (no payload widening for
  // legacy rows, span-only fallback downstream).
  const product = row.product_id?.trim() ? row.product_id.trim() : null
  return product ? { ...base, productId: product } : base
}

function toSheetRowSpanWithTask(row: TaskSheetRowSpanWithTaskRow): TaskSheetRowSpanWithTask {
  return { taskId: row.task_id, ...toSheetRowSpan(row) }
}

// ---------------------------------------------------------------------------
// Task members (miembro ↔ usuario en la planilla)
// ---------------------------------------------------------------------------

export async function listTaskSheetMembers(taskId: string): Promise<TaskSheetMember[]> {
  const rows = await query<TaskSheetMemberRow>(
    "SELECT * FROM task_sheet_members WHERE task_id = ? ORDER BY sheet_user ASC",
    [taskId],
  )
  return rows.map(toMember)
}

/** Replaces the whole member mapping of a task (delete + insert). */
export async function replaceTaskSheetMembers(
  taskId: string,
  members: Array<{ memberId: string; sheetUser: string }>,
): Promise<void> {
  await mutate("DELETE FROM task_sheet_members WHERE task_id = ?", [taskId])
  for (const member of members) {
    if (!member.memberId || !member.sheetUser.trim()) continue
    await mutate(
      "INSERT INTO task_sheet_members (task_id, member_id, sheet_user) VALUES (?, ?, ?)",
      [taskId, member.memberId, member.sheetUser.trim()],
    )
  }
  // CAPA 1: el mapeo manual es input del parseo — un remap con el mismo CSV
  // debe correr completo (el hash guardado ya no vale).
  await mutate(
    "UPDATE tasks SET sheet_csv_hash = NULL, sheet_content_version = sheet_content_version + 1 WHERE id = ?",
    [taskId],
  )
}

/**
 * Inserts or updates one member ↔ sheet-user link. Used by the auto-match:
 * a link created by a sync run is persisted (visible/editable in the UI)
 * and the next form save replaces the whole mapping anyway.
 */
export async function upsertTaskSheetMember(taskId: string, memberId: string, sheetUser: string): Promise<void> {
  const changed = await mutate(
    `INSERT INTO task_sheet_members (task_id, member_id, sheet_user) VALUES (?, ?, ?)
     ON CONFLICT (task_id, member_id) DO UPDATE SET sheet_user = excluded.sheet_user
     WHERE task_sheet_members.sheet_user IS NOT excluded.sheet_user`,
    [taskId, memberId, sheetUser.trim()],
  )
  if (changed > 0) {
    await mutate("UPDATE tasks SET sheet_content_version = sheet_content_version + 1 WHERE id = ?", [taskId])
  }
}

// ---------------------------------------------------------------------------
// Individual sheet rows (preserves CSV order for gap calculation)
// ---------------------------------------------------------------------------

/**
 * Equivalente exacto en JS del `timestamp_start NOT LIKE '____-__-__ __:__:__'`
 * del WHERE del backfill: `_` = un char cualquiera, sin `%` = longitud exacta
 * 19 con `-`,`-`,` `,`:`,`:` en las posiciones 4,7,10,13,16. NO es el regex
 * de formato normalizado (más estricto): el WHERE es la autoridad y esto lo
 * replica para el filtrado en memoria.
 */
function matchesBackfillLikePattern(value: string): boolean {
  return (
    value.length === 19 &&
    value[4] === "-" &&
    value[7] === "-" &&
    value[10] === " " &&
    value[13] === ":" &&
    value[16] === ":"
  )
}

/**
 * Slot físico de una fila.
 *
 * OJO — la clave real de unicidad NO incluye `result`. Sobreviven DOS
 * índices UNIQUE en `task_sheet_rows`:
 *   - `idx_sheet_rows_unique` (041): (task_id, member_id, date, result, sort_order)
 *   - `idx_sheet_rows_dedup`  (030): (task_id, member_id, date, sort_order)
 * El 041 dice en su comentario que "el índice de lookup viejo queda cubierto
 * por el prefijo del UNIQUE" y dropea `idx_sheet_rows_lookup`, pero el
 * `idx_sheet_rows_dedup` del 030 NUNCA se dropeó (verificado sobre una DB
 * migrada: sigue ahí). Como es el más estricto, el `INSERT OR IGNORE` iguala
 * por (member, date, sort_order): dos filas del mismo slot con resultados
 * distintos también chocan. Por eso la clave va sin `result`.
 */
function slotKey(memberId: string, date: string, sortOrder: number): string {
  return `${memberId}|${date}|${sortOrder}`
}

/**
 * Grupo dentro del cual se busca un slot libre al reasignar: (member, date).
 * Es el mismo grupo que indexa el UNIQUE efectivo — buscar dentro de
 * (member, date, result) podría devolver un slot que choca con otra fila de
 * la misma persona/día con otro resultado.
 */
function slotGroupKey(memberId: string, date: string): string {
  return `${memberId}|${date}`
}

/** Cuántas filas INSERTÓ (nuevas), ACTUALIZÓ (backfill de timestamps), colisionaron y reasignaron slot. */
export type InsertSheetRowsResult = {
  inserted: number
  updated: number
  /**
   * Filas cuya posición física ya estaba ocupada por OTRO contenido. Antes de
   * la 092 esto terminaba en un `INSERT OR IGNORE` silencioso; ahora se
   * reasignan y se insertan. Sirve de señal de salud del espejo.
   */
  colisiones: number
  /** Subconjunto de `colisiones` que terminó con un `sort_order` nuevo. */
  slotsReasignados: number
}

/**
 * Replaces the sheet rows for a task ONLY on the dates present in the batch.
 * Individual rows of previous days (timestamps) survive the daily sheet reset
 * — the history per day is preserved while the sheet only holds today's rows.
 *
 * Devuelve cuántas filas INSERTÓ (nuevas), cuántas ACTUALIZÓ (backfill de
 * timestamps) y cuántas colisionaron de posición (con `slotsReasignados` =
 * cuántas de esas encontraron un slot libre). El sync lo usa para decidir si
 * algo cambió: si insertadas y actualizadas son 0, la hoja no trajo nada
 * nuevo y el recompute de stats se puede saltar.
 */
export async function insertSheetRows(
  taskId: string,
  rows: Array<{
    memberId: string
    date: string
    /** Resultado clasificado o compuesto crudo del modo COMBINAR (ej. "match+not_found"). */
    result: string
    timestampStart: string | null
    timestampEnd: string | null
    elapsedSeconds: number | null
    sortOrder: number
    /** Decisiones de la planilla 1688 (opcionales; null si la hoja no las tiene). */
    detailJson?: string | null
    offeringAttValorDecision?: string | null
    rivalAttValorDecision?: string | null
    /**
     * GLOBAL_USER_PRODUCT_ID (opcional): cuando viene, se ignora la SEGUNDA
     * copia con el mismo (task, member, date, product_id) — el origen duplica
     * filas del mismo producto y sin esto cada copia contaría un bache.
     */
    productId?: string | null
  }>,
): Promise<InsertSheetRowsResult> {
  if (rows.length === 0) return { inserted: 0, updated: 0, colisiones: 0, slotsReasignados: 0 }

  // Dedup por CONTENIDO (a nivel de app): la misma fila física de la planilla
  // re-leída en OTRA posición (sort_order distinto — ediciones/reordenes de la
  // hoja, o el cambio de esquema de 030) no debe re-insertarse. El UNIQUE por
  // posición (030) no alcanza porque la posición cambia. NO se usa un UNIQUE
  // por contenido en SQL porque Price Validation persiste N resultados de la
  // MISMA fila con timestamps y resultado idénticos (solo difieren en
  // sort_order): todos deben insertarse en la misma corrida, y el pre-chequeo
  // corre antes del batch, así no colapsa esa misma corrida.
  //
  // NOTA: el dedupe por GLOBAL_USER_PRODUCT_ID (duplicados del origen) NO vive
  // acá — va en el loop del sync, a nivel de REGISTRO del CSV: PV genera N
  // filas del MISMO producto desde UNA fila, y dedupe aquí las colapsaría.
  // Solo las fechas del lote: la dedup por CONTENIDO incluye `date`, así que
  // leer el histórico completo de la tarea es redundante (y en Turso free,
  // carísimo: la tabla es acumulativa). Resultado idéntico, muchas menos filas.
  const batchDates = [...new Set(rows.map((row) => row.date))]
  const datePlaceholders = batchDates.map(() => "?").join(", ")
  const existingRows = await query<{
    member_id: string
    date: string
    result: string
    timestamp_start: string | null
    timestamp_end: string | null
    elapsed_seconds: number | null
    detail_json: string | null
    offering_att_valor_decision: string | null
    rival_att_valor_decision: string | null
    sort_order: number
  }>(
    `SELECT member_id, date, result, timestamp_start, timestamp_end,
            elapsed_seconds, detail_json, offering_att_valor_decision, rival_att_valor_decision, sort_order
     FROM task_sheet_rows WHERE task_id = ? AND date IN (${datePlaceholders})`,
    [taskId, ...batchDates],
  )
  const knownKeys = new Set(
    existingRows.map(
      (r) =>
        `${taskId}|${r.member_id}|${r.date}|${r.result}|${r.timestamp_start ?? ""}|${r.timestamp_end ?? ""}|${r.elapsed_seconds ?? -1}|${r.detail_json ?? ""}|${r.offering_att_valor_decision ?? ""}|${r.rival_att_valor_decision ?? ""}`,
    ),
  )
  const newRows = rows.filter((row) => {
    const key =
      `${taskId}|${row.memberId}|${row.date}|${row.result}|${row.timestampStart ?? ""}|${row.timestampEnd ?? ""}|${row.elapsedSeconds ?? -1}|${row.detailJson ?? ""}|${row.offeringAttValorDecision ?? ""}|${row.rivalAttValorDecision ?? ""}`
    return !knownKeys.has(key)
  })

  // -----------------------------------------------------------------------
  // Colisiones de POSICIÓN resueltas, no descartadas.
  //
  // El UNIQUE EFECTIVO es (task, member, date, sort_order) — sin `result`
  // (ver `slotKey`: sobreviven dos índices UNIQUE y el del 030 es más
  // estricto) — y el INSERT era `OR IGNORE`: si el slot ya estaba ocupado por
  // OTRA fila, la nueva se perdía SIN error, `inserted` daba 0 y el push
  // respondía `{ok:true, insertadas:0}` — el Apps Script marcaba la página
  // como enviada para siempre. Medido el 2026-10-01: 5 de 10.288 filas de M6
  // (0,05%) desaparecieron así. El trabajo se hacía y la UI nunca lo vio.
  //
  // El dedupe por CONTENIDO de arriba ya garantiza que una fila cuya posición
  // está ocupada por SU PROPIA copia anterior no llega hasta acá: si el
  // contenido coincide, la fila no está en `newRows`. Por lo tanto, un slot
  // ocupado a esta altura SIEMPRE es contenido distinto → es una colisión
  // real, y la respuesta es reasignar el slot, no tirar la fila.
  //
  // EXCEPTOPIA (importante): si el ocupante del slot es una fila LEGACY sin
  // hora utilizable (está en `backfillKeys`), la fila entrante NO es una
  // colisión: es la MISMA fila física con la hora recuperada — el fix de
  // parseo AM/PM. Ahí la fila no se inserta (la actualiza el backfill de más
  // abajo): reasignarle un slot nuevo dejaría las dos filas y contaría el
  // mismo trabajo dos veces.
  //
  // Dos filas del mismo lote cuentan como ocupadas entre sí (se reservan al
  // aceptarlas): si no, dos filas nuevas con el mismo `sort_order` caen en
  // el mismo INSERT y la segunda la descarta `OR IGNORE` igual de silencioso.
  // -----------------------------------------------------------------------
  // Slots de filas existentes que esperan backfill de timestamps. Se calculan
  // acá (antes de resolver colisiones) porque la resolución los necesita para
  // distinguir "misma fila con la hora recuperada" de "otra fila de verdad".
  // La clave del backfill SÍ incluye `result`: el UPDATE de más abajo filtra
  // por result, así que una fila legacy con otro resultado en el mismo slot no
  // es a la que hay que tocarle la hora.
  const backfillKeys = new Set<string>()
  for (const row of existingRows) {
    if (row.timestamp_start === null || !matchesBackfillLikePattern(row.timestamp_start)) {
      backfillKeys.add(`${row.member_id}|${row.date}|${row.result}|${row.sort_order}`)
    }
  }
  const occupiedSlots = new Set<string>()
  const maxSortOrderByGroup = new Map<string, number>()
  for (const row of existingRows) {
    occupiedSlots.add(slotKey(row.member_id, row.date, row.sort_order))
    const group = slotGroupKey(row.member_id, row.date)
    const current = maxSortOrderByGroup.get(group)
    if (current === undefined || row.sort_order > current) {
      maxSortOrderByGroup.set(group, row.sort_order)
    }
  }
  let colisiones = 0
  let slotsReasignados = 0
  const prepared = newRows.flatMap((row) => {
    const group = slotGroupKey(row.memberId, row.date)
    const slot = slotKey(row.memberId, row.date, row.sortOrder)
    if (!occupiedSlots.has(slot)) {
      occupiedSlots.add(slot)
      const current = maxSortOrderByGroup.get(group)
      if (current === undefined || row.sortOrder > current) {
        maxSortOrderByGroup.set(group, row.sortOrder)
      }
      return [row]
    }
    // Slot ocupado por la misma fila física sin hora utilizable: la entrante
    // es su versión con la hora recuperada, no una colisión (ver cabecera).
    if (backfillKeys.has(`${row.memberId}|${row.date}|${row.result}|${row.sortOrder}`)) return []
    colisiones += 1
    // Primeiro libre por encima del máximo del grupo: los `sort_order` del
    // espejo son números de fila dispersos (el push manda páginas con
    // `fila` explícita), así que "max + 1" no colide con nada que ya exista
    // salvo que otra fila del mismo lote lo haya tomado — de ahí el while.
    let candidate = (maxSortOrderByGroup.get(group) ?? 0) + 1
    while (occupiedSlots.has(slotKey(row.memberId, row.date, candidate))) {
      candidate += 1
    }
    occupiedSlots.add(slotKey(row.memberId, row.date, candidate))
    maxSortOrderByGroup.set(group, candidate)
    slotsReasignados += 1
    return [{ ...row, sortOrder: candidate }]
  })

  // Modelo inmutable: NUNCA se borran filas. La BD acumula todo lo que la
  // hoja mostró (aunque después el cliente borre filas, nuestro registro
  // y los baches calculados sobreviven). INSERT OR IGNORE queda como red de
  // seguridad para la misma posición (migraciones 030/041) — con la
  // reasignación de arriba ya no debería disparar nunca; si dispara, es un
  // conflicto sin
  // resolver y se loguea en vez de perder la fila en silencio.
  //
  // EXCEPCIÓN: si una fila ya insertada tenía timestamp NULL (el primer
  // sync no los trajo) y la hoja ahora los tiene, se actualiza — el fix de
  // parseo AM/PM recupera los tiempos sin perder el histórico.
  const CHUNK = 500
  let inserted = 0
  let updated = 0
  for (let i = 0; i < prepared.length; i += CHUNK) {
    const chunk = prepared.slice(i, i + CHUNK)
    const placeholders = chunk.map(() => "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").join(", ")
    const params: Array<string | number | null> = []
    for (const row of chunk) {
      params.push(
        taskId,
        row.memberId,
        row.date,
        row.result,
        row.timestampStart,
        row.timestampEnd,
        row.elapsedSeconds,
        row.sortOrder,
        row.detailJson ?? null,
        row.offeringAttValorDecision ?? null,
        row.rivalAttValorDecision ?? null,
        row.productId?.trim() || null,
      )
    }
    inserted += await mutate(
      `INSERT OR IGNORE INTO task_sheet_rows (task_id, member_id, date, result, timestamp_start, timestamp_end, elapsed_seconds, sort_order, detail_json, offering_att_valor_decision, rival_att_valor_decision, product_id) VALUES ${placeholders}`,
      params,
    )
  }
  if (inserted !== prepared.length) {
    console.warn(
      `[task-sheets] insertSheetRows: ${prepared.length - inserted} filas descartadas por conflicto de slot sin resolver (task ${taskId}). Es un bug: la reasignación de slots debería haberlo evitado.`,
    )
  }
  // Backfill de timestamps sobre las filas YA existentes del lote: filas que
  // llegaron SIN hora útil (NULL, o el formato crudo "HH:MM:SS a.m./p.m." de
  // un sync previo) y ahora traen hora normalizada → actualizarlas. El patch
  // se detecta por el formato.
  //
  // P0-1: filtrado en memoria + client.batch en chunks de 500 (estilo
  // initiatives.ts). Solo se emite UPDATE para filas cuyo
  // (member,date,result,sort_order) existe en existingRows con timestamp NO
  // normalizado — réplica exacta en JS del WHERE
  // `timestamp_start IS NULL OR timestamp_start NOT LIKE '____-__-__ __:__:__'`
  // (ver matchesBackfillLikePattern). El WHERE se mantiene en el UPDATE como
  // red de seguridad (carreras/duplicados del mismo batch). Mismo resultado,
  // 1 roundtrip por chunk en vez de 1 por fila.
  //
  // `backfillKeys` se calculo ARRIBA, antes de resolver las colisiones de
  // slot: hace falta ahí para no reasignarle un slot a una fila que en
  // realidad es la misma fila física con la hora recuperada.
  const backfillRows = rows.filter(
    (row) =>
      !!row.timestampStart &&
      !!row.timestampEnd &&
      backfillKeys.has(`${row.memberId}|${row.date}|${row.result}|${row.sortOrder}`),
  )
  if (backfillRows.length > 0) {
    const client = await getDb()
    for (let i = 0; i < backfillRows.length; i += CHUNK) {
      const chunk: InStatement[] = backfillRows.slice(i, i + CHUNK).map((row) => ({
        sql: `UPDATE task_sheet_rows SET timestamp_start = ?, timestamp_end = ?, elapsed_seconds = ?
           WHERE task_id = ? AND member_id = ? AND date = ? AND result = ? AND sort_order = ?
             AND (timestamp_start IS NULL OR timestamp_start NOT LIKE '____-__-__ __:__:__')`,
        args: [
          row.timestampStart,
          row.timestampEnd,
          row.elapsedSeconds,
          taskId,
          row.memberId,
          row.date,
          row.result,
          row.sortOrder,
        ],
      }))
      const results = await client.batch(chunk, "write")
      for (const result of results) updated += Number(result.rowsAffected)
    }
  }
  // Migration 089 maintains this aggregate transactionally on every raw row
  // mutation, including timestamp backfills. No full-day reread is needed.
  if (inserted > 0 || updated > 0) {
    await mutate("UPDATE tasks SET sheet_content_version = sheet_content_version + 1 WHERE id = ?", [taskId])
  }
  return { inserted, updated, colisiones, slotsReasignados }
}

/**
 * Rebuilds the `task_hourly_starts` aggregate for the given (task, dates).
 *
 * DELETE + INSERT..SELECT over `task_sheet_rows`, derived by the exact SQL
 * expression the raw analytics query used before the aggregate existed
 * (`hour = CAST(substr(timestamp_start, 12, 2) AS INTEGER)`, filter
 * `timestamp_start IS NOT NULL`) — so the aggregate can never drift from the
 * baseline, even for unnormalized/legacy timestamps. One `client.batch(..., "write")`
 * keeps the delete and the rebuild atomic.
 *
 * Normally maintained incrementally by migration 089 triggers. This remains
 * the explicit repair path for scripts correcting historical data.
 */
export async function recomputeHourlyStartsForDates(taskId: string, dates: string[]): Promise<void> {
  if (dates.length === 0) return
  const uniqueDates = [...new Set(dates)]
  const datePlaceholders = uniqueDates.map(() => "?").join(", ")
  const client = await getDb()
  await client.batch(
    [
      {
        sql: `DELETE FROM task_hourly_starts WHERE task_id = ? AND date IN (${datePlaceholders})`,
        args: [taskId, ...uniqueDates],
      },
      {
        sql: `INSERT INTO task_hourly_starts (task_id, member_id, date, hour, starts)
              SELECT task_id, member_id, date,
                     CAST(substr(timestamp_start, 12, 2) AS INTEGER) AS hour,
                     COUNT(*) AS starts
              FROM task_sheet_rows
              WHERE task_id = ? AND date IN (${datePlaceholders}) AND timestamp_start IS NOT NULL
              GROUP BY task_id, member_id, date, CAST(substr(timestamp_start, 12, 2) AS INTEGER)`,
        args: [taskId, ...uniqueDates],
      },
    ],
    "write",
  )
  bumpWriteVersion()
}

/** Lists individual sheet rows for a member on a specific date (sorted by sort_order). */
export async function listSheetRows(taskId: string, memberId: string, date: string): Promise<TaskSheetRow[]> {
  const rows = await query<TaskSheetRowRow>(
    "SELECT * FROM task_sheet_rows WHERE task_id = ? AND member_id = ? AND date = ? ORDER BY sort_order ASC",
    [taskId, memberId, date],
  )
  return rows.map(toSheetRow)
}

/** Lists all sheet rows for a task (used to build the view Map). */
export async function listAllSheetRows(taskId: string): Promise<TaskSheetRow[]> {
  return withReadCache("listAllSheetRows", [taskId], async () => {
    const rows = await query<TaskSheetRowRow>(
      "SELECT * FROM task_sheet_rows WHERE task_id = ? ORDER BY member_id ASC, date ASC, sort_order ASC",
      [taskId],
    )
    return rows.map(toSheetRow)
  })
}

/**
 * All rows of a task from a cutoff date onwards (modelo inmutable: los
 * stats se recalculan desde la BD acumulada, no desde el CSV del último
 * sync). Usa el índice (task_id, date) de la migración 030.
 */
export async function listSheetRowsFromDate(taskId: string, fromDate: string): Promise<TaskSheetRow[]> {
  const rows = await query<TaskSheetRowRow>(
    "SELECT * FROM task_sheet_rows WHERE task_id = ? AND date >= ? ORDER BY member_id ASC, date ASC, sort_order ASC",
    [taskId, fromDate],
  )
  return rows.map(toSheetRow)
}

/**
 * Último `timestamp_end` registrado por tarea en UNA fecha — la foto de "hasta
 * dónde llegó el espejo hoy". La usa el /health del intake para exponer el
 * `lagSeconds` por planilla: durante el incidente del 2026-10-01 nadie pudo ver
 * que M6 llevaba horas sin recibir filas, porque `pending` solo contaba jobs y
 * todos estaban encolados (no colgados).
 *
 * Devuelve `null` para las tareas sin filas con hora en esa fecha: todavía no
 * llegó nada (o las filas son legacy sin hora), que no es lo mismo que "atrás".
 * Trae el valor crudo de la BD (texto `YYYY-MM-DD HH:MM:SS`, hora ART); la
 * conversión a latencia la hace el caller.
 */
export async function listSheetLastEndByTask(
  date: string,
): Promise<Array<{ taskId: string; lastEnd: string | null }>> {
  const rows = await query<{ task_id: string; last_end: string | null }>(
    `SELECT task_id, MAX(timestamp_end) AS last_end
       FROM task_sheet_rows
      WHERE date = ? AND timestamp_end IS NOT NULL
      GROUP BY task_id`,
    [date],
  ).catch(() => [] as Array<{ task_id: string; last_end: string | null }>)
  return rows.map((row) => ({ taskId: row.task_id, lastEnd: row.last_end }))
}

/**
 * Filas de UNA LISTA de fechas exactas — el recompute incremental del sync
 * solo relee las fechas que el CSV actual pudo cambiar (no todo el histórico
 * acumulado desde el corte). Usa `idx_sheet_rows_task_date` (task_id, date).
 *
 * `INDEXED BY` es a propósito (auditoría de reads 2026-09-16): el planner
 * prefiere `idx_sheet_rows_dedup` porque su orden ya satisface el ORDER BY y
 * termina leyendo TODA la tarea (en M6 ~106.000 filas por corrida) en vez de
 * las fechas pedidas. Forzado, hace `SEARCH (task_id=? AND date=?)` + un
 * b-tree temporal para ordenar: el SELECT/WHERE/ORDER BY no cambian, solo el
 * plan (mismas filas, mismo orden).
 */
export async function listSheetRowsByDates(taskId: string, dates: string[]): Promise<TaskSheetRow[]> {
  if (dates.length === 0) return []
  // Clave normalizada (set ordenado): distinto orden de fechas = mismas filas.
  const cacheDates = [...new Set(dates)].sort()
  return withReadCache("listSheetRowsByDates", [taskId, cacheDates], async () => {
    const placeholders = dates.map(() => "?").join(",")
    const rows = await query<TaskSheetRowRow>(
      `SELECT * FROM task_sheet_rows INDEXED BY idx_sheet_rows_task_date
       WHERE task_id = ? AND date IN (${placeholders}) ORDER BY member_id ASC, date ASC, sort_order ASC`,
      [taskId, ...dates],
    )
    return rows.map(toSheetRow)
  })
}

/**
 * Proyección ANGOSTA de `listSheetRowsByDates` para el render de
 * baches/cobertura: las columnas que consumen `buildGapDetails` y el
 * mapa de cobertura cross-task (`member_id`, `date`, `timestamp_start`,
 * `timestamp_end`) más `product_id` para el dedupe product-aware 2026-09-30
 * (mismo producto + span idéntico cuenta una vez). El `SELECT *` materializaba
 * `detail_json`, `result`, `elapsed_seconds`… que nadie de esa ruta lee
 * (auditoría de reads 2026-09-28). Mismo WHERE + `INDEXED BY` + ORDER BY
 * (`member_id, date, sort_order`) → mismas filas, mismo orden; el tie-break
 * por `sort_order` preserva el orden de lote de filas con el mismo
 * `timestamp_start`.
 *
 * `listSheetRowsByDates` queda INTACTA: su otro consumidor
 * (`recomputeTaskSheetDates`) sí necesita `result`/`elapsedSeconds`.
 */
export async function listSheetRowSpansByDates(taskId: string, dates: string[]): Promise<TaskSheetRowSpan[]> {
  if (dates.length === 0) return []
  // Clave normalizada (set ordenado): distinto orden de fechas = mismas filas.
  const cacheDates = [...new Set(dates)].sort()
  return withReadCache("listSheetRowSpansByDates", [taskId, cacheDates], async () => {
    const placeholders = dates.map(() => "?").join(",")
    const rows = await query<TaskSheetRowSpanRow>(
      `SELECT member_id, date, timestamp_start, timestamp_end, product_id FROM task_sheet_rows INDEXED BY idx_sheet_rows_task_date
       WHERE task_id = ? AND date IN (${placeholders}) ORDER BY member_id ASC, date ASC, sort_order ASC`,
      [taskId, ...dates],
    )
    return rows.map(toSheetRowSpan)
  })
}

/**
 * Tope conservador de variables por sentencia (SQLite). `taskIds + dates` por
 * chunk queda muy por debajo; con el rango de fechas acotado
 * (`BACHES_CUSTOM_MAX_DAYS` = 31) el chunk es grande y normalmente hay UNA
 * sola query.
 */
const MAX_SHEET_SPAN_PARAMS = 900

/**
 * Proyección angosta de filas de VARIAS tareas × VARIAS fechas en UNA query
 * (`task_id IN (…) AND date IN (…)`): reemplaza el loop con un round trip por
 * tarea que hacía el overview de baches (N → 1; 8 → 1 en el render reportado).
 * Devuelve `task_id` + las columnas del render y
 * ordena por `task_id, member_id, date, sort_order`, así el array de CADA
 * tarea queda IDÉNTICO al de `listSheetRowSpansByDates` (mismas filas, mismo
 * orden) y ninguna matemática downstream cambia.
 *
 * Se parte en chunks por el tope de variables: una tarea cae en UN solo chunk,
 * así el orden intra-tarea nunca se mezcla entre sentencias.
 *
 * `memberIds` (opcional) empuja el scope a la base: mismo WHERE + `AND
 * member_id IN (…)`, MISMO `ORDER BY` y `INDEXED BY`, así el array de cada
 * tarea sigue siendo el de la consulta sin filtro menos las filas de los
 * members fuera de scope (scope pushdown: misma fila/orden, solo se excluyen
 * members fuera de scope). Sin `memberIds` el comportamiento es idéntico al
 * histórico. `memberIds` vacío → [] (mismo resultado que filtrar un conjunto
 * vacío, sin query).
 */
export async function listSheetRowSpansByTaskIds(
  taskIds: string[],
  dates: string[],
  memberIds?: readonly string[],
): Promise<TaskSheetRowSpanWithTask[]> {
  const uniqTaskIds = [...new Set(taskIds)]
  const uniqDates = [...new Set(dates)]
  const uniqMemberIds = memberIds ? [...new Set(memberIds)] : null
  if (uniqTaskIds.length === 0 || uniqDates.length === 0) return []
  if (uniqMemberIds !== null && uniqMemberIds.length === 0) return []
  // La clave incluye `uniqMemberIds` para no servir un resultado de OTRO scope
  // (contaminación cruzada de caché entre supervisor y PM).
  return withReadCache(
    "listSheetRowSpansByTaskIds",
    [uniqTaskIds, [...uniqDates].sort(), uniqMemberIds],
    async () => {
      const memberClause =
        uniqMemberIds === null ? "" : ` AND member_id IN (${uniqMemberIds.map(() => "?").join(",")})`
      const perChunk = Math.max(
        1,
        MAX_SHEET_SPAN_PARAMS - uniqDates.length - (uniqMemberIds?.length ?? 0),
      )
      const datePlaceholders = uniqDates.map(() => "?").join(",")
      const memberArgs = uniqMemberIds ?? []
      const out: TaskSheetRowSpanWithTask[] = []
      for (let i = 0; i < uniqTaskIds.length; i += perChunk) {
        const chunk = uniqTaskIds.slice(i, i + perChunk)
        const taskPlaceholders = chunk.map(() => "?").join(",")
        const rows = await query<TaskSheetRowSpanWithTaskRow>(
          `SELECT task_id, member_id, date, timestamp_start, timestamp_end, product_id FROM task_sheet_rows INDEXED BY idx_sheet_rows_task_date
           WHERE task_id IN (${taskPlaceholders}) AND date IN (${datePlaceholders})${memberClause}
           ORDER BY task_id ASC, member_id ASC, date ASC, sort_order ASC`,
          [...chunk, ...uniqDates, ...memberArgs],
        )
        for (const row of rows) out.push(toSheetRowSpanWithTask(row))
      }
      return out
    },
  )
}

/**
 * Filas de UN miembro en UNA LISTA de fechas exactas (timeline bajo demanda:
 * `getTaskWindowsForDates` pedía el día entero y filtraba en memoria — en días
 * grandes ~10k filas para quedarse con las de un miembro). Mismo WHERE+ORDER
 * que `listSheetRowsByDates` más `AND member_id = ?` (mismas filas para ese
 * miembro, mismo orden): reemplaza a
 * `listSheetRowsByDates(taskId, dates).filter(memberId)` sin cambiar el
 * resultado. Usa el mismo `INDEXED BY idx_sheet_rows_task_date`
 * (task_id, date, member_id, sort_order). Sin fechas → [].
 */
export async function listSheetRowsByMemberAndDates(
  taskId: string,
  memberId: string,
  dates: string[],
): Promise<TaskSheetRow[]> {
  if (dates.length === 0) return []
  const placeholders = dates.map(() => "?").join(",")
  const rows = await query<TaskSheetRowRow>(
    `SELECT * FROM task_sheet_rows INDEXED BY idx_sheet_rows_task_date
     WHERE task_id = ? AND date IN (${placeholders}) AND member_id = ? ORDER BY member_id ASC, date ASC, sort_order ASC`,
    [taskId, ...dates, memberId],
  )
  return rows.map(toSheetRow)
}

/**
 * Filas de planilla de UNA tarea limitadas a CIERTOS miembros (vista scoped:
 * el supervisor solo ve su gente y no hay por qué leer las filas de los demás
 * — auditoría de reads 2026-09-16). Mismo WHERE que `listAllSheetRows` más el
 * `member_id IN (…)`, y MISMO orden (member_id, date, sort_order), así que
 * reemplaza a `listAllSheetRows(taskId).filter(visibleIds)` sin cambiar el
 * resultado. Sin miembros → [] (igual que el filtro sobre un conjunto vacío).
 */
export async function listSheetRowsByMembers(taskId: string, memberIds: string[]): Promise<TaskSheetRow[]> {
  if (memberIds.length === 0) return []
  const placeholders = memberIds.map(() => "?").join(",")
  const rows = await query<TaskSheetRowRow>(
    `SELECT * FROM task_sheet_rows WHERE task_id = ? AND member_id IN (${placeholders})
     ORDER BY member_id ASC, date ASC, sort_order ASC`,
    [taskId, ...memberIds],
  )
  return rows.map(toSheetRow)
}

/**
 * Filas de planilla de VARIOS miembros en UNA fecha, de TODAS las tareas
 * (cross-task en una sola query — sin N+1 por tarea). La usa el detector de
 * baches Supabase para consultar la cobertura Sheets del miembro+día: si la
 * persona trabajaba en una planilla durante el hueco, es cambio de
 * iniciativa, no bache. El JOIN entre fuentes es members.id (la planilla
 * keyea directo por member_id; Supabase llega vía person_id — ver
 * detectSupabaseLongGaps).
 */
export async function listSheetRowsByMembersAndDate(memberIds: string[], date: string): Promise<TaskSheetRow[]> {
  if (memberIds.length === 0) return []
  const placeholders = memberIds.map(() => "?").join(",")
  const rows = await query<TaskSheetRowRow>(
    `SELECT * FROM task_sheet_rows WHERE date = ? AND member_id IN (${placeholders}) ORDER BY member_id ASC, sort_order ASC`,
    [date, ...memberIds],
  )
  return rows.map(toSheetRow)
}

/**
 * Filas de planilla de VARIOS miembros en VARIAS fechas, de TODAS las tareas
 * (batch M6 2026-09-16: UNA query `date IN + member IN` en vez de N ×
 * `listSheetRowsByMembersAndDate`). Mismo WHERE+ORDER que N llamadas
 * (mismas filas, mismo orden) — usa `idx_sheet_rows_date_member`.
 */
export async function listSheetRowsByMembersAndDates(
  memberIds: string[],
  dates: string[],
): Promise<TaskSheetRow[]> {
  if (memberIds.length === 0 || dates.length === 0) return []
  const uniqDates = [...new Set(dates)]
  return withReadCache("listSheetRowsByMembersAndDates", [memberIds, uniqDates], async () => {
    const memberPlaceholders = memberIds.map(() => "?").join(",")
    const datePlaceholders = uniqDates.map(() => "?").join(",")
    const rows = await query<TaskSheetRowRow>(
      `SELECT * FROM task_sheet_rows WHERE date IN (${datePlaceholders}) AND member_id IN (${memberPlaceholders}) ORDER BY member_id ASC, date ASC, sort_order ASC`,
      [...uniqDates, ...memberIds],
    )
    return rows.map(toSheetRow)
  })
}

// ---------------------------------------------------------------------------
// Daily stats
// ---------------------------------------------------------------------------

/** Absolute upsert: the sync recomputes full-day counts each run. */
export type DayStatTimeStats = {
  avgElapsedSeconds: number | null
  minElapsedSeconds: number | null
  maxElapsedSeconds: number | null
  rowsWithElapsed: number
}

export type DayStatGapStats = {
  totalGapSeconds: number
  maxGapSeconds: number
  gapCount: number
  coverageStart: string | null
  coverageEnd: string | null
  /** JSON array of {from, to, seconds} per gap — leído por el modal PM. */
  gapWindowsJson?: string | null
}

export type DayStatInput = {
  taskId: string
  memberId: string
  date: string
  result: string
  count: number
  timeStats?: DayStatTimeStats
  gapStats?: DayStatGapStats
}

const UPSERT_DAY_STAT_SQL = `INSERT INTO task_daily_stats (task_id, member_id, date, result, count, avg_elapsed_seconds, min_elapsed_seconds, max_elapsed_seconds, rows_with_elapsed, total_gap_seconds, max_gap_seconds, gap_count, coverage_start, coverage_end, gap_windows_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (task_id, member_id, date, result) DO UPDATE SET
       count = excluded.count,
       avg_elapsed_seconds = excluded.avg_elapsed_seconds,
       min_elapsed_seconds = excluded.min_elapsed_seconds,
       max_elapsed_seconds = excluded.max_elapsed_seconds,
       rows_with_elapsed = excluded.rows_with_elapsed,
       total_gap_seconds = excluded.total_gap_seconds,
       max_gap_seconds = excluded.max_gap_seconds,
       gap_count = excluded.gap_count,
       coverage_start = excluded.coverage_start,
       coverage_end = excluded.coverage_end,
       gap_windows_json = excluded.gap_windows_json`

function dayStatArgs(
  taskId: string,
  memberId: string,
  date: string,
  result: string,
  count: number,
  timeStats?: DayStatTimeStats,
  gapStats?: DayStatGapStats,
): Array<string | number | null> {
  return [
    taskId,
    memberId,
    date,
    result,
    count,
    timeStats?.avgElapsedSeconds ?? null,
    timeStats?.minElapsedSeconds ?? null,
    timeStats?.maxElapsedSeconds ?? null,
    timeStats?.rowsWithElapsed ?? 0,
    gapStats?.totalGapSeconds ?? 0,
    gapStats?.maxGapSeconds ?? 0,
    gapStats?.gapCount ?? 0,
    gapStats?.coverageStart ?? null,
    gapStats?.coverageEnd ?? null,
    gapStats?.gapWindowsJson ?? null,
  ]
}

export async function upsertDayStat(
  taskId: string,
  memberId: string,
  date: string,
  result: string,
  count: number,
  timeStats?: {
    avgElapsedSeconds: number | null
    minElapsedSeconds: number | null
    maxElapsedSeconds: number | null
    rowsWithElapsed: number
  },
  gapStats?: {
    totalGapSeconds: number
    maxGapSeconds: number
    gapCount: number
    coverageStart: string | null
    coverageEnd: string | null
    /** JSON array of {from, to, seconds} per gap — leído por el modal PM. */
    gapWindowsJson?: string | null
  },
): Promise<void> {
  await mutate(
    UPSERT_DAY_STAT_SQL,
    dayStatArgs(taskId, memberId, date, result, count, timeStats, gapStats),
  )
}

/**
 * Upsert en batch ATÓMICO (chunks de 500) vía `client.batch()` — NUNCA
 * `transaction()` (conexión huérfana en libsql, ver supervisor-vacations.ts).
 * Mantiene el mismo `ON CONFLICT (task_id,member_id,date,result) DO UPDATE`
 * columna por columna de upsertDayStat (NUNCA DELETE+INSERT): mismo resultado,
 * 1 roundtrip por chunk en vez de 1 por stat. El orden del array se preserva
 * (el batch ejecuta secuencial): el "done" agregado pisa al per-result como
 * en los loops originales.
 */
export async function upsertDayStatsBatch(inputs: DayStatInput[]): Promise<void> {
  if (inputs.length === 0) return
  const client = await getDb()
  for (let i = 0; i < inputs.length; i += 500) {
    const chunk: InStatement[] = inputs
      .slice(i, i + 500)
      .map((input) => ({
        sql: UPSERT_DAY_STAT_SQL,
        args: dayStatArgs(
          input.taskId,
          input.memberId,
          input.date,
          input.result,
          input.count,
          input.timeStats,
          input.gapStats,
        ),
      }))
    await client.batch(chunk, "write")
  }
  bumpWriteVersion()
}

export async function listStatsInRange(taskId: string, memberIds: string[], startDate: string, endDate: string): Promise<TaskDayStat[]> {
  if (memberIds.length === 0) return []
  const placeholders = memberIds.map(() => "?").join(",")
  const rows = await query<TaskDayStatRow>(
    `SELECT * FROM task_daily_stats
     WHERE task_id = ? AND member_id IN (${placeholders}) AND date BETWEEN ? AND ?
     ORDER BY date ASC, member_id ASC, result ASC`,
    [taskId, ...memberIds, startDate, endDate],
  )
  return rows.map(toStat)
}

export async function listStatsAllTime(taskId: string, memberIds: string[]): Promise<TaskDayStat[]> {
  if (memberIds.length === 0) return []
  const placeholders = memberIds.map(() => "?").join(",")
  const rows = await query<TaskDayStatRow>(
    `SELECT * FROM task_daily_stats
     WHERE task_id = ? AND member_id IN (${placeholders})
     ORDER BY date ASC, member_id ASC, result ASC`,
    [taskId, ...memberIds],
  )
  return rows.map(toStat)
}

/**
 * Stats de UNA tarea en FECHAS exactas (todas las columnas, todos los
 * miembros): lo usa el writer del payload derivado para mergear solo las
 * fechas afectadas con el MISMO orden que `listStatsAllTime`
 * (date, member_id, result) — mismo shape y mismo orden, así el merge es
 * idéntico a releer todo.
 */
export async function listStatsByDates(taskId: string, dates: string[]): Promise<TaskDayStat[]> {
  if (dates.length === 0) return []
  const placeholders = dates.map(() => "?").join(",")
  const rows = await query<TaskDayStatRow>(
    `SELECT * FROM task_daily_stats
     WHERE task_id = ? AND date IN (${placeholders})
     ORDER BY date ASC, member_id ASC, result ASC`,
    [taskId, ...dates],
  )
  return rows.map(toStat)
}

/**
 * Fila mínima para las métricas por iniciativa/usuario (T6.1): solo los
 * agregados diarios `result = 'done'` (M2.2), sin escanear filas crudas.
 */
export type TaskDoneStatRow = {
  member_id: string
  date: string
  count: number
  avg_elapsed_seconds: number | null
  rows_with_elapsed: number
  total_gap_seconds: number
}

/**
 * Agregados diarios 'done' de UNA tarea (todas las fechas, todos los
 * miembros) — insumo de `refreshSheetInitiativeMetrics` (O4). UNA query
 * indexada por (task_id, result, date).
 */
export async function listDoneStatsByTask(taskId: string): Promise<TaskDoneStatRow[]> {
  const rows = await query<TaskDoneStatRow>(
    `SELECT member_id, date, count, avg_elapsed_seconds, rows_with_elapsed, total_gap_seconds
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'
     ORDER BY member_id ASC, date ASC`,
    [taskId],
  )
  return rows.map((row) => ({
    member_id: row.member_id,
    date: row.date,
    count: Number(row.count),
    avg_elapsed_seconds:
      row.avg_elapsed_seconds === null || row.avg_elapsed_seconds === undefined
        ? null
        : Number(row.avg_elapsed_seconds),
    rows_with_elapsed: Number(row.rows_with_elapsed ?? 0),
    total_gap_seconds: Number(row.total_gap_seconds ?? 0),
  }))
}

/**
 * Cobertura diaria (primera/última fila con timestamp) de UNA tarea de
 * planilla — insumo del horario típico de /analytics (S5): por miembro y día,
 * `coverage_start`/`coverage_end` en formato planilla "YYYY-MM-DD HH:MM:SS"
 * (wall local ART). Mismo filtro que usa la capa de cobertura (result 'done').
 */
export type TaskSheetCoverageRow = {
  member_id: string
  date: string
  coverage_start: string
  coverage_end: string
}

export async function listSheetCoverageByTask(taskId: string): Promise<TaskSheetCoverageRow[]> {
  const rows = await query<TaskSheetCoverageRow>(
    `SELECT member_id, date, coverage_start, coverage_end
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'
       AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     ORDER BY member_id ASC, date ASC`,
    [taskId],
  )
  return rows.map((row) => ({
    member_id: row.member_id,
    date: row.date,
    coverage_start: row.coverage_start,
    coverage_end: row.coverage_end,
  }))
}

/** Agregados 'done' de UN miembro en el rango, con su task_id (vista por usuario). */
export type TaskDoneStatByMemberRow = TaskDoneStatRow & { task_id: string }

export async function listDoneStatsByMemberRange(
  memberId: string,
  desde: string,
  hasta: string,
): Promise<TaskDoneStatByMemberRow[]> {
  const rows = await query<TaskDoneStatByMemberRow>(
    `SELECT task_id, member_id, date, count, avg_elapsed_seconds, rows_with_elapsed, total_gap_seconds
     FROM task_daily_stats
     WHERE member_id = ? AND result = 'done' AND date >= ? AND date <= ?
     ORDER BY task_id ASC, date ASC`,
    [memberId, desde, hasta],
  )
  return rows.map((row) => ({
    task_id: row.task_id,
    member_id: row.member_id,
    date: row.date,
    count: Number(row.count),
    avg_elapsed_seconds:
      row.avg_elapsed_seconds === null || row.avg_elapsed_seconds === undefined
        ? null
        : Number(row.avg_elapsed_seconds),
    rows_with_elapsed: Number(row.rows_with_elapsed ?? 0),
    total_gap_seconds: Number(row.total_gap_seconds ?? 0),
  }))
}

/**
 * Agregados 'done' de TODOS los miembros en el rango — insumo del bache por
 * (tarea, miembro, día) del contrato de tiempos exclusivos (una lectura
 * indexada por (result, date); sin N+1 por miembro).
 */
export async function listDoneStatsInRange(
  desde: string,
  hasta: string,
): Promise<TaskDoneStatByMemberRow[]> {
  const rows = await query<TaskDoneStatByMemberRow>(
    `SELECT task_id, member_id, date, count, avg_elapsed_seconds, rows_with_elapsed, total_gap_seconds
     FROM task_daily_stats
     WHERE result = 'done' AND date >= ? AND date <= ?
     ORDER BY date ASC, task_id ASC, member_id ASC`,
    [desde, hasta],
  )
  return rows.map((row) => ({
    task_id: row.task_id,
    member_id: row.member_id,
    date: row.date,
    count: Number(row.count),
    avg_elapsed_seconds:
      row.avg_elapsed_seconds === null || row.avg_elapsed_seconds === undefined
        ? null
        : Number(row.avg_elapsed_seconds),
    rows_with_elapsed: Number(row.rows_with_elapsed ?? 0),
    total_gap_seconds: Number(row.total_gap_seconds ?? 0),
  }))
}

/** Intervalos crudos de filas de planilla (unión de tiempos; vistas por usuario e iniciativa). */
export type TaskSheetRowIntervalRow = {
  task_id: string
  member_id: string
  date: string
  timestamp_start: string
  timestamp_end: string | null
  elapsed_seconds: number | null
}

function toSheetIntervalRow(row: TaskSheetRowIntervalRow): TaskSheetRowIntervalRow {
  return {
    task_id: row.task_id,
    member_id: row.member_id,
    date: row.date,
    timestamp_start: row.timestamp_start,
    timestamp_end: row.timestamp_end ?? null,
    elapsed_seconds:
      row.elapsed_seconds === null || row.elapsed_seconds === undefined ? null : Number(row.elapsed_seconds),
  }
}

export async function listSheetRowIntervalsByMemberRange(
  memberId: string,
  desde: string,
  hasta: string,
): Promise<TaskSheetRowIntervalRow[]> {
  const rows = await query<TaskSheetRowIntervalRow>(
    `SELECT task_id, member_id, date, timestamp_start, timestamp_end, elapsed_seconds
     FROM task_sheet_rows
     WHERE member_id = ? AND date >= ? AND date <= ?
       AND timestamp_start IS NOT NULL AND timestamp_start LIKE '____-__-__ __:__:__'
     ORDER BY date ASC, task_id ASC, sort_order ASC`,
    [memberId, desde, hasta],
  )
  return rows.map(toSheetIntervalRow)
}

/** Igual que la variante por miembro pero para UNA tarea (vista por iniciativa). */
export async function listSheetRowIntervalsByTaskRange(
  taskId: string,
  desde: string,
  hasta: string,
): Promise<TaskSheetRowIntervalRow[]> {
  const rows = await query<TaskSheetRowIntervalRow>(
    `SELECT task_id, member_id, date, timestamp_start, timestamp_end, elapsed_seconds
     FROM task_sheet_rows
     WHERE task_id = ? AND date >= ? AND date <= ?
       AND timestamp_start IS NOT NULL AND timestamp_start LIKE '____-__-__ __:__:__'
     ORDER BY date ASC, member_id ASC, sort_order ASC`,
    [taskId, desde, hasta],
  )
  return rows.map(toSheetIntervalRow)
}

/** Cobertura diaria de UN miembro en el rango, con su task_id (vista por usuario). */
export type TaskSheetCoverageByMemberRow = TaskSheetCoverageRow & { task_id: string }

export async function listSheetCoverageByMemberRange(
  memberId: string,
  desde: string,
  hasta: string,
): Promise<TaskSheetCoverageByMemberRow[]> {
  const rows = await query<TaskSheetCoverageByMemberRow>(
    `SELECT task_id, member_id, date, coverage_start, coverage_end
     FROM task_daily_stats
     WHERE member_id = ? AND result = 'done' AND date >= ? AND date <= ?
       AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL
     ORDER BY task_id ASC, date ASC`,
    [memberId, desde, hasta],
  )
  return rows.map((row) => ({
    task_id: row.task_id,
    member_id: row.member_id,
    date: row.date,
    coverage_start: row.coverage_start,
    coverage_end: row.coverage_end,
  }))
}

// ---------------------------------------------------------------------------
// Payload derivado de planilla (Etapa 2: la vista no escanea task_sheet_rows)
// ---------------------------------------------------------------------------

export type TaskSheetDerivedRow = {
  task_id: string
  payload: string
  gap_threshold_seconds: number
  computed_at: string
}

export async function getTaskSheetDerived(taskId: string): Promise<TaskSheetDerivedRow | undefined> {
  return queryOne<TaskSheetDerivedRow>("SELECT * FROM task_sheet_derived WHERE task_id = ?", [taskId])
}

/**
 * Upsert del derivado de UNA tarea. `computedAt` es el sello del sync que lo
 * escribió (mismo ISO que `tasks.last_synced_at`): el render lo compara para
 * decidir si el payload sirve.
 */
export async function upsertTaskSheetDerived(
  taskId: string,
  payload: string,
  gapThresholdSeconds: number,
  computedAt: string,
): Promise<void> {
  await mutate(
    `INSERT INTO task_sheet_derived (task_id, payload, gap_threshold_seconds, computed_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT (task_id) DO UPDATE SET
       payload = excluded.payload,
       gap_threshold_seconds = excluded.gap_threshold_seconds,
       computed_at = excluded.computed_at`,
    [taskId, payload, gapThresholdSeconds, computedAt],
  )
}

/** Refresh only the freshness stamp after a successful byte-identical pull. */
export async function touchTaskSheetDerivedComputedAt(
  taskId: string,
  expectedContentVersion: number,
  computedAt: string,
): Promise<void> {
  const client = await getDb()
  await client.batch(
    [
      {
        sql: `UPDATE task_sheet_derived
              SET computed_at = ?
              WHERE task_id = ?
                AND EXISTS (
                  SELECT 1 FROM tasks
                  WHERE tasks.id = ? AND tasks.sheet_content_version = ?
                )`,
        args: [computedAt, taskId, taskId, expectedContentVersion],
      },
    ],
    "write",
  )
}

// ---------------------------------------------------------------------------
// Task goals (objetivos de hoja, por usuario)
// ---------------------------------------------------------------------------

export async function insertTaskGoal(
  userId: string,
  input: {
    taskId: string
    name: string
    target: number
    type: TaskGoal["type"]
    memberIds?: string[]
    /** Período fijo (rollover diario); null = ancla dinámica. */
    startDate?: string
    endDate?: string
  },
): Promise<TaskGoal> {
  const id = randomUUID()
  const memberIds = input.memberIds && input.memberIds.length > 0 ? JSON.stringify(input.memberIds) : "[]"
  await mutate(
    "INSERT INTO task_goals (id, user_id, task_id, name, target, type, status, member_ids, start_date, end_date, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)",
    [
      id,
      userId,
      input.taskId,
      input.name,
      input.target,
      input.type,
      memberIds,
      input.startDate ?? null,
      input.endDate ?? null,
      new Date().toISOString(),
    ],
  )
  const goal = await getTaskGoal(userId, id)
  if (!goal) throw new Error(`Task goal ${id} could not be read after insert.`)
  return goal
}

export async function listTaskGoals(userId: string): Promise<TaskGoal[]> {
  const rows = await query<TaskGoalRow>(
    "SELECT * FROM task_goals WHERE user_id = ? ORDER BY created_at DESC, id ASC",
    [userId],
  )
  return rows.map(toGoal)
}

/** Todos los objetivos diarios activos de TODOS los tenants (cron rollover). */
export async function listAllActiveDailyGoals(): Promise<TaskGoal[]> {
  const rows = await query<TaskGoalRow>(
    "SELECT * FROM task_goals WHERE type = 'daily' AND status = 'active' ORDER BY created_at ASC, id ASC",
  )
  return rows.map(toGoal)
}

export async function getTaskGoal(userId: string, id: string): Promise<TaskGoal | undefined> {
  const row = await queryOne<TaskGoalRow>("SELECT * FROM task_goals WHERE user_id = ? AND id = ?", [userId, id])
  return row ? toGoal(row) : undefined
}

export async function setTaskGoalStatus(userId: string, id: string, status: TaskGoal["status"]): Promise<TaskGoal | undefined> {
  await mutate("UPDATE task_goals SET status = ? WHERE user_id = ? AND id = ?", [status, userId, id])
  return getTaskGoal(userId, id)
}

/**
 * Archiva el objetivo y SNAPSHOTEA su período (start_date/end_date). Es lo
 * que usa el rollover: sin el snapshot, el histórico se recalcularía con la
 * última fecha con datos y mostraría mal los días viejos.
 */
export async function archiveTaskGoalWithPeriod(
  userId: string,
  id: string,
  startDate: string,
  endDate: string,
): Promise<TaskGoal | undefined> {
  await mutate(
    "UPDATE task_goals SET status = 'archived', start_date = ?, end_date = ? WHERE user_id = ? AND id = ?",
    [startDate, endDate, userId, id],
  )
  return getTaskGoal(userId, id)
}

/** Edición del supervisor sobre un objetivo (nombre, meta y/o miembros). */
export async function updateTaskGoal(
  userId: string,
  id: string,
  patch: { name?: string; target?: number; memberIds?: string[] },
): Promise<TaskGoal | undefined> {
  const sets: string[] = []
  const params: Array<string | number> = []
  if (patch.name !== undefined) {
    sets.push("name = ?")
    params.push(patch.name)
  }
  if (patch.target !== undefined) {
    sets.push("target = ?")
    params.push(patch.target)
  }
  if (patch.memberIds !== undefined) {
    sets.push("member_ids = ?")
    params.push(patch.memberIds.length > 0 ? JSON.stringify(patch.memberIds) : "[]")
  }
  if (sets.length === 0) return getTaskGoal(userId, id)
  await mutate(`UPDATE task_goals SET ${sets.join(", ")} WHERE user_id = ? AND id = ?`, [...params, userId, id])
  return getTaskGoal(userId, id)
}

export async function deleteTaskGoal(userId: string, id: string): Promise<boolean> {
  const changes = await mutate("DELETE FROM task_goals WHERE user_id = ? AND id = ?", [userId, id])
  return changes > 0
}

// ---------------------------------------------------------------------------
// Date anchoring for goal periods
// ---------------------------------------------------------------------------

/** Returns the most recent date with stats for the given task and members. */
export async function getLatestStatDate(taskId: string, memberIds: string[]): Promise<string | null> {
  if (memberIds.length === 0) return null
  const placeholders = memberIds.map(() => "?").join(",")
  const row = await queryOne<{ max_date: string }>(
    `SELECT MAX(date) as max_date FROM task_daily_stats
     WHERE task_id = ? AND member_id IN (${placeholders})`,
    [taskId, ...memberIds],
  )
  return row?.max_date ?? null
}

// ---------------------------------------------------------------------------
// Elapsed-time summary (for task-item badge)
// ---------------------------------------------------------------------------

/** Global average elapsed time for all "done" rows of a task (or null if no data). */
export async function getTaskElapsedSummary(taskId: string, memberIds: string[]): Promise<{ avgElapsedSeconds: number | null }> {
  if (memberIds.length === 0) return { avgElapsedSeconds: null }
  const placeholders = memberIds.map(() => "?").join(",")
  const row = await queryOne<{ avg_elapsed: number | null }>(
    `SELECT AVG(avg_elapsed_seconds) as avg_elapsed FROM task_daily_stats
     WHERE task_id = ? AND member_id IN (${placeholders})
       AND result = 'done' AND avg_elapsed_seconds IS NOT NULL`,
    [taskId, ...memberIds],
  )
  return { avgElapsedSeconds: row?.avg_elapsed ? Math.round(row.avg_elapsed) : null }
}

// ---------------------------------------------------------------------------
// First row of the day (persistent — survives rows deleted from the sheet)
// ---------------------------------------------------------------------------

export type TaskDayFirstRow = {
  taskId: string
  memberId: string
  date: string
  timestampStart: string
  timestampEnd: string
  elapsedSeconds: number | null
  result: string
  updatedAt: string
}

/**
 * UPSERT of the day's first timed row. NEVER deletes: once a (member, date)
 * has a recorded start, later syncs only replace it with an EARLIER start —
 * so if the client deletes the first not_found row from the sheet, the
 * original start time survives and coverage stays accurate.
 */
export async function upsertTaskDayFirstRow(
  taskId: string,
  memberId: string,
  date: string,
  row: { timestampStart: string; timestampEnd: string; elapsedSeconds: number | null; result: string },
): Promise<void> {
  const existing = await queryOne<TaskDayFirstRow>(
    `SELECT * FROM task_day_first_rows WHERE task_id = ? AND member_id = ? AND date = ?`,
    [taskId, memberId, date],
  )
  // Keep the EARLIEST recorded start; ignore later starts for the same day.
  if (existing && existing.timestampStart <= row.timestampStart) return

  await mutate(
    `INSERT INTO task_day_first_rows (task_id, member_id, date, timestamp_start, timestamp_end, elapsed_seconds, result, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (task_id, member_id, date) DO UPDATE SET
       timestamp_start = excluded.timestamp_start,
       timestamp_end = excluded.timestamp_end,
       elapsed_seconds = excluded.elapsed_seconds,
       result = excluded.result,
       updated_at = excluded.updated_at`,
    [taskId, memberId, date, row.timestampStart, row.timestampEnd, row.elapsedSeconds, row.result, new Date().toISOString()],
  )
}

/** All persisted first rows of a task, for the given dates (or all if none given). */
export async function listTaskDayFirstRows(taskId: string, dates?: string[]): Promise<TaskDayFirstRow[]> {
  if (dates && dates.length === 0) return []
  const sql = dates
    ? `SELECT * FROM task_day_first_rows WHERE task_id = ? AND date IN (${dates.map(() => "?").join(",")}) ORDER BY date ASC, member_id ASC`
    : `SELECT * FROM task_day_first_rows WHERE task_id = ? ORDER BY date ASC, member_id ASC`
  const rows = await query<TaskDayFirstRow>(sql, dates ? [taskId, ...dates] : [taskId])
  return rows
}
