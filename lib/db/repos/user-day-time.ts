/**
 * Repositorio de uniones por día/iniciativa/usuario (migración 106) — el
 * agregado que evita que /analytics escanee filas crudas al render.
 *
 * Escritores: `recomputeDeliveryDaily` (plataforma, dentro de su batch),
 * el writer único de planilla (vía `replaceSheetUserDayTime`) y los backfills
 * de boot. Lectores: las vistas de /analytics (por iniciativa y por usuario).
 */
import type { InStatement } from "@libsql/client"

import { getDb } from "../connection"
import { query } from "../query"
import type { UserDayTimeRow } from "@/lib/domain/user-day-time"

export type UserDayTimeDbRow = {
  art_date: string
  source: "sheet" | "supabase"
  scope_id: string
  user_key: string
  union_seconds: number
  intervals_json: string
  /** NULL = fila previa a la migración 114 (el lector deriva el neto). */
  net_seconds: number | null
  net_intervals_json: string | null
  /** NULL = fila previa a la 116 o planilla (el lector cae al crudo). */
  effective_union_seconds: number | null
  effective_intervals_json: string | null
  net_effective_seconds: number | null
  net_effective_intervals_json: string | null
}

const INSERT_SQL = `INSERT INTO initiative_user_time_days
  (art_date, source, scope_id, user_key, union_seconds, intervals_json, net_seconds, net_intervals_json, computed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`

function toDbRow(row: UserDayTimeDbRow): UserDayTimeDbRow {
  return {
    art_date: row.art_date,
    source: row.source === "sheet" ? "sheet" : "supabase",
    scope_id: row.scope_id,
    user_key: row.user_key,
    union_seconds: Number(row.union_seconds),
    intervals_json: row.intervals_json,
    net_seconds: row.net_seconds === null || row.net_seconds === undefined ? null : Number(row.net_seconds),
    net_intervals_json: row.net_intervals_json ?? null,
    effective_union_seconds:
      row.effective_union_seconds === null || row.effective_union_seconds === undefined ? null : Number(row.effective_union_seconds),
    effective_intervals_json: row.effective_intervals_json ?? null,
    net_effective_seconds:
      row.net_effective_seconds === null || row.net_effective_seconds === undefined ? null : Number(row.net_effective_seconds),
    net_effective_intervals_json: row.net_effective_intervals_json ?? null,
  }
}

function insertStatements(rows: ReadonlyArray<UserDayTimeRow>, computedAt: string): InStatement[] {
  return rows.map((row) => ({
    sql: INSERT_SQL,
    args: [
      row.artDate,
      row.source,
      row.scopeId,
      row.userKey,
      Math.max(0, Math.trunc(row.unionSeconds)),
      row.intervalsJson,
      Math.max(0, Math.trunc(row.netSeconds)),
      row.netIntervalsJson,
      computedAt,
    ],
  }))
}

/**
 * Reemplaza (DELETE + INSERT en un batch) las uniones de planilla de UNA tarea
 * en las fechas dadas — el writer único de stats la llama tras reescribir sus
 * stats, así que el agregado nunca queda desfasado de las filas.
 */
export async function replaceSheetUserDayTime(
  scopeId: string,
  dates: readonly string[],
  rows: ReadonlyArray<UserDayTimeRow>,
): Promise<void> {
  if (dates.length === 0) return
  const client = await getDb()
  const computedAt = new Date().toISOString()
  const placeholders = dates.map(() => "?").join(", ")
  const statements: InStatement[] = [
    {
      sql: `DELETE FROM initiative_user_time_days
            WHERE source = 'sheet' AND scope_id = ? AND art_date IN (${placeholders})`,
      args: [scopeId, ...dates],
    },
    ...insertStatements(rows, computedAt),
  ]
  await client.batch(statements, "write")
}

export const EFFECTIVE_UPDATE_SQL = `UPDATE initiative_user_time_days
  SET effective_union_seconds = ?, effective_intervals_json = ?,
      net_effective_seconds = ?, net_effective_intervals_json = ?
  WHERE art_date = ? AND source = 'supabase' AND scope_id = ? AND user_key = ?`

/**
 * Reescribe las columnas EFECTIVAS (migración 116) de las fechas dadas.
 *
 * Primero las deja en NULL: una fila cuyos tramos quedaron totalmente cubiertos
 * por otra iniciativa ya no aparece en el fold y no debe conservar el valor
 * viejo. Después escribe las filas recalculadas. Idempotente.
 */
export async function replaceEffectiveUserDayTime(
  dates: readonly string[],
  rows: ReadonlyArray<UserDayTimeRow>,
): Promise<void> {
  const unique = [...new Set(dates)]
  if (unique.length === 0) return
  const client = await getDb()
  const placeholders = unique.map(() => "?").join(", ")
  const clear: InStatement = {
    sql: `UPDATE initiative_user_time_days
          SET effective_union_seconds = NULL, effective_intervals_json = NULL,
              net_effective_seconds = NULL, net_effective_intervals_json = NULL
          WHERE source = 'supabase' AND art_date IN (${placeholders})`,
    args: [...unique],
  }
  const updates: InStatement[] = rows.map((row) => ({
    sql: EFFECTIVE_UPDATE_SQL,
    args: [
      Math.max(0, Math.trunc(row.unionSeconds)),
      row.intervalsJson,
      Math.max(0, Math.trunc(row.netSeconds)),
      row.netIntervalsJson,
      row.artDate,
      row.scopeId,
      row.userKey,
    ],
  }))
  if (updates.length === 0) {
    await client.batch([clear], "write")
    return
  }
  for (let i = 0; i < updates.length; i += 500) {
    const chunk = updates.slice(i, i + 500)
    await client.batch(i === 0 ? [clear, ...chunk] : chunk, "write")
  }
}

/** Uniones de UNA iniciativa (plataforma o planilla) en el rango. */export async function listUserDayTimeByScope(
  desde: string,
  hasta: string,
  scopeId: string,
): Promise<UserDayTimeDbRow[]> {
  const rows = await query<UserDayTimeDbRow>(
    `SELECT art_date, source, scope_id, user_key, union_seconds, intervals_json, net_seconds, net_intervals_json,
            effective_union_seconds, effective_intervals_json, net_effective_seconds, net_effective_intervals_json
     FROM initiative_user_time_days
     WHERE scope_id = ? AND art_date >= ? AND art_date <= ?
     ORDER BY art_date ASC, user_key ASC`,
    [scopeId, desde, hasta],
  )
  return rows.map(toDbRow)
}

/** Uniones de UN usuario (por sus claves) en el rango, para UNA fuente. */
export async function listUserDayTimeForUser(
  desde: string,
  hasta: string,
  source: "sheet" | "supabase",
  userKeys: readonly string[],
): Promise<UserDayTimeDbRow[]> {
  const unique = [...new Set(userKeys.map((key) => key.trim()).filter((key) => key.length > 0))]
  if (unique.length === 0) return []
  const placeholders = unique.map(() => "?").join(", ")
  const rows = await query<UserDayTimeDbRow>(
    `SELECT art_date, source, scope_id, user_key, union_seconds, intervals_json, net_seconds, net_intervals_json,
            effective_union_seconds, effective_intervals_json, net_effective_seconds, net_effective_intervals_json
     FROM initiative_user_time_days
     WHERE source = ? AND user_key IN (${placeholders}) AND art_date >= ? AND art_date <= ?
     ORDER BY art_date ASC, scope_id ASC`,
    [source, ...unique, desde, hasta],
  )
  return rows.map(toDbRow)
}

/** Pares (fuente, iniciativa, usuario) DISTINTOS con actividad en el rango —
 *  insumo del selector inteligente de /analytics (qué trabajó quién). */
export type UserDayTimePairRow = {
  source: "sheet" | "supabase"
  scope_id: string
  user_key: string
}

export async function listUserDayTimePairsInRange(
  desde: string,
  hasta: string,
): Promise<UserDayTimePairRow[]> {
  const rows = await query<UserDayTimePairRow>(
    `SELECT DISTINCT source, scope_id, user_key
     FROM initiative_user_time_days
     WHERE art_date >= ? AND art_date <= ?
     ORDER BY source ASC, scope_id ASC, user_key ASC`,
    [desde, hasta],
  )
  return rows.map((row) => ({
    source: row.source === "sheet" ? "sheet" : "supabase",
    scope_id: row.scope_id,
    user_key: row.user_key,
  }))
}

/** Fila de rango completo con intervalos + watermark — insumo del contrato
 *  de tiempos exclusivos (`/api/analytics/daily`): TODAS las uniones del rango
 *  en UNA lectura (bounded: personas × días × iniciativas ≈ cientos de filas). */
export type UserDayTimeRangeRow = UserDayTimeDbRow & { computed_at: string }

export async function listUserDayTimeInRange(
  desde: string,
  hasta: string,
): Promise<UserDayTimeRangeRow[]> {
  const rows = await query<UserDayTimeRangeRow>(
    `SELECT art_date, source, scope_id, user_key, union_seconds, intervals_json, net_seconds, net_intervals_json,
            effective_union_seconds, effective_intervals_json, net_effective_seconds, net_effective_intervals_json, computed_at
     FROM initiative_user_time_days
     WHERE art_date >= ? AND art_date <= ?
     ORDER BY art_date ASC, source ASC, scope_id ASC, user_key ASC`,
    [desde, hasta],
  )
  return rows.map((row) => ({
    ...toDbRow(row),
    computed_at: String(row.computed_at ?? ""),
  }))
}
