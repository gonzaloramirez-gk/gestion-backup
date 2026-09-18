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
  listInitiatives,
  upsertDeliveriesBatch,
  upsertInitiative,
} from "@/lib/db/repos/initiatives-switch"

export const SUPABASE_SYNC_TIMEOUT_MS = 30_000

/**
 * ÚNICA función Supabase permitida en TODO el código (decisión crítica del
 * usuario): el sync solo puede llamar a esta RPC. No agregar otras rutas
 * `/rpc/*`, tablas REST ni endpoints — el test `solo llama a
 * get_initiative_task_times` en tests/supabase-sync.test.ts lo garantiza.
 */
export const SUPABASE_RPC_FUNCTION = "get_initiative_task_times"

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
   * Cache VIVO de event_id ya vistos por schema, que el caller puede mantener
   * entre corridas (el worker lo hace). Evita releer TODO el histórico de
   * `initiative_deliveries` en cada tick (costo de rows-read de Turso).
   * Sin cache: mismo comportamiento de siempre (una lectura por corrida).
   */
  knownEvents?: Map<string, Set<number>>
}

/**
 * Registra/actualiza UNA iniciativa y trae sus entregas de la RPC.
 * Upsert catálogo (first-wins con la primera fila) + upsert deliveries por
 * (schema_id, event_id) — el event_id de la RPC es único POR INICIATIVA, no
 * global, por eso el conflict-target incluye el schema. Idempotente:
 * re-correr no duplica.
 *
 * Incremental por high-water: UN solo `SELECT event_id` de la iniciativa y
 * solo se escriben los event_id nuevos (batch atómico en chunks de 500), así
 * los re-syncs son baratos. NOTA (follow-up con el equipo Supabase): el
 * incremental ideal sería server-side con un `p_since` en la RPC para no
 * traer todo el historial en cada sync; hoy la RPC no lo soporta y el fetch
 * trae todo, pero el write ya es incremental.
 */
export async function syncInitiativeDeliveries(
  schemaId: string,
  deps: SyncDeps = {},
): Promise<SyncInitiativeResult> {
  const normalized = schemaId.trim()
  if (!isValidSchemaId(normalized)) {
    throw new Error("El ID de iniciativa no es un uuid válido")
  }
  const { url, key } = supabaseConfig()
  const fetchFn = deps.fetchFn ?? fetch

  let response: Response
  try {
    // El timeout de 30 s cubre el fetch completo (la RPC puede tardar con
    // historiales largos; el write posterior es local y barato por high-water).
    response = await fetchFn(`${url}/rest/v1/rpc/${SUPABASE_RPC_FUNCTION}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ p_schema_id: normalized }),
      signal: AbortSignal.timeout(SUPABASE_SYNC_TIMEOUT_MS),
    })
  } catch (error) {
    throw new Error(
      `No se pudo contactar a Supabase: ${error instanceof Error ? error.message : "error de red"}`,
    )
  }

  if (!response.ok) {
    // El detalle de Supabase NO viaja al cliente: se loguea en server y al
    // cliente va un mensaje genérico con el status.
    try {
      const fragment = (await response.text()).slice(0, 200)
      console.error(`[supabase-sync] RPC ${response.status} para ${normalized}: ${fragment}`)
    } catch {
      console.error(`[supabase-sync] RPC ${response.status} para ${normalized} (sin body)`)
    }
    throw new Error(`Supabase devolvió ${response.status} al sincronizar`)
  }

  const rows = (await response.json()) as InitiativeTaskTimeRow[]
  if (!Array.isArray(rows)) {
    throw new Error(`Supabase devolvió una respuesta inesperada para la iniciativa ${normalized}`)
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
  // DO UPDATE del batch queda como red de seguridad.
  //
  // COSTO (Turso): leer TODO el histórico de event_id por schema en cada
  // corrida es carísimo (el worker tickea cada 5 min). Con `deps.knownEvents`
  // el set se carga UNA vez por proceso y se mantiene al día con lo que
  // insertamos nosotros (somos el único escritor) — mismo resultado.
  const cached = deps.knownEvents?.get(normalized)
  let seen: Set<number>
  if (cached) {
    seen = cached
  } else {
    const existing = await query<{ event_id: number }>(
      "SELECT event_id FROM initiative_deliveries WHERE schema_id = ?",
      [normalized],
    )
    seen = new Set(existing.map((row) => row.event_id))
    deps.knownEvents?.set(normalized, seen)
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
 * Sincroniza TODAS las registradas, una por una (secuencial, no paralelo).
 * Si una falla, sigue con las demás y reporta el error por iniciativa
 * (nunca aborta todo).
 */
export async function syncAllInitiatives(deps: SyncDeps = {}): Promise<InitiativeSyncOutcome[]> {
  const registered = await listInitiatives()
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
