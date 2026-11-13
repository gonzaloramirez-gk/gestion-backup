/**
 * Contrato y normalización de una entrega de la plataforma, PUROS.
 *
 * WHY THIS FILE EXISTS
 * La misma traducción la necesitan dos mundos que no deben depender entre sí:
 * el servicio de sync (que habla HTTP/SQL con la RPC) y el repositorio que lee
 * las entregas on-demand para los agregados. Tenerla acá evita que el repo
 * importe el servicio (o al revés) solo para compartir un hash y un mapper.
 *
 * REGLA QUE NO SE PUEDE ROMPER: `event_id` es un hash de los STRINGS de
 * `captured_at`/`completed_at`. Cualquier cambio acá re-keyea el histórico y
 * rompe las justificaciones de bache, que referencian `supabase-task-<id>`.
 */

/**
 * Fila cruda de la RPC `get_task_times_from_schema` (forma real validada
 * 2026-10-27). Es una fila TAREA de la tabla propia de la iniciativa
 * (`table_name`), no un evento: `captured_at` es cuando la tarea entró a la
 * cola del agente y `completed_at` cuando la cerró.
 *
 * No trae `task_id`, `source_row_id`, `duration_seconds` ni dimensiones
 * (`track`/`bu`/`team_owner`); la normalización sintetiza lo que falta.
 * `event_id` es OPCIONAL y sólo se usa si la plataforma llegara a exponer un
 * id estable: hoy no lo hace.
 */
export type TaskTimesFromSchemaRow = {
  status?: string | null
  assignee_id?: string | null
  assignee_full_name?: string | null
  assignee_username?: string | null
  captured_at?: string | null
  completed_at?: string | null
  table_name?: string | null
  event_id?: number | null
}

/**
 * Fila interna normalizada que consume el resto del pipeline. Mantiene el
 * contrato histórico (event_id, task_id, submitted_at, duration_seconds…) para
 * que los agregados y las proyecciones no cambien.
 */
export type InitiativeTaskTimeRow = {
  event_id: number
  schema_id: string
  initiative_name: string
  task_id: string
  source_row_id?: string | null
  task_type?: string | null
  user_id?: string | null
  user_full_name?: string | null
  username: string
  /** Captura de la plataforma (inicio de la sesión/lote). */
  captured_at?: string | null
  submitted_at: string
  /** Se ignora siempre: art_date deriva de submitted_at con toArgDate. */
  submitted_date?: string
  duration_seconds: string | number
  attempt_number?: number | null
  team_owner?: string | null
  initiative_bu?: string | null
  track?: string | null
  activity?: string | null
}

/**
 * Sólo las tareas ENTREGADAS entran al tracker. `under_review` / `approved` /
 * cualquier otro estado queda afuera: es trabajo que todavía no se cerró y
 * además cambiaria de `completed_at` (y por lo tanto de id) al completarse.
 */
/** Estados que cuentan como entrega: `completed` y `approved`. */
export const DELIVERED_TASK_STATUSES = new Set<string>(["completed", "approved"])

/** @deprecated usar DELIVERED_TASK_STATUSES. Se mantiene por compatibilidad. */
export const DELIVERED_TASK_STATUS = "completed"

/** FNV-1a de 32 bits (sin BigInt: el tsconfig apunta por debajo de ES2020). */
function fnv1a32(input: string, seed: number): number {
  let hash = seed >>> 0
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash >>> 0
}

/**
 * Id estable de 52 bits (entero positivo seguro en JS y en SQLite) derivado del
 * contenido de la fila. Dos hashes de 32 bits con semillas distintas: el
 * separador NUL del join evita que ("ab","c") y ("a","bc") colisionen.
 */
export function stableTaskEventId(parts: readonly string[]): number {
  const joined = parts.join("\u0000")
  const hi = fnv1a32(joined, 0x811c9dc5)
  const lo = fnv1a32(joined, 0x9e3779b9)
  return hi * 1048576 + (lo % 1048576)
}

/**
 * Traduce una fila de `get_task_times_from_schema` al contrato interno.
 * Devuelve null cuando la fila NO es una entrega (estado distinto de
 * `completed` o `approved`, sin username o sin `completed_at` válido): esas filas se
 * descartan sin contarse como error.
 *
 * - `submitted_at` = `completed_at` (el día ART de la entrega).
 * - `duration_seconds` = `completed_at − captured_at` (span real de la tarea,
 *   sin derivar el arranque como `submitted_at − duration`).
 * - `event_id` = id del payload si existiera; si no, hash estable de
 *   `(schema, username, captured_at, completed_at)`. Es la clave del upsert
 *   incremental: la misma tarea re-sincronizada produce el mismo id.
 * - `task_id` = `supabase-task-<event_id>`: ya no hay row_id de plataforma, y
 *   el pipeline sólo lo usa como identidad de dedupe.
 * - `attempt_number` = 1: esta RPC no expone reintentos.
 */
export function normalizeDeliveredTaskRow(
  row: TaskTimesFromSchemaRow,
  schemaId: string,
): InitiativeTaskTimeRow | null {
  const status = String(row.status ?? "").trim().toLowerCase()
  if (!DELIVERED_TASK_STATUSES.has(status)) return null

  const username = String(row.assignee_username ?? "").trim()
  if (username.length === 0) return null

  const completedAt = String(row.completed_at ?? "").trim()
  if (completedAt.length === 0) return null
  // OJO: acá NO se valida que sea una fecha parseable. Una fila con
  // `completed_at` basura se deja pasar para que el filtro de `skipped` del
  // sync la cuente y la descarte con log (visibilidad > silencio).
  const completedMs = new Date(completedAt).getTime()
  const capturedAt = String(row.captured_at ?? "").trim()
  const capturedMs = new Date(capturedAt).getTime()
  const durationSeconds =
    Number.isFinite(completedMs) && Number.isFinite(capturedMs)
      ? Math.max(0, (completedMs - capturedMs) / 1000)
      : 0

  const eventId =
    typeof row.event_id === "number" && Number.isFinite(row.event_id)
      ? row.event_id
      : stableTaskEventId([schemaId, username.toLowerCase(), capturedAt, completedAt])

  return {
    event_id: eventId,
    schema_id: schemaId,
    // `table_name` (p.ej. "iniciativas_search_1p_legacy") es el único nombre
    // disponible: sólo se usa como fallback al crear el catálogo.
    initiative_name: String(row.table_name ?? "").trim(),
    task_id: `supabase-task-${eventId}`,
    source_row_id: null,
    task_type: null,
    user_id: row.assignee_id ?? null,
    user_full_name: row.assignee_full_name ?? null,
    username,
    captured_at: capturedAt.length > 0 ? capturedAt : null,
    submitted_at: completedAt,
    duration_seconds: durationSeconds,
    attempt_number: 1,
    team_owner: null,
    initiative_bu: null,
    track: null,
    activity: null,
  }
}

/** Normaliza un payload entero y descarta las filas que no son entregas. */
export function normalizeDeliveredTaskRows(
  rows: readonly TaskTimesFromSchemaRow[],
  schemaId: string,
): InitiativeTaskTimeRow[] {
  const out: InitiativeTaskTimeRow[] = []
  for (const row of rows) {
    const normalized = normalizeDeliveredTaskRow(row, schemaId)
    if (normalized) out.push(normalized)
  }
  return out
}

/**
 * Ajusta la duración de las tareas de un mismo LOTE (mismo `captured_at` por
 * schema + usuario) al orden real de procesamiento: la primera arranca en la
 * captura y cada siguiente en la entrega anterior.
 *
 * Sin esto, todas las tareas de un lote heredan la espera desde la captura
 * (`completed_at − captured_at`), así que la última puede arrastrar horas y el
 * promedio/bache del día se infla. El `event_id` NO cambia: sigue siendo el
 * hash de `captured_at`/`completed_at`.
 */
export function applySequentialBatchDurations<
  T extends {
    schema_id: string
    user_id?: string | null
    username: string
    captured_at?: string | null
    submitted_at: string
    duration_seconds: number | string
  },
>(rows: T[]): T[] {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const captured = String(row.captured_at ?? "").trim()
    if (captured.length === 0) continue
    const user = String(row.user_id ?? row.username).trim()
    const key = `${row.schema_id}\u0000${user}\u0000${captured}`
    const list = groups.get(key)
    if (list) list.push(row)
    else groups.set(key, [row])
  }

  for (const list of groups.values()) {
    if (list.length < 2) continue
    const sorted = [...list].sort(
      (a, b) => new Date(a.submitted_at).getTime() - new Date(b.submitted_at).getTime(),
    )
    let previousMs: number | null = null
    for (const row of sorted) {
      const endMs = new Date(row.submitted_at).getTime()
      if (!Number.isFinite(endMs)) continue
      const capturedMs = new Date(String(row.captured_at)).getTime()
      const startMs =
        previousMs ??
        (Number.isFinite(capturedMs)
          ? capturedMs
          : endMs - Number(row.duration_seconds) * 1000)
      row.duration_seconds = Math.max(0, (endMs - startMs) / 1000)
      previousMs = endMs
    }
  }

  return rows
}
