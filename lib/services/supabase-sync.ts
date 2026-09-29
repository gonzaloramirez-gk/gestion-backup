/**
 * Sync de entregas de iniciativas contra Supabase — SERVER-ONLY.
 *
 * NUNCA importar este módulo (ni `process.env` directo) desde client
 * components: la key viaja en headers server-side. Solo lo usan server
 * actions/rutas (`app/seguimiento/actions.ts`).
 *
 * La RPC real (ya validada a mano):
 *   POST {SUPABASE_URL}/rest/v1/rpc/get_initiative_task_times
 *   headers: apikey: <key>, Authorization: Bearer <key>,
 *     Content-Type: application/json
 *   body: {"p_schema_id": "<uuid>"}
 *   → array de filas con event_id, schema_id, initiative_name, task_id,
 *     task_type, user_id, user_full_name, username, submitted_at,
 *     submitted_date (SE IGNORA — art_date deriva de submitted_at con
 *     toArgDate), duration_seconds (STRING numérico → REAL con
 *     parseDurationSeconds), attempt_number, team_owner, initiative_bu,
 *     track, activity.
 *
 * La RPC además acepta filtros opcionales (agregados por el equipo
 * Supabase): `p_date` (date), `p_start_time` (time), `p_end_time` (time),
 * interpretados en America/Argentina/Buenos_Aires (el SELECT ya trunca
 * init_time/submitted_at en ART).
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
import { query } from "@/lib/db/query-switch"
import {
  getInitiative,
  listActiveInitiatives,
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
 * get_initiative_task_times` en tests/supabase-sync.test.ts lo garantiza.
 */
export const SUPABASE_RPC_FUNCTION = "get_initiative_task_times"

/**
 * Horas que se retrocede el inicio de cada ventana laboral en el fetch por
 * ventana: cubre entregas en el borde (p. ej. 08:59 ART) y llegadas tardías
 * a Supabase. Con inicio 09:00 tanto en semana como en finde, la ventana
 * efectiva arranca 07:00 ART.
 */
export const SUPABASE_SYNC_WINDOW_OVERLAP_HOURS = 2

/**
 * Corte del historial sellado: la caminata del full-history no pide días
 * anteriores a esta fecha ART. MISMO valor que SYNC_FROM_DATE en
 * lib/services/task-sheets.ts (se duplica como constante propia para no
 * arrastrar sus imports pesados —react/csv-parse— a este módulo server-only;
 * si el corte se mueve, mover ambos).
 */
export const SUPABASE_SYNC_HISTORY_CUTOFF = "2026-08-13"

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

/** Fila cruda de la RPC get_initiative_task_times (forma real validada). */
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
async function postSupabaseRpc(
  url: string,
  key: string,
  fetchFn: typeof fetch,
  body: SupabaseRpcBody,
): Promise<InitiativeTaskTimeRow[] | null> {
  let response: Response
  try {
    response = await rawPostSupabaseRpc(url, key, fetchFn, body)
  } catch {
    return null
  }
  if (!response.ok) return null
  try {
    const payload: unknown = await response.json()
    if (!Array.isArray(payload)) return null
    return payload as InitiativeTaskTimeRow[]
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
  url: string,
  key: string,
  fetchFn: typeof fetch,
  schemaId: string,
  now: Date = new Date(),
): Promise<InitiativeTaskTimeRow[]> {
  const combined: InitiativeTaskTimeRow[] = []
  const seenIds = new Set<number>()
  let emptyStreak = 0
  for (const w of buildSupabaseFullHistoryWindows(now)) {
    let response: Response
    try {
      response = await rawPostSupabaseRpc(url, key, fetchFn, {
        p_schema_id: schemaId,
        p_date: w.date,
        p_start_time: w.startTime,
        p_end_time: w.endTime,
      })
    } catch (error) {
      throw new Error(
        `No se pudo contactar a Supabase: ${error instanceof Error ? error.message : "error de red"}`,
      )
    }

    if (!response.ok) {
      const fragment = await logRpcFailure(response, schemaId, `full-walk:${w.date}`)
      if (isRpcSignatureMismatch(response.status, fragment)) {
        try {
          response = await rawPostSupabaseRpc(url, key, fetchFn, { p_schema_id: schemaId })
        } catch (error) {
          throw new Error(
            `No se pudo contactar a Supabase: ${error instanceof Error ? error.message : "error de red"}`,
          )
        }
        if (!response.ok) {
          await logRpcFailure(response, schemaId, "full-legacy")
          throw new Error(`Supabase devolvió ${response.status} al sincronizar`)
        }
        const legacyRows = (await response.json()) as InitiativeTaskTimeRow[]
        if (!Array.isArray(legacyRows)) {
          throw new Error(`Supabase devolvió una respuesta inesperada para la iniciativa ${schemaId}`)
        }
        return legacyRows
      }
      throw new Error(`Supabase devolvió ${response.status} al sincronizar`)
    }

    const rows = (await response.json()) as InitiativeTaskTimeRow[]
    if (!Array.isArray(rows)) {
      throw new Error(`Supabase devolvió una respuesta inesperada para la iniciativa ${schemaId}`)
    }
    if (rows.length === 0) {
      emptyStreak += 1
      if (emptyStreak >= SUPABASE_SYNC_FULL_WALK_EMPTY_DAYS_CUTOFF) break
      continue
    }
    emptyStreak = 0
    for (const row of rows) {
      if (seenIds.has(row.event_id)) continue
      seenIds.add(row.event_id)
      combined.push(row)
    }
  }
  return combined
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
  url: string,
  key: string,
  fetchFn: typeof fetch,
  schemaId: string,
  windows: SupabaseSyncWindow[],
): Promise<InitiativeTaskTimeRow[] | null> {
  const combined: InitiativeTaskTimeRow[] = []
  for (const w of windows) {
    const rows = await postSupabaseRpc(url, key, fetchFn, {
      p_schema_id: schemaId,
      p_date: w.date,
      p_start_time: w.startTime,
      p_end_time: w.endTime,
    })
    if (rows === null) return null
    combined.push(...rows)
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
  const { url, key } = supabaseConfig()
  const fetchFn = deps.fetchFn ?? fetch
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
    rows = await tryFetchWindowRows(url, key, fetchFn, normalized, buildSupabaseSyncWindows(now))
    if (rows === null) {
      // Sin secretos: solo schema + causa genérica (el detalle con status
      // vive en el log del full si ese también falla).
      console.warn(`[supabase-sync] ${normalized}: windowed fetch failed, falling back to full history`)
    }
  }
  if (rows === null) {
    rows = await fetchFullHistoryOrThrow(url, key, fetchFn, normalized, now)
    lastFullSyncDayBySchema.set(normalized, todayArt)
  }

  if (rows.length > 0) {
    const first = rows[0]
    await upsertInitiative({
      schemaId: normalized,
      name: first.initiative_name,
      teamOwner: first.team_owner ?? null,
      bu: first.initiative_bu ?? null,
      track: first.track ?? null,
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

  // El nombre viene de la fila ya traída (upsertInitiative persistió
  // first.initiative_name): evita 1 read extra por sync. Equivalente cuando
  // rows non-empty; con rows vacío cae a normalized (sin catálogo leído).
  return {
    schemaId: normalized,
    name: rows[0]?.initiative_name ?? normalized,
    fetched: rows.length,
    upserted: fresh.length,
    skipped,
  }
}

export type InitiativeSyncOutcome =
  | { schemaId: string; ok: true; name: string; fetched: number; upserted: number; skipped: number }
  | { schemaId: string; ok: false; name: string | null; error: string }

/**
 * Sincroniza TODAS las ACTIVAS, una por una (secuencial, no paralelo).
 * Las archivadas (085) se saltean — conservan el historial pero no se
 * sincronizan (espejo de las planillas archivadas). Si una falla, sigue con
 * las demás y reporta el error por iniciativa (nunca aborta todo).
 */
export async function syncAllInitiatives(deps: SyncDeps = {}): Promise<InitiativeSyncOutcome[]> {
  const registered = await listActiveInitiatives()
  const outcomes: InitiativeSyncOutcome[] = []
  for (const initiative of registered) {
    try {
      const result = await syncInitiativeDeliveries(initiative.schema_id, deps)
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
  return outcomes
}
