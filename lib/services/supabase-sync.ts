/**
 * Sync de entregas de iniciativas contra Supabase — SERVER-ONLY.
 *
 * NUNCA importar este módulo (ni `process.env` directo) desde client
 * components: la key viaja en headers server-side. Solo lo usan server
 * actions/rutas (`app/seguimiento/actions.ts`).
 *
 * La RPC real (validada a mano, migración 2026-10-28):
 *   POST {SUPABASE_URL}/rest/v1/rpc/get_task_times_from_schema
 *   headers: apikey: <key>, Authorization: Bearer <key>,
 *     Content-Type: application/json
 *   body: {"p_schema_id": "<uuid>", "p_date": "YYYY-MM-DD",
 *          "p_start_time": "HH:MM:SS", "p_end_time": "HH:MM:SS"}
 *   → array de filas TAREA (no evento): status, assignee_id,
 *     assignee_full_name, assignee_username, captured_at, completed_at,
 *     table_name.
 *
 * DIFERENCIA CLAVE con la RPC anterior (get_initiative_task_times): aquella
 * devolvía eventos `submitted` de metrics_data.task_events; esta devuelve la
 * tabla propia de la iniciativa, una fila por tarea con su estado final. Por
 * eso el sync normaliza la fila (normalizeDeliveredTaskRow) antes de tocar la
 * base: sólo se persisten las tareas `completed` (entregadas), el
 * `submitted_at` es `completed_at` y la duración es el span real
 * `completed_at − captured_at`.
 *
 * Los filtros `p_date` / `p_start_time` / `p_end_time` NO son opcionales en la
 * práctica: la función compara contra ellos sin COALESCE, así que un NULL
 * devuelve 0 filas (se ve idéntico a "sin datos"). Interpretados en
 * America/Argentina/Buenos_Aires; el sync manda siempre valores concretos.
 *
 * RESILIENCIA DE FIRMAS (incidente PGRST202 2026-09-22: el equipo Supabase
 * reemplazó la firma en vez de agregar un overload con defaults, y el call
 * legacy con solo `p_schema_id` pasó a dar 404 "no matches were found"):
 * PostgREST resuelve la sobrecarga por NOMBRES de parámetros presentes en el
 * body, así que cada camino intenta una firma y ante 404/PGRST202 cae a la
 * otra — nunca se asume qué firma existe en el servidor:
 * - Ventana: firma nueva con valores ART concretos → ante CUALQUIER anomalía
 *   cae al full resiliente (red más amplia, como antes).
 * - Full: CAMINATA de ventanas con valores ART concretos (una RPC por día
 *   ART hacia atrás desde hoy hasta el cutoff) → ante 404/PGRST202 de una
 *   ventana cae al legacy (solo `p_schema_id`, servidor pre-despliegue).
 *   Otros statuses (500, 42501…) NO disparan fallback: se traducen al error
 *   histórico de inmediato.
 *
 * PROBE 2026-09-22 (el full de NULLs está CIEGO y ya no se usa): legacy solo
 * `p_schema_id` → 404 PGRST202 (firma vieja eliminada); firma nueva con
 * nulls → 200 [] (NO es sin-filtro: filtra TODO); ventana concreta
 * p_date 2026-09-22 07:00-18:00 → 200 con 12 filas. Por eso el sync NUNCA
 * manda nulls: TODOS los bodies llevan valores ART concretos o (solo el
 * fallback legacy) solo `p_schema_id`. Ver fetchFullHistoryOrThrow.
 *
 * Env (NUEVAS, solo leídas de `process.env` — el usuario las crea a mano en
 * `.env.local`, que está en `.gitignore` y nunca se commitea):
 *   SUPABASE_URL=https://xxx.supabase.co   (sin barra final)
 *   SUPABASE_SERVICE_ROLE_KEY=...           (service_role: bypasea RLS; con la
 *     key `anon` la RPC hoy devuelve 42501 permission denied sobre
 *     task_events, por eso se usa service_role SOLO server-side, nunca al
 *     client)
 */
import { sql, type SQL } from "drizzle-orm"

import { query } from "@/lib/db/query-switch"
import { getDrizzleDb } from "@/lib/db/drizzle"
import { isSupabaseDriver } from "@/lib/db/driver"
import { TRACKER_SCHEMA_SQL } from "@/lib/db/env"
import {
  getInitiative,
  listActiveInitiatives,
  recomputeInitiativeGapStatsForDates,
  repairDirtyDeliveryProjection,
  upsertDeliveriesBatch,
  upsertInitiative,
} from "@/lib/db/repos/initiatives-switch"
import { refreshInitiativeMetrics } from "@/lib/services/initiative-metrics"
import { addDays, toArgDate, toArgWeekday, WEEKEND_HOURS, WORK_HOURS } from "@/lib/domain/date"

export const SUPABASE_SYNC_TIMEOUT_MS = 30_000

/**
 * ÚNICA función Supabase permitida en TODO el código (decisión crítica del
 * usuario): el sync solo puede llamar a esta RPC. No agregar otras rutas
 * `/rpc/*`, tablas REST ni endpoints — el test `solo llama a
 * get_task_times_from_schema` en tests/supabase-sync.test.ts lo garantiza.
 */
export const SUPABASE_RPC_FUNCTION = "get_task_times_from_schema"

/**
 * Horas que se retrocede el inicio de cada ventana laboral en el fetch por
 * ventana: cubre entregas en el borde (p. ej. 08:59 ART) y llegadas tardías
 * a Supabase. Con inicio 09:00 tanto en semana como en finde, la ventana
 * efectiva arranca 07:00 ART.
 */
export const SUPABASE_SYNC_WINDOW_OVERLAP_HOURS = 2

/**
 * Corte del historial sellado: la caminata del full-history no pide días
 * anteriores a esta fecha ART.
 *
 * 2026-10-28 = fecha de cambio de fuente (RPC `get_initiative_task_times` →
 * `get_task_times_from_schema`). La RPC nueva devuelve filas TAREA sin id de
 * plataforma, así que sus `event_id` son un hash del contenido: re-importar el
 * histórico duplicaría todo lo que ya está guardado con los event_id viejos.
 * Por eso la caminata arranca en la fecha del cambio; lo anterior se conserva
 * tal cual quedó en la base.
 */
export const SUPABASE_SYNC_HISTORY_CUTOFF = "2026-10-28"

/**
 * Fecha ART desde la que se aceptan filas de la RPC nueva. Es un guard por
 * FILA (no sólo por ventana): el fetch por ventana pide siempre ayer+hoy, y sin
 * esto el 10-28 re-importaría el 10-27 con ids nuevos y lo duplicaría.
 */
export const SUPABASE_SYNC_SOURCE_SWITCH_DATE = "2026-10-28"

/**
 * Corte temprano de la caminata: tras N días ART consecutivos SIN filas se
 * deja de retroceder (el historial Supabase es denso por día para
 * iniciativas activas; N=7 cubre una semana quieta completa + finde sin
 * cortar denso real). Riesgo documentado: un bache real >7 días (feriados
 * largos, pausa) ocultaría lo anterior al bache hasta que el cutoff/ventana
 * lo vuelva a traer — se acepta porque el steady-state por ventana + el
 * repaso diario cubren el caso común y el tope evita barridas infinitas.
 */
export const SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF = 7

/**
 * Tope de seguridad de la caminata: nunca más de N calls RPC por full
 * (cubre 2026-08-13→hoy con margen y frena derivas de reloj/cutoff).
 */
export const SUPABASE_SYNC_FULL_WALK_MAX_WINDOWS = 90

/** Una ventana laboral ART para una llamada RPC con filtros de fecha/hora. */
export type SupabaseSyncWindow = {
  /** Fecha calendario ART (YYYY-MM-DD) para `p_date`. */
  date: string
  /** Hora ART (HH:MM:SS) para `p_start_time`. */
  startTime: string
  /** Hora ART (HH:MM:SS) para `p_end_time`. */
  endTime: string
}

function twoDigits(n: number): string {
  return String(n).padStart(2, "0")
}

/** Weekday ART (0 = lunes … 6 = domingo) de una fecha calendario ART. */
function argWeekdayOfArtDate(artDate: string): number {
  // Mediodía UTC == 09:00 ART (UTC-3 fijo, sin DST): cae seguro dentro del
  // mismo día ART.
  return toArgWeekday(new Date(`${artDate}T12:00:00Z`))
}

/** Ventana laboral ART de UN día calendario (misma regla que el sync por ventana). */
function windowForArtDate(date: string): SupabaseSyncWindow {
  const weekend = argWeekdayOfArtDate(date) >= 5
  const startHour = Math.max(
    0,
    (weekend ? WEEKEND_HOURS.startHour : WORK_HOURS.startHour) - SUPABASE_SYNC_WINDOW_OVERLAP_HOURS,
  )
  const endHour = weekend ? WEEKEND_HOURS.endHour : WORK_HOURS.endHour
  return { date, startTime: `${twoDigits(startHour)}:00:00`, endTime: `${twoDigits(endHour)}:00:00` }
}

/**
 * Ventanas laborales ART para un sync por ventana: ayer + hoy, cada una
 * recortada al horario laboral (lun-vie 09–18, finde 09–13 — los mismos
 * límites que isWorkTime) con el inicio retrocedido
 * SUPABASE_SYNC_WINDOW_OVERLAP_HOURS. Orden cronológico (ayer primero).
 */
export function buildSupabaseSyncWindows(now: Date = new Date()): SupabaseSyncWindow[] {
  const todayArt = toArgDate(now.toISOString())
  return [addDays(todayArt, -1), todayArt].map((date) => windowForArtDate(date))
}

/**
 * Caminata del full-history: un SupabaseSyncWindow por día ART, HOY primero
 * retrocediendo hasta `cutoff` (inclusive), recortado a
 * SUPABASE_SYNC_FULL_WALK_MAX_WINDOWS. El fetch la recorre en este orden y
 * corta tras SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF días vacíos seguidos.
 */
export function buildSupabaseFullHistoryWindows(
  now: Date = new Date(),
  cutoff: string = SUPABASE_SYNC_HISTORY_CUTOFF,
): SupabaseSyncWindow[] {
  const windows: SupabaseSyncWindow[] = []
  let cursor = toArgDate(now.toISOString())
  while (cursor >= cutoff && windows.length < SUPABASE_SYNC_FULL_WALK_MAX_WINDOWS) {
    windows.push(windowForArtDate(cursor))
    cursor = addDays(cursor, -1)
  }
  return windows
}

/**
 * Último día ART con fetch completo legacy exitoso por schema (SOLO
 * memoria). Es el marcador del "repaso completo diario": el primer sync de
 * cada día ART trae el historial entero como red ante backfills de Supabase
 * más viejos que la ventana o cambios silenciosos del filtrado; el resto del
 * día usa ventanas. Un restart lo vacía y el próximo tick hace full de nuevo
 * (dirección segura: más datos, nunca menos).
 */
const lastFullSyncDayBySchema = new Map<string, string>()

/** Evita repetir el aviso del guard de cambio de fuente en cada tick. */
const loggedSourceSwitchSkips = new Set<string>()

/** Reset solo para tests (aisla el marcador diario entre casos). */
export function __resetSupabaseSyncWindowStateForTests(): void {
  lastFullSyncDayBySchema.clear()
}

/** UUID v4-ish estricta (8-4-4-4-12 hex): el `isValidSchemaId` anterior
 *  (`/^[0-9a-f-]{36}$/i`) aceptaba cualquier cosa con 36 chars. */
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export function isValidSchemaId(value: string): boolean {
  return UUID_RE.test(value.trim())
}

/** Env leídas en cada llamada (no en el import) para poder testear sin red. */
function supabaseConfig(): { url: string; key: string } {
  const url = (process.env.SUPABASE_URL ?? "").trim().replace(/\/+$/, "")
  const key = (process.env.SUPABASE_SERVICE_ROLE_KEY ?? "").trim()
  if (!url || !key) {
    throw new Error("Falta configurar SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY en .env.local")
  }
  return { url, key }
}

/**
 * Transporte de la RPC. `sql` lee la función por la conexión Postgres que el
 * proceso YA tiene (`SUPABASE_DB_URL` / `DATABASE_URL`), sin POST HTTP y sin
 * depender de la key de servicio. `http` es el camino histórico (PostgREST).
 *
 * `auto` (default) usa SQL cuando hay conexión Postgres configurada y cae a
 * HTTP cuando no. Un `fetchFn` inyectado (tests) fuerza HTTP.
 */
export type PlatformTransport = "http" | "sql"
export function resolvePlatformTransport(deps: Pick<SyncDeps, "fetchFn"> = {}): PlatformTransport {
  if (deps.fetchFn) return "http"
  const forced = (process.env.PLATFORM_TRANSPORT ?? "auto").trim().toLowerCase()
  if (forced === "http") return "http"
  if (forced === "sql") return "sql"
  return hasPostgresConnection() ? "sql" : "http"
}

function hasPostgresConnection(): boolean {
  if (!isSupabaseDriver()) return false
  return Boolean((process.env.SUPABASE_DB_URL ?? process.env.DATABASE_URL ?? "").trim())
}

/** Resuelve el transporte concreto de una corrida (SQL o HTTP con credenciales). */
function resolveRpcTransport(deps: SyncDeps): RpcTransport {
  if (resolvePlatformTransport(deps) === "sql") return { mode: "sql" }
  const { url, key } = supabaseConfig()
  return { mode: "http", url, key, fetchFn: deps.fetchFn ?? fetch }
}

/** Datos de una llamada a la RPC, ya resueltos para su transporte. */
type RpcTransport =
  | { mode: "http"; url: string; key: string; fetchFn: typeof fetch }
  | { mode: "sql" }

/**
 * Fila cruda de la RPC `get_task_times_from_schema` (forma real validada
 * 2026-10-27). Es una fila TAREA de la tabla propia de la iniciativa
 * (`table_name`), no un evento: `captured_at` es cuando la tarea entró a la
 * cola del agente y `completed_at` cuando la cerró.
 *
 * No trae `task_id`, `source_row_id`, `duration_seconds` ni dimensiones
 * (`track`/`bu`/`team_owner`); la normalización sintetiza lo que falta (ver
 * `normalizeDeliveredTaskRow`). `event_id` es OPCIONAL y sólo se usa si
 * Supabase llegara a exponer un id estable: hoy no lo hace.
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
 * que el upsert, los agregados y las proyecciones no cambien.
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
 * `completed`, sin username o sin `completed_at` válido): esas filas se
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
  if (status !== DELIVERED_TASK_STATUS) return null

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
      : stableTaskEventId([
          schemaId,
          username.toLowerCase(),
          capturedAt,
          completedAt,
        ])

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

export type SyncInitiativeResult = {
  schemaId: string
  name: string
  fetched: number
  /** Filas NUEVAS insertadas (las ya vistas de LA MISMA iniciativa se pisan por (schema_id, event_id), no cuentan). */
  upserted: number
  /** Filas con submitted_at inválido: se ignoran y NO se persisten. */
  skipped: number
}

export type SyncDeps = {
  /** Inyectable para tests (default: fetch global con timeout acotado). */
  fetchFn?: typeof fetch
  /**
   * Cache VIVO de event_id ya vistos por schema. Los IDs del payload que no
   * están en él se comprueban por PK en la BD, nunca con un scan histórico.
   */
  knownEvents?: Map<string, Set<number>>
  /**
   * Reloj inyectable para tests (default: ahora real). Gobierna las ventanas
   * ART y el marcador del repaso completo diario.
   */
  now?: Date
  /**
   * Corte de la caminata del full-history (default:
   * SUPABASE_SYNC_HISTORY_CUTOFF). Seam solo para tests: permite ejercitar el
   * corte temprano por días vacíos aunque el corte global de producción
   * (fecha de cambio de fuente) sea más cercano.
   */
  historyCutoff?: string
  /**
   * Días ART tocados por este sync (opcional). El caller los usa para el pase
   * de bache con cobertura cross-iniciativa: `syncAllInitiatives` lo hace una
   * sola vez por tick, no por iniciativa.
   */
  touchedDates?: Set<string>
  /**
   * Salta el intento por ventana y trae el historial completo (repaso
   * diario manual, backfill, debug). Los callers de UI lo usan para
   * preservar el comportamiento pre-ventana (conteos sobre todo el
   * historial); el worker usa el default (ventana + full diario
   * automático).
   */
  forceFull?: boolean
}

/**
 * Cuerpo RPC: la ventana y la caminata agregan valores ART concretos (nunca
 * null — el probe 2026-09-22 mostró que nulls filtran TODO); el fallback
 * legacy manda SOLO p_schema_id. Los valores concretos viajan explícitos en
 * el JSON para que PostgREST matchee la sobrecarga de 4 params.
 */
type SupabaseRpcBody = {
  p_schema_id: string
  p_date?: string | null
  p_start_time?: string | null
  p_end_time?: string | null
}

/**
 * ¿El fallo es "no existe una sobrecarga con esos params" (firma
 * reemplazada) y por lo tanto vale intentar la OTRA firma? PostgREST
 * devuelve 404 + código PGRST202 ("…but no matches were found"); se acepta
 * también el marcador en el body con otro status y el "unknown parameter"
 * 400-style por robustez ante mocks/variantes. Cualquier otro status (500,
 * 401, 42501…) es un error real: NO dispara fallback.
 */
function isRpcSignatureMismatch(status: number, fragment: string): boolean {
  if (status === 404) return true
  return /PGRST202/i.test(fragment) || /no matches were found/i.test(fragment) || /unknown parameter/i.test(fragment)
}

/**
 * UN POST crudo a la RPC: devuelve la respuesta sin interpretar (los
 * callers deciden qué es fallo y qué es fallback). Solo abstrae URL,
 * headers, body y timeout. Lanza ante error de red (cada caller lo traduce
 * a su mensaje histórico).
 */
async function rawPostSupabaseRpc(
  url: string,
  key: string,
  fetchFn: typeof fetch,
  body: SupabaseRpcBody,
): Promise<Response> {
  return fetchFn(`${url}/rest/v1/rpc/${SUPABASE_RPC_FUNCTION}`, {
    method: "POST",
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(SUPABASE_SYNC_TIMEOUT_MS),
  })
}

/** Log server-side del fragmento (el detalle NUNCA viaja al cliente). */
async function logRpcFailure(response: Response, schemaId: string, label: string): Promise<string> {
  let fragment: string
  try {
    fragment = (await response.text()).slice(0, 200)
    console.error(`[supabase-sync] RPC ${response.status} (${label}) para ${schemaId}: ${fragment}`)
  } catch {
    fragment = ""
    console.error(`[supabase-sync] RPC ${response.status} (${label}) para ${schemaId} (sin body)`)
  }
  return fragment
}

/**
 * UN POST a la RPC que nunca lanza: null ante CUALQUIER anomalía (red,
 * status no-ok — p. ej. si la RPC aún no acepta los params nuevos — o
 * payload no-array). Solo el fetch completo traduce fallos a los errores
 * históricos (ver fetchFullHistoryOrThrow).
 */
/**
 * Formato de timestamp IDÉNTICO al que devuelve PostgREST por HTTP:
 * `2026-11-02T15:24:04.439777+00:00` (UTC, 6 decimales, ceros finales
 * recortados, `.` omitido si no queda fracción).
 *
 * Es la pieza crítica: `event_id` es un hash de estos STRINGS. Si SQL
 * devolviera `Date` o `2026-11-02 15:24:04.439777+00`, el hash cambiaría y el
 * sync reinsertaría ayer y hoy con ids nuevos (duplicados).
 */
const RPC_TIMESTAMP_SQL = `regexp_replace(to_char(%s at time zone 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US'),'\\.?0+$','') || '+00:00'`

/**
 * Lee `public.get_task_times_from_schema` por SQL. Devuelve las filas con la
 * MISMA forma y los MISMOS strings que el JSON de PostgREST, para que
 * `normalizeDeliveredTaskRow` produzca los mismos `event_id`.
 *
 * La función es SECURITY DEFINER: no hace falta exponer `app_data` ni
 * `dynamic_data` al rol del worker. Devuelve null ante cualquier anomalía
 * (misma semántica que el camino HTTP), para que el caller decida el fallback.
 */
/**
 * SELECT de la RPC por SQL. Exportada para que un test fije el invariante
 * crítico (el formato del timestamp debe seguir siendo idéntico a PostgREST).
 */
export function buildPlatformRpcQuery(body: SupabaseRpcBody): SQL {
  const captured = RPC_TIMESTAMP_SQL.replace("%s", "captured_at")
  const completed = RPC_TIMESTAMP_SQL.replace("%s", "completed_at")
  return sql`
      select
        status,
        assignee_id,
        assignee_full_name,
        assignee_username,
        ${sql.raw(captured)} as captured_at,
        ${sql.raw(completed)} as completed_at,
        table_name
      from public.get_task_times_from_schema(
        ${body.p_schema_id}::uuid,
        ${body.p_date ?? null}::date,
        ${body.p_start_time ?? null}::time,
        ${body.p_end_time ?? null}::time
      )
    `
}

async function fetchTaskTimesViaSql(body: SupabaseRpcBody): Promise<TaskTimesFromSchemaRow[] | null> {
  try {
    const rows = await getDrizzleDb().execute(buildPlatformRpcQuery(body))
    return toRpcRows(rows)
  } catch (error) {
    console.error(
      `[supabase-sync] RPC SQL falló para ${body.p_schema_id}: ${error instanceof Error ? error.message : "error desconocido"}`,
    )
    return null
  }
}

/**
 * Normaliza el resultado de `execute()` a la forma de fila de la RPC.
 * postgres.js devuelve un array; algunos drivers lo envuelven en `{ rows }`.
 */
function toRpcRows(payload: unknown): TaskTimesFromSchemaRow[] | null {
  const candidate =
    Array.isArray(payload) ? payload : (payload as { rows?: unknown } | null)?.rows
  if (!Array.isArray(candidate)) return null
  return candidate as TaskTimesFromSchemaRow[]
}

export function buildPlatformDeliveriesQuery(input: {
  schemaId: string
  from: string
  to: string
}): SQL {
  return sql`
    select * from ${sql.raw(`${TRACKER_SCHEMA_SQL}.platform_deliveries`)}(
      ${input.schemaId}::uuid,
      ${input.from}::date,
      ${input.to}::date
    )
  `
}

/**
 * Entregas de una iniciativa para un rango de días ART, leídas DE LA PLATAFORMA
 * y sin persistirlas. Es el reemplazo directo de leer `initiative_deliveries`
 * para el camino de lectura (baches, seguimiento, analytics).
 *
 * Llama a `"Gestion_supervisores".platform_deliveries`, que envuelve la RPC de
 * la plataforma día por día. Devuelve null ante cualquier fallo, con la misma
 * semántica que el resto del módulo.
 */
export async function fetchPlatformDeliveries(input: {
  schemaId: string
  from: string
  to: string
}): Promise<TaskTimesFromSchemaRow[] | null> {
  try {
    const rows = await getDrizzleDb().execute(buildPlatformDeliveriesQuery(input))
    return toRpcRows(rows)
  } catch (error) {
    console.error(
      `[supabase-sync] platform_deliveries falló para ${input.schemaId} (${input.from}..${input.to}): ` +
        `${error instanceof Error ? error.message : "error desconocido"}`,
    )
    return null
  }
}

/**
 * Igual que `fetchPlatformDeliveries`, pero normalizado al contrato interno
 * (`InitiativeTaskTimeRow`): mismas reglas de estado, username, duración y
 * `event_id` que el sync. Un solo lugar define la traducción.
 */
export async function listPlatformDeliveries(input: {
  schemaId: string
  from: string
  to: string
}): Promise<InitiativeTaskTimeRow[]> {
  const rows = await fetchPlatformDeliveries(input)
  if (rows === null) return []
  return normalizeDeliveredTaskRows(rows, input.schemaId)
}

async function postSupabaseRpc(
  transport: RpcTransport,
  body: SupabaseRpcBody,
): Promise<TaskTimesFromSchemaRow[] | null> {
  if (transport.mode === "sql") return fetchTaskTimesViaSql(body)
  let response: Response
  try {
    response = await rawPostSupabaseRpc(transport.url, transport.key, transport.fetchFn, body)
  } catch {
    return null
  }
  if (!response.ok) return null
  try {
    const payload: unknown = await response.json()
    if (!Array.isArray(payload)) return null
    return payload as TaskTimesFromSchemaRow[]
  } catch {
    return null
  }
}

/**
 * Fetch completo como CAMINATA de ventanas (una RPC con filtros ART
 * concretos por día, hoy → cutoff, con dedupe por event_id): reemplaza al
 * full de NULLs, que el probe 2026-09-22 mostró ciego (200 [] con nulls vs
 * 200 con 12 filas en ventana concreta 2026-09-22 07:00-18:00).
 * Resiliencia de firmas: SOLO ante mismatch (404/PGRST202) se intenta UNA
 * vez el legacy con solo `p_schema_id` (servidor pre-despliegue — barato y
 * raro); cualquier otro fallo se traduce al error histórico SIN reintento.
 * Si ambas fallan, el error es el histórico (mismo mensaje + mismo log
 * server-side del fragmento, sin secretos al cliente). `fetched` aguas
 * abajo = filas deduplicadas de la caminata.
 */
async function fetchFullHistoryOrThrow(
  transport: RpcTransport,
  schemaId: string,
  now: Date = new Date(),
  cutoff: string = SUPABASE_SYNC_HISTORY_CUTOFF,
): Promise<InitiativeTaskTimeRow[]> {
  const combined: InitiativeTaskTimeRow[] = []
  const seenIds = new Set<number>()
  let emptyStreak = 0
  for (const w of buildSupabaseFullHistoryWindows(now, cutoff)) {
    const body: SupabaseRpcBody = {
      p_schema_id: schemaId,
      p_date: w.date,
      p_start_time: w.startTime,
      p_end_time: w.endTime,
    }

    // SQL: sin status HTTP ni fallback de firma. Un null es un fallo real
    // (conexión o función), no una respuesta vacía.
    if (transport.mode === "sql") {
      const raw = await postSupabaseRpc(transport, body)
      if (raw === null) {
        throw new Error(`No se pudo leer la RPC de Supabase por SQL para la iniciativa ${schemaId}`)
      }
      if (!accumulateRows(raw, schemaId, seenIds, combined)) {
        emptyStreak += 1
        if (emptyStreak >= SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF) break
        continue
      }
      emptyStreak = 0
      continue
    }

    let response: Response
    try {
      response = await rawPostSupabaseRpc(transport.url, transport.key, transport.fetchFn, body)
    } catch (error) {
      throw new Error(
        `No se pudo contactar a Supabase: ${error instanceof Error ? error.message : "error de red"}`,
      )
    }

    if (!response.ok) {
      const fragment = await logRpcFailure(response, schemaId, `full-walk:${w.date}`)
      if (isRpcSignatureMismatch(response.status, fragment)) {
        try {
          response = await rawPostSupabaseRpc(transport.url, transport.key, transport.fetchFn, {
            p_schema_id: schemaId,
          })
        } catch (error) {
          throw new Error(
            `No se pudo contactar a Supabase: ${error instanceof Error ? error.message : "error de red"}`,
          )
        }
        if (!response.ok) {
          await logRpcFailure(response, schemaId, "full-legacy")
          throw new Error(`Supabase devolvió ${response.status} al sincronizar`)
        }
        const legacyPayload = (await response.json()) as unknown
        if (!Array.isArray(legacyPayload)) {
          throw new Error(`Supabase devolvió una respuesta inesperada para la iniciativa ${schemaId}`)
        }
        return normalizeDeliveredTaskRows(legacyPayload as TaskTimesFromSchemaRow[], schemaId)
      }
      throw new Error(`Supabase devolvió ${response.status} al sincronizar`)
    }

    const payload = (await response.json()) as unknown
    if (!Array.isArray(payload)) {
      throw new Error(`Supabase devolvió una respuesta inesperada para la iniciativa ${schemaId}`)
    }
    if (!accumulateRows(payload as TaskTimesFromSchemaRow[], schemaId, seenIds, combined)) {
      emptyStreak += 1
      if (emptyStreak >= SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF) break
      continue
    }
    emptyStreak = 0
  }
  return combined
}

/**
 * Normaliza y agrega filas deduplicadas por `event_id` (first-wins).
 * Devuelve false cuando no aportó ninguna fila (día vacío), para que la
 * caminata cuente el streak de días vacíos.
 */
function accumulateRows(
  raw: readonly TaskTimesFromSchemaRow[],
  schemaId: string,
  seenIds: Set<number>,
  combined: InitiativeTaskTimeRow[],
): boolean {
  const rows = normalizeDeliveredTaskRows(raw, schemaId)
  if (rows.length === 0) return false
  for (const row of rows) {
    if (seenIds.has(row.event_id)) continue
    seenIds.add(row.event_id)
    combined.push(row)
  }
  return true
}

/**
 * Intento por ventana: una RPC por ventana ART (ayer + hoy). Null ante
 * CUALQUIER fallo para que el caller caiga al full legacy. Las filas se
 * deduplican por event_id (first-wins en orden de ventana) para no
 * doble-contar `fetched` si las ventanas se solapan. Un éxito vacío NO es
 * fallo: con historial ya guardado es el tick idle normal (sin entregas
 * nuevas); los primeros syncs nunca llegan acá (van directo a full).
 */
async function tryFetchWindowRows(
  transport: RpcTransport,
  schemaId: string,
  windows: SupabaseSyncWindow[],
): Promise<InitiativeTaskTimeRow[] | null> {
  const combined: InitiativeTaskTimeRow[] = []
  for (const w of windows) {
    const raw = await postSupabaseRpc(transport, {
      p_schema_id: schemaId,
      p_date: w.date,
      p_start_time: w.startTime,
      p_end_time: w.endTime,
    })
    if (raw === null) return null
    combined.push(...normalizeDeliveredTaskRows(raw, schemaId))
  }
  const seenIds = new Set<number>()
  const deduped: InitiativeTaskTimeRow[] = []
  for (const row of combined) {
    if (seenIds.has(row.event_id)) continue
    seenIds.add(row.event_id)
    deduped.push(row)
  }
  return deduped
}

/**
 * Registra/actualiza UNA iniciativa y trae sus entregas de la RPC.
 * Upsert catálogo (first-wins con la primera fila) + upsert deliveries por
 * (schema_id, event_id) — el event_id de la RPC es único POR INICIATIVA, no
 * global, por eso el conflict-target incluye el schema. Idempotente:
 * re-correr no duplica.
 *
 * Fetch por ventana con fallback a full-caminata: en estado estable (historial
 * ya guardado + full de hoy ya hecho) trae SOLO ayer+hoy ART con 2 h de
 * solape; ante cualquier anomalía de ventana (red, status, forma) cae a la
 * caminata automáticamente. Full directo (caminata hoy→cutoff con valores
 * concretos, NUNCA nulls) cuando: `forceFull`, primer
 * sync (high-water vacío — la ventana jamás traería el backfill y el
 * first-wins del catálogo debe ver la fila más vieja como antes), o primer
 * tick del día ART (repaso completo diario como red ante backfills viejos).
 * Aguas abajo NADA cambia: mismo upsert (schema_id, event_id), mismo skip
 * de submitted_at inválido, mismo orden por ventana, mismos contadores.
 *
 * DECISIÓN high-water durable: la fuente de verdad siguen siendo las filas de
 * `initiative_deliveries`; el caché en memoria solo evita probes repetidos.
 * Cada event_id recibido y no cacheado se verifica por PK, incluso tras un
 * restart, sin descargar todos los IDs históricos de Turso.
 */
export async function syncInitiativeDeliveries(
  schemaId: string,
  deps: SyncDeps = {},
): Promise<SyncInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    throw new Error("El ID de iniciativa no es un uuid válido")
  }
  // Archivadas (085): el sync las saltea — el historial queda, pero no se
  // vuelve a traer nada (espejo de las planillas archivadas de `tasks`).
  const catalog = await getInitiative(normalized)
  if (catalog?.archived_at) {
    throw new Error(`La iniciativa "${catalog.name}" está archivada — desarchivala para sincronizar.`)
  }
  // A prior sync may have committed raw events but failed while rebuilding
  // its aggregate/projection. Repair before dedupe can skip those event IDs.
  await repairDirtyDeliveryProjection(normalized)
  const transport = resolveRpcTransport(deps)
  const now = deps.now ?? new Date()
  const todayArt = toArgDate(now.toISOString())

  // A one-row existence probe decides window-vs-full. Do NOT materialize all
  // historical event_id values on every cold start/UI sync: that alone read
  // hundreds of thousands of Turso rows before knowing whether the RPC works.
  // The actual IDs in the RPC payload are checked by PK below.
  const cached = deps.knownEvents?.get(normalized)
  const seen = cached ?? new Set<number>()
  const hasHistory = seen.size > 0 || (await query<{ present: number }>(
    "SELECT 1 AS present FROM initiative_deliveries WHERE schema_id = ? LIMIT 1",
    [normalized],
  )).length > 0
  if (!cached) deps.knownEvents?.set(normalized, seen)

  let rows: InitiativeTaskTimeRow[] | null = null
  if (!deps.forceFull && hasHistory && lastFullSyncDayBySchema.get(normalized) === todayArt) {
    rows = await tryFetchWindowRows(transport, normalized, buildSupabaseSyncWindows(now))
    if (rows === null) {
      // Sin secretos: solo schema + causa genérica (el detalle con status
      // vive en el log del full si ese también falla).
      console.warn(`[supabase-sync] ${normalized}: windowed fetch failed, falling back to full history`)
    }
  }
  if (rows === null) {
    rows = await fetchFullHistoryOrThrow(transport, normalized, now, deps.historyCutoff)
    lastFullSyncDayBySchema.set(normalized, todayArt)
  }

  // Guard de cambio de fuente: lo anterior a SUPABASE_SYNC_SOURCE_SWITCH_DATE
  // ya está en la base con los ids de la RPC vieja. Re-importarlo con los ids
  // hasheados de la RPC nueva duplicaría el histórico (el fetch por ventana
  // pide siempre ayer+hoy, así que este filtro no puede vivir en la ventana).
  const preSwitch = rows.filter(
    (row) => toArgDate(row.submitted_at) < SUPABASE_SYNC_SOURCE_SWITCH_DATE,
  )
  if (preSwitch.length > 0) {
    rows = rows.filter((row) => toArgDate(row.submitted_at) >= SUPABASE_SYNC_SOURCE_SWITCH_DATE)
    if (!loggedSourceSwitchSkips.has(normalized)) {
      loggedSourceSwitchSkips.add(normalized)
      console.warn(
        `[supabase-sync] ${normalized}: ${preSwitch.length} fila(s) anteriores al cambio de fuente (${SUPABASE_SYNC_SOURCE_SWITCH_DATE}) omitidas — el histórico queda como está`,
      )
    }
  }

  if (rows.length > 0) {
    const first = rows[0]
    // La RPC nueva no expone el nombre de la iniciativa (sólo `table_name`).
    // Si el catálogo ya la conoce, se conserva el nombre real; `table_name`
    // queda como fallback únicamente al crear una iniciativa desconocida, que
    // es lo que la FK de `initiative_deliveries` necesita.
    const resolvedName =
      (catalog?.name ?? "").trim() || (first.initiative_name ?? "").trim() || normalized
    await upsertInitiative({
      schemaId: normalized,
      name: resolvedName,
      teamOwner: catalog?.team_owner ?? null,
      bu: catalog?.bu ?? null,
      track: catalog?.track ?? null,
    })
  }

  // Filas con submitted_at inválido (no finito) NO se persisten: se saltean y
  // se contabilizan en `skipped` (art_date deriva de submitted_at; persistir
  // basura rompería la partición por día).
  let skipped = 0
  const validRows = rows.filter((row) => {
    if (!Number.isFinite(new Date(row.submitted_at).getTime())) {
      skipped += 1
      return false
    }
    return true
  })
  if (skipped > 0) {
    console.warn(`[supabase-sync] ${normalized}: ${skipped} fila(s) con submitted_at inválido (omitidas)`)
  }

  // High-water: los event_id ya guardados de la iniciativa (scopeado por
  // schema A PROPÓSITO: el event_id se repite entre iniciativas, así que el
  // high-water global pisaría/omitiría filas); solo se escriben los nuevos
  // (`upserted` = conteo real de nuevos). El ON CONFLICT(schema_id, event_id)
  // DO UPDATE del batch queda como red de seguridad. `seen` se cargó arriba
  // (BD = watermark durable, cache = optimización de lectura).
  const unknownIds = [...new Set(validRows.map((row) => row.event_id).filter((id) => !seen.has(id)))]
  // Full-history RPCs can contain tens of thousands of events. In that case
  // one covering-index scan is cheaper than hundreds of IN-roundtrips; small
  // windowed payloads use selective PK probes instead of a full scan.
  if (unknownIds.length > 5_000) {
    const existing = await query<{ event_id: number }>(
      "SELECT event_id FROM initiative_deliveries WHERE schema_id = ?",
      [normalized],
    )
    for (const row of existing) seen.add(Number(row.event_id))
  } else for (let i = 0; i < unknownIds.length; i += 500) {
    const chunk = unknownIds.slice(i, i + 500)
    const existing = await query<{ event_id: number }>(
      `SELECT event_id FROM initiative_deliveries WHERE schema_id = ? AND event_id IN (${chunk.map(() => "?").join(",")})`,
      [normalized, ...chunk],
    )
    for (const row of existing) seen.add(Number(row.event_id))
  }
  const fresh = validRows.filter((row) => !seen.has(row.event_id))

  await upsertDeliveriesBatch(
    fresh.map((row) => ({
      eventId: row.event_id,
      schemaId: normalized,
      taskId: row.task_id,
      rpcUserId: row.user_id ?? null,
      rpcUsername: row.username,
      rpcFullName: row.user_full_name ?? null,
      taskType: row.task_type ?? null,
      submittedAt: row.submitted_at,
      durationSeconds: row.duration_seconds,
      attemptNumber: row.attempt_number ?? 1,
      teamOwner: row.team_owner ?? null,
      bu: row.initiative_bu ?? null,
      track: row.track ?? null,
      activity: row.activity ?? null,
    })),
  )

  // Mantiene el cache vivo al día (solo tras insertar OK): el próximo tick no
  // vuelve a leer el histórico y los mismos event_id siguen deduplicados.
  for (const row of fresh) seen.add(row.event_id)

  // Días ART que este sync tocó: el caller los usa para recalcular el bache
  // diario CON cobertura cross-iniciativa (ver `refreshGapStatsCoverage`).
  if (deps.touchedDates) {
    for (const row of fresh) deps.touchedDates.add(toArgDate(row.submitted_at))
  }

  // Métricas por iniciativa (rework-baches T6.2 / M1.1): 1 batch de upsert por
  // sync, recomputado entero desde los agregados diarios (O3). Best-effort: un
  // fallo de métricas NUNCA rompe el sync de entregas (la tabla es
  // descartable y se recomputa en el próximo sync).
  try {
    await refreshInitiativeMetrics(normalized)
  } catch (error) {
    console.warn(
      `[supabase-sync] ${normalized}: métricas no refrescadas:`,
      error instanceof Error ? error.message : error,
    )
  }

  // Nombre resuelto: el del catálogo si existe (la RPC nueva no lo trae),
  // si no el `table_name` de la primera fila, si no el schema.
  return {
    schemaId: normalized,
    name:
      (catalog?.name ?? "").trim() ||
      (rows[0]?.initiative_name ?? "").trim() ||
      normalized,
    fetched: rows.length,
    upserted: fresh.length,
    skipped,
  }
}

export type InitiativeSyncOutcome =
  | { schemaId: string; ok: true; name: string; fetched: number; upserted: number; skipped: number }
  | { schemaId: string; ok: false; name: string | null; error: string }

/**
 * Recalcula `initiative_daily_gap_stats` de esos días con la rotación
 * descontada, y refresca `initiative_user_metrics` de las iniciativas tocadas
 * (se deriva de esos stats).
 *
 * Best-effort y con throttle: el worker llama ticks cada 5 min y recalcular el
 * día entero en cada uno sería caro (18k filas + ~3.6k writes por pasada). 10
 * min de desfasaje en un agregado que se consulta por reportes es aceptable.
 * El sync manual SÍ lo corre al vuelo (el usuario espera el número correcto).
 */
const COVERAGE_PASS_MIN_INTERVAL_MS = 10 * 60 * 1000
let lastCoveragePassAt = 0

export function __resetCoveragePassThrottleForTests(): void {
  lastCoveragePassAt = 0
}

export async function refreshGapStatsCoverage(
  dates: Iterable<string>,
  opts: { force?: boolean } = {},
): Promise<void> {
  const unique = [...new Set(dates)].filter((date) => typeof date === "string" && date.length > 0)
  if (unique.length === 0) return
  const now = Date.now()
  if (!opts.force && now - lastCoveragePassAt < COVERAGE_PASS_MIN_INTERVAL_MS) return
  lastCoveragePassAt = now
  try {
    const { schemas } = await recomputeInitiativeGapStatsForDates(unique)
    for (const schemaId of schemas) {
      await refreshInitiativeMetrics(schemaId).catch(() => {})
    }
  } catch (error) {
    console.warn(
      `[supabase-sync] bache con cobertura no recalculado:`,
      error instanceof Error ? error.message : error,
    )
  }
}

/**
 * Sincroniza TODAS las ACTIVAS, una por una (secuencial, no paralelo).
 * Las archivadas (085) se saltean — conservan el historial pero no se
 * sincronizan (espejo de las planillas archivadas). Si una falla, sigue con
 * las demás y reporta el error por iniciativa (nunca aborta todo).
 */
export async function syncAllInitiatives(deps: SyncDeps = {}): Promise<InitiativeSyncOutcome[]> {
  const registered = await listActiveInitiatives()
  const outcomes: InitiativeSyncOutcome[] = []
  const touched = deps.touchedDates ?? new Set<string>()
  for (const initiative of registered) {
    try {
      const result = await syncInitiativeDeliveries(initiative.schema_id, { ...deps, touchedDates: touched })
      outcomes.push({
        schemaId: result.schemaId,
        ok: true,
        name: result.name,
        fetched: result.fetched,
        upserted: result.upserted,
        skipped: result.skipped,
      })
    } catch (error) {
      outcomes.push({
        schemaId: initiative.schema_id,
        ok: false,
        name: initiative.name,
        error: error instanceof Error ? error.message : "No se pudo sincronizar la iniciativa",
      })
    }
  }
  await refreshGapStatsCoverage(touched)
  return outcomes
}
