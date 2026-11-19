/**
 * Repositorio de buckets de exceso por período (migración 082, rework-baches
 * T4.2 / D1).
 *
 * Un bucket es la unidad de exceso acumulado por (persona, tarea, fecha,
 * período). Desde 2026-11-19 no hay tope: `cap_seconds` queda en 0 para las
 * filas nuevas y las viejas conservan 3600. La clave natural del upsert es
 * (task_id, scope_key, bucket_date, period): re-escribir la misma tupla
 * actualiza el valor, nunca duplica (idempotente por corrida).
 *
 * `scope_key` unifica el anclaje de origen (`member:<id>` para planilla,
 * `person:<id>` para Supabase), espejo del doble anclaje de
 * `gap_justifications` (065/066).
 *
 * Patrón del repo: rows snake_case, dominio camelCase, batch atómico vía
 * `client.batch()` (NUNCA `transaction()`: conexión huérfana en libsql).
 */
import { randomUUID } from "node:crypto"
import type { InStatement } from "@libsql/client"

import { getDb } from "../connection"
import { query } from "../query"
import { type ExcessPeriod } from "@/lib/domain/baches"
import type { GapExcessBucketRow } from "../schema"

export type GapExcessBucket = {
  id: string
  /** `member:<memberId>` (planilla) | `person:<personId>` (Supabase). */
  scopeKey: string
  taskId: string
  /** YYYY-MM-DD (wall-clock local de la planilla / art_date de plataforma). */
  bucketDate: string
  period: ExcessPeriod
  /** Exceso acumulado del período (nunca supera `capSeconds`). */
  excessSeconds: number
  capSeconds: number
  computedAt: string
}

export type UpsertGapExcessBucketInput = {
  scopeKey: string
  taskId: string
  bucketDate: string
  period: ExcessPeriod
  excessSeconds: number
  /** Tope con el que se calculó la fila. 0 = sin tope (desde 2026-11-19); las viejas conservan 3600. */
  capSeconds?: number
  computedAt?: string
}

/**
 * scope_key canónico del bucket. La persona manda sobre el member (mismo
 * criterio que el anclaje de justificaciones): Supabase ancla por `person:<id>`
 * y planilla por `member:<id>`.
 */
export function gapExcessScopeKey(scope: { memberId?: string | null; personId?: string | null }): string {
  const personId = scope.personId?.trim()
  if (personId) return `person:${personId}`
  const memberId = scope.memberId?.trim()
  if (!memberId) throw new Error("gap-excess: scope_key requiere memberId o personId.")
  return `member:${memberId}`
}

const UPSERT_SQL = `INSERT INTO gap_excess_buckets
  (id, scope_key, task_id, bucket_date, period, excess_seconds, cap_seconds, computed_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT (task_id, scope_key, bucket_date, period) DO UPDATE SET
    excess_seconds = excluded.excess_seconds,
    cap_seconds = excluded.cap_seconds,
    computed_at = excluded.computed_at`

/**
 * Upsert en batch ATÓMICO (chunks de 500) vía `client.batch()`: 1 roundtrip
 * por chunk en vez de 1 por bucket, sin duplicar filas (unique de la 082).
 *
 * Superficie de repo para SEED/lectura de pruebas y futuros consumidores: el
 * writer de producción no la usa (reemplaza por (task, fecha) con
 * `replaceGapExcessBucketsForTaskDates`, semántica DELETE+INSERT). Se conserva
 * como primitiva idempotente cubierta por `tests/gap-excess-buckets.test.ts`.
 */
export async function upsertGapExcessBuckets(
  inputs: readonly UpsertGapExcessBucketInput[],
): Promise<void> {
  if (inputs.length === 0) return
  const client = await getDb()
  for (let i = 0; i < inputs.length; i += 500) {
    const statements: InStatement[] = inputs.slice(i, i + 500).map((input) => ({
      sql: UPSERT_SQL,
      args: [
        randomUUID(),
        input.scopeKey,
        input.taskId,
        input.bucketDate,
        input.period,
        Math.max(0, Math.trunc(input.excessSeconds)),
        input.capSeconds ?? 0,
        input.computedAt ?? new Date().toISOString(),
      ],
    }))
    await client.batch(statements, "write")
  }
}

/**
 * Statements de reemplazo de los buckets de UNA tarea para las FECHAS dadas:
 * DELETE por (task_id, bucket_date) + INSERT de los frescos. Fuente ÚNICA de
 * la sentencia (rework-baches F6.5) para que el writer de planilla y la
 * mantención del agregado de plataforma puedan montarla en SU batch (1 batch
 * por sync) sin duplicar el SQL. Fechas vacías ⇒ lista vacía.
 */
export function gapExcessBucketStatements(
  taskId: string,
  bucketDates: readonly string[],
  inputs: readonly UpsertGapExcessBucketInput[],
): InStatement[] {
  const dates = [...new Set(bucketDates.filter((date) => typeof date === "string" && date.length > 0))]
  if (dates.length === 0) return []
  const placeholders = dates.map(() => "?").join(", ")
  return [
    {
      sql: `DELETE FROM gap_excess_buckets WHERE task_id = ? AND bucket_date IN (${placeholders})`,
      args: [taskId, ...dates],
    },
    ...inputs.map((input) => ({
      sql: UPSERT_SQL,
      args: [
        randomUUID(),
        input.scopeKey,
        input.taskId,
        input.bucketDate,
        input.period,
        Math.max(0, Math.trunc(input.excessSeconds)),
        input.capSeconds ?? 0,
        input.computedAt ?? new Date().toISOString(),
      ],
    })),
  ]
}

/**
 * Reemplaza los buckets de UNA tarea para las FECHAS dadas en UN batch
 * (rework-baches T6.4): DELETE por (task_id, bucket_date) + INSERT de los
 * frescos. Es el call site del writer de planilla — re-sincronizar una fecha
 * que quedó sin exceso borra su bucket viejo (nunca queda un valor rancio), y
 * re-correr con los mismos datos no duplica (unique de la 082). Fechas vacías
 * ⇒ no escribe nada.
 */
export async function replaceGapExcessBucketsForTaskDates(
  taskId: string,
  bucketDates: readonly string[],
  inputs: readonly UpsertGapExcessBucketInput[],
): Promise<void> {
  const statements = gapExcessBucketStatements(taskId, bucketDates, inputs)
  if (statements.length === 0) return
  const client = await getDb()
  await client.batch(statements, "write")
}

function toGapExcessBucket(row: GapExcessBucketRow): GapExcessBucket {
  return {
    id: row.id,
    scopeKey: row.scope_key,
    taskId: row.task_id,
    bucketDate: row.bucket_date,
    // El writer solo persiste los dos períodos del dominio; el cast evita
    // inventar un fallback silencioso que enmascare datos corruptos.
    period: row.period as ExcessPeriod,
    excessSeconds: Number(row.excess_seconds),
    capSeconds: Number(row.cap_seconds),
    computedAt: row.computed_at,
  }
}

/**
 * Buckets de un rango de fechas (opcionalmente acotado a ciertas tareas).
 *
 * Hoy solo la consumen las pruebas (lectura de verificación del writer); NO
 * alimenta ninguna vista: el overview de exceso calcula EN VIVO y no lee la
 * 082 (ver `docs/architecture.md`, forward-only). Se conserva como superficie
 * de lectura del repo.
 */
export async function listGapExcessBucketsByRange(
  desde: string,
  hasta: string,
  taskIds?: readonly string[],
): Promise<GapExcessBucket[]> {
  if (taskIds && taskIds.length === 0) return []
  const filters = ["bucket_date BETWEEN ? AND ?"]
  const args: Array<string> = [desde, hasta]
  if (taskIds && taskIds.length > 0) {
    filters.push(`task_id IN (${taskIds.map(() => "?").join(",")})`)
    args.push(...taskIds)
  }
  const rows = await query<GapExcessBucketRow>(
    `SELECT * FROM gap_excess_buckets
     WHERE ${filters.join(" AND ")}
     ORDER BY bucket_date ASC, task_id ASC, scope_key ASC,
       CASE period WHEN 'morning' THEN 0 ELSE 1 END`,
    args,
  )
  return rows.map(toGapExcessBucket)
}
