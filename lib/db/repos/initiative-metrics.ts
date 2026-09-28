/**
 * Repositorio de métricas por iniciativa/usuario (migración 084, rework-baches
 * T6.1/T6.2).
 *
 * La tabla es DESCARTABLE y auto-sanable: el worker la recomputa ENTERA por
 * iniciativa en cada sync (M3.2), así que no hay UPDATE incremental ni
 * backfill histórico. `replaceInitiativeUserMetrics` borra e inserta en UN
 * batch atómico (`client.batch`, nunca `transaction()`: conexión huérfana en
 * libsql) — re-correr con los mismos datos deja filas byte-idénticas y sin
 * duplicados (M3.1, PK (initiative_id, user_key)).
 *
 * `initiative_id` es el schema_id de Supabase o la clave unificada de la tarea
 * de planilla (`sheets:<taskId>`), y `source` ('sheet' | 'supabase') registra
 * de dónde salió la fila.
 *
 * Patrón del repo: rows snake_case, dominio camelCase.
 */
import type { InStatement } from "@libsql/client"

import { getDb } from "../connection"
import { query } from "../query"
import type { InitiativeUserMetricsRow } from "../schema"

export type InitiativeMetricSource = "sheet" | "supabase"

export type InitiativeUserMetric = {
  initiativeId: string
  userKey: string
  source: InitiativeMetricSource
  tasksDone: number
  sumTaskSeconds: number
  avgTaskSeconds: number
  bacheSeconds: number
  bacheDays: number
  avgBacheSeconds: number
  computedAt: string
}

export type UpsertInitiativeUserMetricInput = {
  /** Clave normalizada del usuario (username RPC) o memberId de planilla. */
  userKey: string
  source: InitiativeMetricSource
  tasksDone: number
  sumTaskSeconds: number
  avgTaskSeconds: number
  bacheSeconds: number
  bacheDays: number
  avgBacheSeconds: number
  /** Sello del cómputo; ausente = ahora. */
  computedAt?: string
}

const INSERT_SQL = `INSERT INTO initiative_user_metrics
  (initiative_id, user_key, source, tasks_done, sum_task_seconds, avg_task_seconds,
   bache_seconds, bache_days, avg_bache_seconds, computed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`

/**
 * Recomputa y persiste TODAS las métricas de UNA iniciativa en UN solo batch
 * (M1.1/M3.2): DELETE de las filas de la iniciativa + INSERT de las frescas.
 * Un fallo de la iniciativa no toca a las demás.
 */
export async function replaceInitiativeUserMetrics(
  initiativeId: string,
  inputs: readonly UpsertInitiativeUserMetricInput[],
): Promise<void> {
  const client = await getDb()
  const computedAt = new Date().toISOString()
  const statements: InStatement[] = [
    {
      sql: "DELETE FROM initiative_user_metrics WHERE initiative_id = ?",
      args: [initiativeId],
    },
    ...inputs.map((input) => ({
      sql: INSERT_SQL,
      args: [
        initiativeId,
        input.userKey,
        input.source,
        Math.max(0, Math.trunc(input.tasksDone)),
        Math.max(0, Math.trunc(input.sumTaskSeconds)),
        input.avgTaskSeconds,
        Math.max(0, Math.trunc(input.bacheSeconds)),
        Math.max(0, Math.trunc(input.bacheDays)),
        input.avgBacheSeconds,
        input.computedAt ?? computedAt,
      ],
    })),
  ]
  await client.batch(statements, "write")
}

function toMetric(row: InitiativeUserMetricsRow): InitiativeUserMetric {
  return {
    initiativeId: row.initiative_id,
    userKey: row.user_key,
    source: row.source === "sheet" ? "sheet" : "supabase",
    tasksDone: Number(row.tasks_done),
    sumTaskSeconds: Number(row.sum_task_seconds),
    avgTaskSeconds: Number(row.avg_task_seconds),
    bacheSeconds: Number(row.bache_seconds),
    bacheDays: Number(row.bache_days),
    avgBacheSeconds: Number(row.avg_bache_seconds),
    computedAt: row.computed_at,
  }
}

/** Métricas persistidas de UNA iniciativa (lectura por PK/índice, sin agregar). */
export async function listInitiativeUserMetrics(
  initiativeId: string,
): Promise<InitiativeUserMetric[]> {
  const rows = await query<InitiativeUserMetricsRow>(
    "SELECT * FROM initiative_user_metrics WHERE initiative_id = ? ORDER BY user_key ASC",
    [initiativeId],
  )
  return rows.map(toMetric)
}

/**
 * Métricas de VARIAS iniciativas en UNA query (la vista carga un conjunto).
 * Lista vacía ⇒ sin query.
 */
export async function listInitiativeUserMetricsByInitiatives(
  initiativeIds: readonly string[],
): Promise<InitiativeUserMetric[]> {
  if (initiativeIds.length === 0) return []
  const rows = await query<InitiativeUserMetricsRow>(
    `SELECT * FROM initiative_user_metrics
     WHERE initiative_id IN (${initiativeIds.map(() => "?").join(", ")})
     ORDER BY initiative_id ASC, user_key ASC`,
    [...initiativeIds],
  )
  return rows.map(toMetric)
}
