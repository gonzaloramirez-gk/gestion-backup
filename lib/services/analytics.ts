/**
 * Analytics service — explota los datos de planillas que ya se persisten en
 * cada sync (task_daily_stats + task_sheet_rows) para una vista de gestión:
 * evolución diaria navegable por semana, ritmo por hora (promedio o por
 * fecha) y cobertura de jornada.
 *
 * Además trae el panel plataforma (getInitiativeAnalytics): series y
 * matching sobre las entregas Supabase de iniciativas
 * (initiative_deliveries), reutilizando el pipeline de seguimiento
 * (deduplicación de intentos + preloadRpcMatches).
 *
 * Todas las consultas son de solo lectura.
 */
import { query } from "@/lib/db/query-switch"
import {
  listDeliveriesByRange,
  listDeliveriesByRangeAndSchema,
  listDeliveryDailyByRange,
} from "@/lib/db/repos/initiatives-switch"
import type { InitiativeDeliveryDailyRow, InitiativeDeliveryRow } from "@/lib/db/schema"
import { deliveryMsOf } from "@/lib/domain/delivery-daily"
import { dedupeDeliveries, normalizeDeliveryUsername } from "@/lib/domain/seguimiento"
import { preloadRpcMatches, rpcEmailOf, type RpcMatch } from "@/lib/services/seguimiento"

// ---------------------------------------------------------------------------
// Tipos de salida
// ---------------------------------------------------------------------------

/** Un día de la serie: totales de la tarea (done) sobre ese día. */
export type DailyPoint = {
  date: string
  doneCount: number
  totalGapSeconds: number
  avgElapsedSeconds: number | null
}

/** Ritmo por hora del día: cuántas tareas arrancan en cada hora (9-17). */
export type HourlyRhythm = {
  hour: number
  starts: number
}

/** Cobertura promedio de jornada por miembro. */
export type CoverageByMember = {
  memberId: string
  memberName: string
  avgStartSeconds: number | null
  avgEndSeconds: number | null
  daysWithCoverage: number
}

/** Cobertura cruda de un día puntual: a qué hora arrancó y finalizó. */
export type DailyCoverage = {
  memberId: string
  memberName: string
  date: string
  startSeconds: number | null
  endSeconds: number | null
}

export type TaskAnalytics = {
  /** Serie por día (result = done): el cliente navega por semanas. */
  daily: DailyPoint[]
  /** Ritmo por hora por fecha: el cliente calcula promedio o elige un día. */
  hourlyByDate: Record<string, HourlyRhythm[]>
  coverage: CoverageByMember[]
  /** Cobertura cruda por día (misma fuente que el promedio). */
  dailyCoverage: DailyCoverage[]
  /** Miembros con cobertura (para leyendas/filtros). */
  memberIds: string[]
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type DailyStatRow = {
  member_id: string
  date: string
  count: number
  avg_elapsed_seconds: number | null
  total_gap_seconds: number
  coverage_start: string | null
  coverage_end: string | null
}

/** "YYYY-MM-DD HH:MM:SS" → segundos dentro del día; NaN si no parsea. */
function secondsOfDay(timestamp: string | null): number | null {
  if (!timestamp) return null
  const match = timestamp.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2}):(\d{2})$/)
  if (!match) return null
  return Number(match[2]) * 3600 + Number(match[3]) * 60 + Number(match[4])
}

/**
 * SQLite caps bound variables per statement. A celula is small (tens of
 * members), but the roster is global; above the cap we skip the push-down and
 * keep the JS filter, so the result is identical either way.
 */
const MAX_MEMBER_ID_PARAMS = 900

/**
 * Appends ` AND member_id IN (?, ...)` to `params` for the optional celula
 * filter and returns the SQL fragment (`""` when there is nothing to push
 * down). `memberIds` is undefined for the PM "Todas" view. Callers still keep
 * their JS `memberIds.has(...)` filter, so the output is unchanged; pushing the
 * filter into SQL just stops reading the rows the JS filter would discard.
 */
function memberIdClause(memberIds: Set<string> | undefined, params: string[]): string {
  if (!memberIds || memberIds.size === 0 || memberIds.size > MAX_MEMBER_ID_PARAMS) return ""
  const ids = [...memberIds]
  params.push(...ids)
  return ` AND member_id IN (${ids.map(() => "?").join(", ")})`
}

// ---------------------------------------------------------------------------
// Consultas
// ---------------------------------------------------------------------------

/**
 * Serie DIARIA desde task_daily_stats (result = done): un punto por fecha
 * con el total de la tarea, gaps y tiempo promedio. El cliente agrupa por
 * semana para navegar lunes-viernes. `memberIds` opcional recorta a los
 * members de una célula (analíticas por célula del supervisor).
 *
 * ORDER BY date, rowid preserves the row order the previous plan produced
 * (idx_task_daily_stats_result_date yields date + rowid): `avgElapsedSeconds`
 * is a running pairwise mean, so its value depends on that order. Do NOT
 * reorder or add a covering index for this query without re-checking it.
 */
async function queryDailySeries(taskId: string, memberIds?: Set<string>): Promise<DailyPoint[]> {
  // Empty celula: the JS filter would drop every row; return early instead of
  // scanning the whole task.
  if (memberIds && memberIds.size === 0) return []
  const params = [taskId]
  const memberClause = memberIdClause(memberIds, params)
  const rows = await query<DailyStatRow>(
    `SELECT member_id, date, count, avg_elapsed_seconds, total_gap_seconds
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done'${memberClause}
     ORDER BY date ASC, rowid ASC`,
    params,
  )
  const byDate = new Map<string, DailyPoint>()
  for (const row of rows) {
    if (memberIds && !memberIds.has(row.member_id)) continue
    let point = byDate.get(row.date)
    if (!point) {
      point = { date: row.date, doneCount: 0, totalGapSeconds: 0, avgElapsedSeconds: null }
      byDate.set(row.date, point)
    }
    point.doneCount += row.count
    point.totalGapSeconds += row.total_gap_seconds
    // Promedio simple entre días-miembro (cada fila es un día-miembro).
    const avg = row.avg_elapsed_seconds
    if (avg !== null) {
      point.avgElapsedSeconds = point.avgElapsedSeconds === null ? avg : (point.avgElapsedSeconds + avg) / 2
    }
  }
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date))
}

/** Histograma de inicios por hora del día (9-17) desde el agregado precomputado. */
const WORK_START_HOUR = 9
const WORK_END_HOUR = 17 // inclusive

/**
 * Ritmo por hora por fecha, leído del agregado `task_hourly_starts` (~10k
 * filas) en lugar de un GROUP BY sobre `task_sheet_rows` (~109k). El agregado
 * se deriva con la MISMA expresión SQL que la query raw reemplazada
 * (`hour = CAST(substr(timestamp_start, 12, 2) AS INTEGER)`, filtro
 * `timestamp_start IS NOT NULL`), así que el resultado es idéntico.
 *
 * `ORDER BY date ASC, hour ASC` reproduce el orden de inserción del `Record`
 * de la query raw (su GROUP BY + ORDER BY date/hour). No reordenar: el
 * `JSON.stringify` de la salida debe quedar byte-idéntico (gate duro).
 */
async function queryHourlyByDate(taskId: string, memberIds?: Set<string>): Promise<Record<string, HourlyRhythm[]>> {
  if (memberIds && memberIds.size === 0) return {}
  const params = [taskId]
  const memberClause = memberIdClause(memberIds, params)
  const rows = await query<{ member_id: string; date: string; hour: number; starts: number }>(
    `SELECT member_id, date, hour, starts
     FROM task_hourly_starts
     WHERE task_id = ?${memberClause}
     ORDER BY date ASC, hour ASC`,
    params,
  )

  const byDate = new Map<string, Map<number, number>>()
  for (const row of rows) {
    if (memberIds && !memberIds.has(row.member_id)) continue
    let byHour = byDate.get(row.date)
    if (!byHour) {
      byHour = new Map()
      byDate.set(row.date, byHour)
    }
    byHour.set(row.hour, (byHour.get(row.hour) ?? 0) + row.starts)
  }

  const result: Record<string, HourlyRhythm[]> = {}
  for (const [date, byHour] of byDate) {
    const series: HourlyRhythm[] = []
    for (let h = WORK_START_HOUR; h <= WORK_END_HOUR; h++) {
      series.push({ hour: h, starts: byHour.get(h) ?? 0 })
    }
    result[date] = series
  }
  return result
}

/** Cobertura promedio (inicio/fin de jornada) por miembro. */
async function queryCoverage(taskId: string, memberNameById: Map<string, string>, memberIds?: Set<string>): Promise<CoverageByMember[]> {
  if (memberIds && memberIds.size === 0) return []
  const params = [taskId]
  const memberClause = memberIdClause(memberIds, params)
  const rows = await query<{
    member_id: string
    start_sec: number | null
    end_sec: number | null
    days: number
  }>(
    {
      // Postgres AVG() returns numeric and COUNT() returns bigint (both as
      // strings); cast them to float8/int for numeric parity with libsql.
      libsql: `SELECT member_id,
            AVG(CASE WHEN coverage_start IS NOT NULL
                     THEN CAST(substr(coverage_start, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_start, 15, 2) AS INTEGER) * 60
                     ELSE NULL END) AS start_sec,
            AVG(CASE WHEN coverage_end IS NOT NULL
                     THEN CAST(substr(coverage_end, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_end, 15, 2) AS INTEGER) * 60
                     ELSE NULL END) AS end_sec,
            COUNT(*) AS days
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL${memberClause}
     GROUP BY member_id
     ORDER BY member_id ASC`,
      supabase: `SELECT member_id,
            AVG(CASE WHEN coverage_start IS NOT NULL
                     THEN CAST(substr(coverage_start, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_start, 15, 2) AS INTEGER) * 60
                     ELSE NULL END)::float8 AS start_sec,
            AVG(CASE WHEN coverage_end IS NOT NULL
                     THEN CAST(substr(coverage_end, 12, 2) AS INTEGER) * 3600
                        + CAST(substr(coverage_end, 15, 2) AS INTEGER) * 60
                     ELSE NULL END)::float8 AS end_sec,
            COUNT(*)::int AS days
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL${memberClause}
     GROUP BY member_id
     ORDER BY member_id ASC`,
    },
    params,
  )

  return rows
    .filter((row) => !memberIds || memberIds.has(row.member_id))
    .map((row) => ({
      memberId: row.member_id,
      memberName: memberNameById.get(row.member_id) ?? "Miembro eliminado",
      avgStartSeconds: row.start_sec === null ? null : Math.round(row.start_sec),
      avgEndSeconds: row.end_sec === null ? null : Math.round(row.end_sec),
      daysWithCoverage: row.days,
    }))
}

/** Cobertura cruda día a día: para cada (miembro, fecha) el inicio y fin reales. */
async function queryDailyCoverage(taskId: string, memberNameById: Map<string, string>, memberIds?: Set<string>): Promise<DailyCoverage[]> {
  if (memberIds && memberIds.size === 0) return []
  const params = [taskId]
  const memberClause = memberIdClause(memberIds, params)
  const rows = await query<{
    member_id: string
    date: string
    coverage_start: string | null
    coverage_end: string | null
  }>(
    `SELECT member_id, date, coverage_start, coverage_end
     FROM task_daily_stats
     WHERE task_id = ? AND result = 'done' AND coverage_start IS NOT NULL AND coverage_end IS NOT NULL${memberClause}
     ORDER BY date DESC, member_id ASC`,
    params,
  )
  return rows
    .filter((row) => !memberIds || memberIds.has(row.member_id))
    .map((row) => ({
      memberId: row.member_id,
      memberName: memberNameById.get(row.member_id) ?? "Miembro eliminado",
      date: row.date,
      startSeconds: secondsOfDay(row.coverage_start),
      endSeconds: secondsOfDay(row.coverage_end),
    }))
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Analíticas completas de una tarea con planilla. `members` se usa para
 * resolver nombres de miembro (el mismo mapeo que el detalle de tarea).
 * Acepta el roster GLOBAL (GlobalMember) — la cobertura consulta stats de
 * todas las células de la tarea, así que el roster per-tenant dejaría
 * "Miembro eliminado" para la gente de otros supervisores.
 *
 * `celula` opcional recorta todas las series a los members de esa célula
 * (analíticas por célula — default del supervisor: su propia célula).
 */
export async function getTaskAnalytics(
  taskId: string,
  members: Array<{ id: string; name: string; celula?: string | null }>,
  celula?: string | null,
): Promise<TaskAnalytics> {
  const memberNameById = new Map(members.map((m) => [m.id, m.name]))
  const memberIds = celula ? new Set(members.filter((m) => m.celula === celula).map((m) => m.id)) : undefined
  const [daily, hourlyByDate, coverage, dailyCoverage] = await Promise.all([
    queryDailySeries(taskId, memberIds),
    queryHourlyByDate(taskId, memberIds),
    queryCoverage(taskId, memberNameById, memberIds),
    queryDailyCoverage(taskId, memberNameById, memberIds),
  ])

  const memberIdsWithCoverage = [...new Set(coverage.map((c) => c.memberId))]

  return { daily, hourlyByDate, coverage, dailyCoverage, memberIds: memberIdsWithCoverage }
}

export { secondsOfDay }

// ---------------------------------------------------------------------------
// Iniciativas (plataforma — Supabase)
// ---------------------------------------------------------------------------

/**
 * Un día de la serie de entregas de iniciativas. La deduplicación es la
 * misma que seguimiento: 1 por (miembro, schema_id, task_id) del día
 * (gana el mayor attempt_number); los intentos extra son reintentos,
 * nunca entregas.
 */
export type InitiativeDailyPoint = {
  date: string
  doneCount: number
  /** Promedio de las duraciones DEDUPLICADAS del día; null sin entregas. */
  avgElapsedSeconds: number | null
  /** Filas crudas − deduplicadas. */
  retryCount: number
}

/**
 * Totales del rango por usuario RPC, con el matching del pipeline de
 * seguimiento (vínculo manual → email exacto → fallback canónico). Sin
 * roster: el panel es global — lo que entregó la plataforma, sin filtro
 * por célula (el filtro de célula de /analytics es de las planillas).
 */
export type InitiativeMemberStats = {
  /** Clave normalizada (trim + lowercase), igual que el groupBy de seguimiento. */
  rpcUsername: string
  /** personId del match (email/canónico/manual); null = sin vincular. */
  memberId: string | null
  displayName: string
  email: string
  matchVia: "email" | "canonical" | "manual" | null
  /** Tareas deduplicadas: 1 por (día, schema_id, task_id) — la misma
   *  tarea en días distintos cuenta dos veces (trabajo diario distinto). */
  tasks: number
  /** Promedio ponderado de las duraciones deduplicadas. */
  avgElapsedSeconds: number | null
  retries: number
  /** Días con al menos una entrega deduplicada. */
  daysActive: number
  /** submitted_at crudo de la última entrega (MAX comparado en ms). */
  lastActivity: string | null
}

/** Desglose por iniciativa (schema_id) sobre las entregas deduplicadas. */
export type InitiativeBreakdown = {
  schemaId: string
  /** Nombre del catálogo (JOIN initiatives); fallback: el schema_id. */
  initiativeName: string
  doneCount: number
  avgElapsedSeconds: number | null
  retryCount: number
}

/**
 * Panel plataforma para /analytics — keying PROPIO (no extiende
 * TaskAnalytics: la fuente y las reglas son distintas, sheets ≠ Supabase).
 */
export type InitiativeAnalytics = {
  desde: string
  hasta: string
  /** Filtro activo; null = todas las iniciativas. */
  schemaId: string | null
  daily: InitiativeDailyPoint[]
  members: InitiativeMemberStats[]
  byInitiative: InitiativeBreakdown[]
  /** Entregas deduplicadas del rango (Σ daily.doneCount). */
  totalDeliveries: number
}

/** Agrupa filas por clave (mismo helper que el groupBy de seguimiento). */
function groupBy<T>(rows: T[], keyOf: (row: T) => string): Map<string, T[]> {
  const groups = new Map<string, T[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return groups
}

type MemberAcc = {
  tasks: number
  retries: number
  sumDuration: number
  days: Set<string>
  lastMs: number
  /** Raw `submitted_at` of the ms-max winner (MAX compared in MILLISECONDS). */
  lastActivity: string | null
  fullName: string | null
}

type DailyAcc = { done: number; retries: number; sumDuration: number }
type SchemaAcc = { name: string | null; done: number; retries: number; sumDuration: number }

/**
 * Analíticas de las entregas de iniciativas (Supabase) en un rango ART
 * cerrado [desde, hasta], opcionalmente recortado a una iniciativa (schemaId).
 *
 * Reads the `initiative_delivery_daily` aggregate (migration 077) instead of
 * the ~145k raw rows: ~953 rows cover the whole prod range. Counts and
 * identity fields are HARD-exact against the raw path; duration-derived
 * averages are within a documented tolerance (float non-associativity, see
 * `InitiativeDailyPoint`). `getInitiativeAnalyticsFromRaw` is the raw oracle
 * (and the one-file rollback target).
 */
export async function getInitiativeAnalytics(
  desde: string,
  hasta: string,
  schemaId?: string | null,
): Promise<InitiativeAnalytics> {
  const rows = await listDeliveryDailyByRange(desde, hasta, schemaId ?? undefined)
  return buildInitiativeAnalyticsFromDaily(rows, desde, hasta, schemaId)
}

/**
 * Read fold over the aggregate rows. Mirrors the raw path's SHAPE exactly:
 * a `(day, schema, username)` aggregate row holds that key's day totals, so
 * counts simply sum and the identity fields are picked with the same rules.
 *
 * RISK 1 (pinned): `lastActivity` is the MAX `submitted_at` compared in
 * MILLISECONDS across the key rows — NEVER lexicographic (the RPC mixes
 * `…T…Z` and ` …+00`, whose string order diverges from chronological order).
 *
 * RISK 2: the stored `rpc_full_name` is per-key; the fold applies FIRST-WINS
 * (lowest art_date first) mirroring raw's seed-and-never-update. Exactness
 * rests on the single-valued-per-username invariant, guarded by tests.
 */
async function buildInitiativeAnalyticsFromDaily(
  dailyRows: InitiativeDeliveryDailyRow[],
  desde: string,
  hasta: string,
  schemaId?: string | null,
): Promise<InitiativeAnalytics> {
  const dailyAcc = new Map<string, DailyAcc>()
  const memberAcc = new Map<string, MemberAcc>()
  const schemaAcc = new Map<string, SchemaAcc>()

  // Deterministic order so the first-wins identity is stable.
  const ordered = [...dailyRows].sort(
    (a, b) =>
      a.art_date.localeCompare(b.art_date) ||
      a.schema_id.localeCompare(b.schema_id) ||
      a.rpc_username.localeCompare(b.rpc_username),
  )

  for (const row of ordered) {
    const done = Number(row.done_count)
    const retries = Number(row.retry_count)
    const sumDuration = Number(row.sum_duration)

    const point = dailyAcc.get(row.art_date) ?? { done: 0, retries: 0, sumDuration: 0 }
    point.done += done
    point.retries += retries
    point.sumDuration += sumDuration
    dailyAcc.set(row.art_date, point)

    const member = memberAcc.get(row.rpc_username) ?? {
      tasks: 0,
      retries: 0,
      sumDuration: 0,
      days: new Set<string>(),
      lastMs: Number.NEGATIVE_INFINITY,
      lastActivity: null,
      fullName: row.rpc_full_name,
    }
    member.tasks += done
    member.retries += retries
    member.sumDuration += sumDuration
    member.days.add(row.art_date)
    const lastMs = deliveryMsOf(row.last_submitted_at)
    if (lastMs > member.lastMs) {
      member.lastMs = lastMs
      member.lastActivity = row.last_submitted_at
    }
    memberAcc.set(row.rpc_username, member)

    const bySchema = schemaAcc.get(row.schema_id) ?? {
      name: row.initiative_name ?? null,
      done: 0,
      retries: 0,
      sumDuration: 0,
    }
    bySchema.done += done
    bySchema.retries += retries
    bySchema.sumDuration += sumDuration
    if (row.initiative_name) bySchema.name = row.initiative_name
    schemaAcc.set(row.schema_id, bySchema)
  }

  return finalizeInitiativeAnalytics(desde, hasta, schemaId, dailyAcc, memberAcc, schemaAcc)
}

/**
 * RAW oracle for the deliveries panel — reads `initiative_deliveries` through
 * `listDeliveriesByRange*` and folds per (day, username). Kept as the parity
 * reference for tests and the one-file rollback target for
 * `getInitiativeAnalytics`. Reutiliza el pipeline de seguimiento:
 * deduplicación por (schema_id, task_id) con el mayor attempt_number
 * (dedupeDeliveries) y matching de usuario RPC → persona local
 * (preloadRpcMatches, 3 queries IN en vez de N × matchRpcUser).
 *
 * La dedupe vive en el (miembro, día) — igual que buildDailyReport, que
 * agrupa por username antes de deduplicar: la MISMA task_id trabajada en
 * dos días distintos son dos trabajos; los reintentos intradía se
 * colapsan en la entrega del mayor intento.
 */
export async function getInitiativeAnalyticsFromRaw(
  desde: string,
  hasta: string,
  schemaId?: string | null,
): Promise<InitiativeAnalytics> {
  const rows = schemaId
    ? await listDeliveriesByRangeAndSchema(desde, hasta, schemaId)
    : await listDeliveriesByRange(desde, hasta)

  const byDate = new Map<string, Map<string, InitiativeDeliveryRow[]>>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    let users = byDate.get(row.art_date)
    if (!users) {
      users = new Map()
      byDate.set(row.art_date, users)
    }
    const group = users.get(username)
    if (group) group.push(row)
    else users.set(username, [row])
  }

  const dailyAcc = new Map<string, { done: number; retries: number; sumDuration: number }>()
  const memberAcc = new Map<string, MemberAcc>()
  const schemaAcc = new Map<string, { name: string | null; done: number; retries: number; sumDuration: number }>()

  for (const [date, users] of byDate) {
    for (const [username, group] of users) {
      // Sub-dedup por (schema_id, task_id) DENTRO del (usuario, día): el
      // ganador del subgrupo es la entrega; el resto son reintentos.
      const subGroups = groupBy(group, (row) => JSON.stringify([row.schema_id, row.task_id]))
      let done = 0
      let retries = 0
      let sumDuration = 0
      for (const attempts of subGroups.values()) {
        const [winner] = dedupeDeliveries(attempts)
        done += 1
        retries += attempts.length - 1
        sumDuration += winner.duration_seconds

        const member = memberAcc.get(username) ?? {
          tasks: 0,
          retries: 0,
          sumDuration: 0,
          days: new Set<string>(),
          lastMs: Number.NEGATIVE_INFINITY,
          lastActivity: null,
          fullName: winner.rpc_full_name,
        }
        member.tasks += 1
        member.retries += attempts.length - 1
        member.sumDuration += winner.duration_seconds
        member.days.add(date)
        const submittedMs = new Date(winner.submitted_at).getTime()
        if (Number.isFinite(submittedMs) && submittedMs > member.lastMs) {
          member.lastMs = submittedMs
          member.lastActivity = winner.submitted_at
        }
        memberAcc.set(username, member)

        const bySchema = schemaAcc.get(winner.schema_id) ?? {
          name: winner.initiative_name ?? null,
          done: 0,
          retries: 0,
          sumDuration: 0,
        }
        bySchema.done += 1
        bySchema.retries += attempts.length - 1
        bySchema.sumDuration += winner.duration_seconds
        if (winner.initiative_name) bySchema.name = winner.initiative_name
        schemaAcc.set(winner.schema_id, bySchema)
      }
      const point = dailyAcc.get(date) ?? { done: 0, retries: 0, sumDuration: 0 }
      point.done += done
      point.retries += retries
      point.sumDuration += sumDuration
      dailyAcc.set(date, point)
    }
  }

  return finalizeInitiativeAnalytics(desde, hasta, schemaId, dailyAcc, memberAcc, schemaAcc)
}

/**
 * Shared output shaping for BOTH delivery reads (raw oracle + aggregate):
 * bulk user matching, one people-name query and the deterministic series
 * ordering. Keeping it in one place means the two paths can only differ in
 * how they ACCUMULATE, never in how they render.
 */
async function finalizeInitiativeAnalytics(
  desde: string,
  hasta: string,
  schemaId: string | null | undefined,
  dailyAcc: Map<string, DailyAcc>,
  memberAcc: Map<string, MemberAcc>,
  schemaAcc: Map<string, SchemaAcc>,
): Promise<InitiativeAnalytics> {
  // Matching en bulk (mismo pipeline que seguimiento: manual → email → canónico).
  const matches = await preloadRpcMatches(
    [...memberAcc.entries()].map(([username, acc]) => ({
      rpcUsername: username,
      rpcFullName: acc.fullName,
    })),
  )

  // Nombres de las personas matcheadas en UNA query (patrón getPeopleBasicMap
  // de seguimiento — sin N+1).
  const personIds = [
    ...new Set(
      [...matches.values()]
        .filter((match): match is Extract<RpcMatch, { status: "matched" }> => match.status === "matched")
        .map((match) => match.personId),
    ),
  ]
  const displayNameById = new Map<string, string>()
  if (personIds.length > 0) {
    const people = await query<{ id: string; display_name: string }>(
      {
        libsql: `SELECT id, display_name FROM people WHERE id IN (${personIds.map(() => "?").join(", ")})`,
        supabase: `SELECT p.id, coalesce(pf.full_name, p.display_name) AS display_name
                   FROM people p
                   LEFT JOIN auth_custom.profiles pf ON pf.id = p.profile_id
                   WHERE p.id IN (${personIds.map(() => "?").join(", ")})`,
      },
      personIds,
    )
    for (const person of people) displayNameById.set(person.id, person.display_name)
  }

  const daily: InitiativeDailyPoint[] = [...dailyAcc.entries()]
    .map(([date, acc]) => ({
      date,
      doneCount: acc.done,
      avgElapsedSeconds: acc.done > 0 ? acc.sumDuration / acc.done : null,
      retryCount: acc.retries,
    }))
    .sort((a, b) => a.date.localeCompare(b.date))

  const members: InitiativeMemberStats[] = [...memberAcc.entries()]
    .map(([username, acc]) => {
      const match = matches.get(username)
      const matched = match?.status === "matched" ? match : null
      return {
        rpcUsername: username,
        memberId: matched ? matched.personId : null,
        displayName: matched
          ? (displayNameById.get(matched.personId) ?? username)
          : (acc.fullName?.trim() || username),
        email: match ? match.email : rpcEmailOf(username),
        matchVia: matched ? matched.via : null,
        tasks: acc.tasks,
        avgElapsedSeconds: acc.tasks > 0 ? acc.sumDuration / acc.tasks : null,
        retries: acc.retries,
        daysActive: acc.days.size,
        lastActivity: acc.lastActivity,
      }
    })
    .sort((a, b) => b.tasks - a.tasks || a.rpcUsername.localeCompare(b.rpcUsername))

  const byInitiative: InitiativeBreakdown[] = [...schemaAcc.entries()]
    .map(([schema, acc]) => ({
      schemaId: schema,
      initiativeName: acc.name ?? schema,
      doneCount: acc.done,
      avgElapsedSeconds: acc.done > 0 ? acc.sumDuration / acc.done : null,
      retryCount: acc.retries,
    }))
    .sort((a, b) => b.doneCount - a.doneCount || a.initiativeName.localeCompare(b.initiativeName))

  return {
    desde,
    hasta,
    schemaId: schemaId ?? null,
    daily,
    members,
    byInitiative,
    totalDeliveries: daily.reduce((sum, point) => sum + point.doneCount, 0),
  }
}
