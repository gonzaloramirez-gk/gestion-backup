/**
 * Delivery daily aggregate fold — pure, shared by the boot backfill and the
 * write-path recompute so BOTH derive `initiative_delivery_daily` from raw
 * `initiative_deliveries` rows with the SAME rules the read path
 * (`getInitiativeAnalytics`) uses.
 *
 * Why a shared pure fold instead of two inline copies: the aggregate is never
 * maintained with an incremental arithmetic delta. The recap derives each
 * key's totals from its RAW rows every time, so a `attempt_number > 1` insert
 * can never silently diverge the stored counts. One fold = one source of truth.
 */
import { BACHE_MIN_SECONDS } from "./baches"
import {
  accumulateCortitoBucketsForGaps,
  subtractBusyRanges,
  type ExcessBucket,
  type ExcessGapRange,
  type ExcessPeriod,
  type ExcessPiece,
  type MeetingBusyInterval,
  type MeetingWindowMs,
} from "./baches"
import {
  buildNetGaps,
  dedupeDeliveries,
  msToArtDaySeconds,
  normalizeDeliveryUsername,
  toInterval,
  type ExternalWorkInterval,
  type NetGap,
  type TaskInterval,
} from "./seguimiento"

/** Minimal raw shape the fold consumes (a projection of `initiative_deliveries`). */
export type DeliveryDailyRawRow = {
  art_date: string
  schema_id: string
  rpc_username: string
  task_id: string
  rpc_full_name: string | null
  submitted_at: string
  duration_seconds: number
  attempt_number: number
  /**
   * Transitorio (no es columna): lo setea `dedupeDeliveries` en la fila
   * envolvente de una sesión batch con el mismo arranque. Lo consume el motor
   * de baches para no marcar "En tarea" un tramo con submits internos.
   */
  session_submits_ms?: readonly number[]
}

/** One folded `(art_date, schema_id, normalized username)` aggregate row. */
export type DeliveryDailyKey = {
  art_date: string
  schema_id: string
  rpc_username: string
  done_count: number
  retry_count: number
  sum_duration: number
  rpc_full_name: string | null
  last_submitted_at: string | null
  /** ISO del inicio más temprano del día (ver `DeliveryDailyTotals`). */
  first_start_at: string | null
  /** Bruto válido del día (ver `DeliveryDailyTotals`). */
  sum_valid_duration: number
}

/**
 * Chronological comparison in MILLISECONDS (invalid/missing last), mirroring
 * `compareDeliveriesBySubmittedAt`. NEVER lexicographic: the RPC mixes
 * `…T…Z` and ` …+00`, whose string order diverges from chronological order.
 */
export function deliveryMsOf(value: string | null): number {
  if (value === null) return Number.NEGATIVE_INFINITY
  const ms = new Date(value).getTime()
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY
}

/** Totals for ONE key (counts, summed duration and the identity extremes). */
export type DeliveryDailyTotals = {
  done_count: number
  retry_count: number
  sum_duration: number
  rpc_full_name: string | null
  last_submitted_at: string | null
  /**
   * ISO del INICIO más temprano del día (submitted_at − duration_seconds de la
   * entrega ganadora; migración 103) — la "primera tarea del día" del par
   * (día × usuario). Misma regla que `toInterval`: una fecha inválida o un
   * span que cruza la medianoche ART no cuenta; sin ganadoras válidas → null.
   */
  first_start_at: string | null
  /**
   * Bruto VÁLIDO del día (migración 104): Σ duración de las ganadoras con span
   * válido (`toInterval`). Excluye las tareas dejadas abiertas de un día para
   * el otro (caso auditado franco.gegon 2026-10-09: 17,5 h en UNA entrega) —
   * es el "bruto trabajado" de /analytics. `sum_duration` conserva la suma
   * cruda de todas las ganadoras (paridad de los consumidores previos).
   */
  sum_valid_duration: number
}

/**
 * Folds the raw rows of a SINGLE aggregate key. Callers group first: every row
 * must share the key's `(art_date, schema_id)` and normalized username.
 *
 *   - ms-order first, so the winner re-derivation and the first-wins identity
 *     follow the same chronological order the read path sees;
 *   - one winner per `(schema_id, task_id)` via `dedupeDeliveries` (max
 *     attempt_number, tie max submitted_at in ms);
 *   - `done_count` = winners, `retry_count` = rows − winners (attempt-agnostic);
 *   - `rpc_full_name` = first (ms order) subgroup winner's name, the
 *     seed-and-never-update value raw's `member.fullName` keeps;
 *   - `last_submitted_at` = the key's ms-max winner string;
 *   - `first_start_at` = MIN(start derivado) de las ganadoras (ISO), null si
 *     ninguna tiene un span válido (regla `toInterval`);
 *   - `sum_valid_duration` = Σ duración de las ganadoras con span válido.
 */
export function foldDeliveryDailyTotals(rows: DeliveryDailyRawRow[]): DeliveryDailyTotals {
  const ordered = [...rows].sort((a, b) => deliveryMsOf(a.submitted_at) - deliveryMsOf(b.submitted_at))
  // Totales: una fila por tarea real. El colapso de mismo arranque es del motor
  // de baches; aplicarlo acá convertía 149 tareas batch en 12 "sesiones" y
  // hundía `done_count` (Focos, /analytics, IRM).
  const winners = dedupeDeliveries(ordered, { collapseSameStart: false })

  let sumDuration = 0
  let sumValidDuration = 0
  let firstStartMs = Number.POSITIVE_INFINITY
  let lastMs = Number.NEGATIVE_INFINITY
  let lastSubmittedAt: string | null = null
  for (const winner of winners) {
    sumDuration += winner.duration_seconds
    const interval = toInterval(winner.submitted_at, winner.duration_seconds)
    if (interval !== null) {
      sumValidDuration += winner.duration_seconds
      if (interval.startMs < firstStartMs) firstStartMs = interval.startMs
    }
    const winnerMs = deliveryMsOf(winner.submitted_at)
    if (winnerMs > lastMs) {
      lastMs = winnerMs
      lastSubmittedAt = winner.submitted_at
    }
  }

  return {
    done_count: winners.length,
    retry_count: rows.length - winners.length,
    sum_duration: sumDuration,
    rpc_full_name: winners[0]?.rpc_full_name ?? null,
    last_submitted_at: lastSubmittedAt,
    first_start_at: Number.isFinite(firstStartMs) ? new Date(firstStartMs).toISOString() : null,
    sum_valid_duration: sumValidDuration,
  }
}

/**
 * Groups raw rows into aggregate rows keyed by
 * `(art_date, schema_id, normalizeDeliveryUsername(rpc_username))`. The stored
 * username is the NORMALIZED key — never re-normalize a stored key.
 */
export function foldDeliveryDaily(rows: DeliveryDailyRawRow[]): DeliveryDailyKey[] {
  type Group = { art_date: string; schema_id: string; rpc_username: string; rows: DeliveryDailyRawRow[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${username}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { art_date: row.art_date, schema_id: row.schema_id, rpc_username: username, rows: [row] })
  }

  const out: DeliveryDailyKey[] = []
  for (const group of groups.values()) {
    out.push({
      art_date: group.art_date,
      schema_id: group.schema_id,
      rpc_username: group.rpc_username,
      ...foldDeliveryDailyTotals(group.rows),
    })
  }
  return out
}

/** One folded `(art_date, schema_id, normalized username)` gap-stat row (084). */
export type DeliveryGapStatsKey = {
  art_date: string
  schema_id: string
  rpc_username: string
  /** Baches intra-día (≥ `BACHE_MIN_SECONDS`) del par, en segundos. */
  bache_seconds: number
  /** Cantidad de baches contados (mismo criterio que `totalSeconds`). */
  bache_count: number
}

/**
 * Intervalos por schema de un (día, usuario) — insumo de la cobertura
 * cross-iniciativa al calcular el bache diario.
 */
export type DeliveryDaySchemaIntervals = ReadonlyMap<string, readonly TaskInterval[]>

/** Cobertura por (día, usuario): qué hizo la persona en cada OTRA iniciativa. */
export type DeliveryGapCoverage = ReadonlyMap<string, DeliveryDaySchemaIntervals>

/** Clave del mapa de cobertura: día ART + username normalizado. */
export function gapCoverageKey(artDate: string, normalizedUsername: string): string {
  return `${artDate}\u0000${normalizedUsername}`
}

/**
 * Construye la cobertura cross-iniciativa a partir de las filas de TODAS las
 * iniciativas de un día (o de un rango): agrupa por (día, usuario) y, dentro de
 * cada uno, por schema, con los intervalos ya deduplicados.
 *
 * Existe porque `initiative_daily_gap_stats` se calculaba POR INICIATIVA y sin
 * saber que la persona estaba trabajando en otra: Daniel Camargo mostraba
 * 3 h 4 m de bache el 2026-10-21 en 1P Legacy cuando el bache real (con su
 * rotación por M6/Captcha) era de 28 min. La API de RRHH lee ese agregado, así
 * que tenía que nacer correcto.
 *
 * El filtro de idle-spans NO se hace acá: `buildNetGaps` ya descarta las
 * ventanas externas que son inactividad (`activeExternalWork`).
 */
export function buildGapCoverageByUserDay(
  rows: readonly DeliveryDailyRawRow[],
): DeliveryGapCoverage {
  type Bucket = Map<string, DeliveryDailyRawRow[]>
  const byUserDay = new Map<string, Bucket>()
  for (const row of rows) {
    const key = gapCoverageKey(row.art_date, normalizeDeliveryUsername(row.rpc_username))
    const bucket = byUserDay.get(key) ?? new Map<string, DeliveryDailyRawRow[]>()
    const list = bucket.get(row.schema_id) ?? []
    list.push(row)
    bucket.set(row.schema_id, list)
    byUserDay.set(key, bucket)
  }
  const out = new Map<string, DeliveryDaySchemaIntervals>()
  for (const [key, bucket] of byUserDay) {
    const perSchema = new Map<string, TaskInterval[]>()
    for (const [schemaId, list] of bucket) {
      const intervals: TaskInterval[] = []
      for (const winner of dedupeDeliveries(list)) {
        const interval = toInterval(winner.submitted_at, winner.duration_seconds)
        if (interval) intervals.push(interval)
      }
      if (intervals.length > 0) perSchema.set(schemaId, intervals)
    }
    if (perSchema.size > 0) out.set(key, perSchema)
  }
  return out
}

/**
 * Folds the raw rows into the DAILY gap aggregate `initiative_daily_gap_stats`
 * (migration 084, rework-baches T6.3). Shared by the boot backfill and the
 * write-path maintenance (`recomputeDeliveryDaily`) so BOTH derive the daily
 * bache from the same raw rows with the SAME rule the read path
 * (`aggregateMemberDeliveries`) uses: dedupe per `(schema_id, task_id)` and
 * `buildNetGaps` counted (threshold `BACHE_MIN_SECONDS`).
 *
 * `coverage` (opcional, 2026-10-28): intervalos de la MISMA persona en OTRAS
 * iniciativas ese día. Sin esto el agregado cuenta como bache el tiempo que la
 * persona trabajó en otra iniciativa — y ese número lo consume la API de RRHH.
 * Si no viene, el resultado es el histórico (por iniciativa, sin cobertura).
 *
 * No meetings/busy input: la mantención monta la carga de raw existente.
 */
export function foldDeliveryGapStats(
  rows: DeliveryDailyRawRow[],
  coverage?: DeliveryGapCoverage,
  /**
   * Tolerancia intra por schema (085). El fold agrupa por schema, así que la
   * resuelve por grupo: `remanente = net − M` para el bache de cada tarea.
   * Ausente = modelo histórico (sin resta).
   */
  intraToleranceOf?: (schemaId: string) => number,
): DeliveryGapStatsKey[] {
  type Group = { art_date: string; schema_id: string; rpc_username: string; rows: DeliveryDailyRawRow[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${username}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { art_date: row.art_date, schema_id: row.schema_id, rpc_username: username, rows: [row] })
  }

  const out: DeliveryGapStatsKey[] = []
  for (const group of groups.values()) {
    const winners = dedupeDeliveries(group.rows)
    const intervals: TaskInterval[] = []
    for (const winner of winners) {
      const interval = toInterval(
        winner.submitted_at,
        winner.duration_seconds,
        winner.session_submits_ms,
      )
      if (interval) intervals.push(interval)
    }
    const perSchema = coverage?.get(gapCoverageKey(group.art_date, group.rpc_username))
    const external: ExternalWorkInterval[] = []
    if (perSchema) {
      for (const [schemaId, list] of perSchema) {
        if (schemaId === group.schema_id) continue
        for (const interval of list) {
          external.push({ ...interval, initiativeName: null, schemaId })
        }
      }
    }
    const gaps = buildNetGaps(intervals, {
      thresholdSeconds: BACHE_MIN_SECONDS,
      ...(intraToleranceOf ? { intraToleranceSeconds: intraToleranceOf(group.schema_id) } : null),
      ...(external.length > 0 ? { coverage: external } : null),
    })
    out.push({
      art_date: group.art_date,
      schema_id: group.schema_id,
      rpc_username: group.rpc_username,
      bache_seconds: gaps.totalSeconds,
      bache_count: gaps.counted.length,
    })
  }
  return out
}

// ---------------------------------------------------------------------------
// Exceso de plataforma (rework-baches F6.5, R9.1) — motor compartido
// ---------------------------------------------------------------------------

/**
 * Tramo de un hueco de PLATAFORMA con su hueco PADRE. Es la proyección mínima
 * de un `NetGap` crudo (`kind="gap"`) que el modelo de exceso necesita: los
 * tramos del mismo `pushSplit` comparten `gapGroupFromMs`.
 */
export type PlatformGapPiece = {
  /** Borde inicial del hueco padre (ms UTC) — clave de agrupación. */
  gapGroupFromMs: number
  /** Borde final del hueco padre (ms UTC) — usado por la cobertura cross-iniciativa. */
  gapGroupToMs: number
  /** Inicio del tramo neto (ms UTC). */
  fromMs: number
  /** Fin del tramo neto (ms UTC). */
  toMs: number
  /** Segundos netos del tramo (post-pausas y post-reuniones). */
  seconds: number
}

/** Proyecta los tramos crudos del canónico al shape del modelo de exceso. */
export function platformGapPieces(netGaps: readonly NetGap[]): PlatformGapPiece[] {
  const out: PlatformGapPiece[] = []
  for (const gap of netGaps) {
    if (gap.kind !== "gap") continue
    if (typeof gap.gapGroupFromMs !== "number" || typeof gap.gapGroupToMs !== "number") continue
    // Tramos REALES no cubiertos (post-prorrateo). Sin `netRangesMs` el tramo
    // entero es neto (comportamiento histórico).
    const ranges =
      gap.netRangesMs && gap.netRangesMs.length > 0
        ? gap.netRangesMs
        : [{ fromMs: gap.fromMs, toMs: gap.toMs, seconds: gap.seconds }]
    for (const range of ranges) {
      out.push({
        gapGroupFromMs: gap.gapGroupFromMs,
        gapGroupToMs: gap.gapGroupToMs,
        fromMs: range.fromMs,
        toMs: range.toMs,
        seconds: range.seconds,
      })
    }
  }
  return out
}

/** Ventanas de reunión en ms UTC → intervalos en segundos del día ART. */
function busyToDaySeconds(busy: readonly MeetingWindowMs[]): MeetingBusyInterval[] {
  const out: MeetingBusyInterval[] = []
  for (const window of busy) {
    const startSec = msToArtDaySeconds(window.fromMs)
    const endSec = msToArtDaySeconds(window.toMs)
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
    out.push({ startSec, endSec })
  }
  return out
}

/**
 * Huecos del modelo de exceso a partir de los tramos crudos de plataforma
 * (`buildNetGaps.raw`): agrupa por hueco padre, suma el neto del padre (el gate
 * R4.3 lo aplica después el acumulador) y expone los tramos netos como
 * `ranges`. La reunión se descuenta POR TRAMO (`subtractBusyRanges`, misma
 * semántica anti doble-resta que planilla).
 */
export function platformExcessGapRanges(
  pieces: readonly PlatformGapPiece[],
  busy: readonly MeetingWindowMs[] = [],
): ExcessGapRange[] {
  const busySec = busyToDaySeconds(busy)
  const groups = new Map<number, PlatformGapPiece[]>()
  for (const piece of pieces) {
    const list = groups.get(piece.gapGroupFromMs)
    if (list) list.push(piece)
    else groups.set(piece.gapGroupFromMs, [piece])
  }
  const out: ExcessGapRange[] = []
  for (const group of groups.values()) {
    const netSeconds = group.reduce((sum, piece) => sum + piece.seconds, 0)
    const ranges: ExcessPiece[] = []
    for (const piece of group) {
      const fromSec = msToArtDaySeconds(piece.fromMs)
      const toSec = msToArtDaySeconds(piece.toMs)
      if (!Number.isFinite(fromSec) || !Number.isFinite(toSec) || !(toSec > fromSec)) continue
      ranges.push(...subtractBusyRanges(fromSec, toSec, busySec))
    }
    out.push({
      fromSec: msToArtDaySeconds(group[0].gapGroupFromMs),
      toSec: msToArtDaySeconds(group[0].gapGroupToMs),
      netSeconds,
      ranges,
    })
  }
  return out
}

/**
 * Huecos del modelo de exceso de UN día de UNA iniciativa de plataforma a
 * partir de sus intervalos YA deduplicados. FUENTE ÚNICA de la extracción del
 * exceso de plataforma (overview en vivo, diálogo y buckets persistidos
 * comparten esta llamada): `buildNetGaps` canónico (piso 10 min para el
 * conteo, raw preservado para el exceso).
 */
export function platformDayExcessGapRanges(
  intervals: ReadonlyArray<TaskInterval>,
  busy: readonly MeetingWindowMs[] = [],
  intraToleranceSeconds = 0,
  /**
   * Cobertura externa (trabajo de la misma persona en OTRA iniciativa/planilla).
   * Se pasa al canónico para que el exceso se PRORRATEE igual que la timeline:
   * solo el tramo realmente cubierto no aporta, el resto sí. Antes el caller
   * descartaba el hueco ENTERO si tocaba cobertura, y el header (que prorratea)
   * mostraba minutos pendientes que ningún bucket listaba.
   */
  coverage: ReadonlyArray<ExternalWorkInterval> = [],
  productivity: readonly MeetingWindowMs[] = [],
): ExcessGapRange[] {
  // Reunión y tramo declarado se excluyen como un solo bloque ocupado: el
  // segundo que cae en ambos no se resta dos veces (migración 124).
  const excluded = productivity.length > 0 ? [...busy, ...productivity] : busy
  const net = buildNetGaps(intervals, {
    thresholdSeconds: BACHE_MIN_SECONDS,
    ...(intraToleranceSeconds > 0 ? { intraToleranceSeconds } : null),
    ...(busy.length > 0 ? { busy } : {}),
    ...(coverage.length > 0 ? { coverage } : {}),
    ...(productivity.length > 0 ? { productivity } : {}),
  })
  // Los inter van por el acumulador crudo (piso M); el remanente intra ya
  // viene neto (`alreadyNetted`) y no se le vuelve a aplicar la tolerancia.
  return [
    ...platformExcessGapRanges(platformGapPieces(net.raw), excluded),
    ...net.intraExcess,
  ]
}

/** Una fila de exceso de plataforma lista para persistir en 082. */
export type DeliveryExcessBucket = {
  art_date: string
  schema_id: string
  /** `supabase:<schema_id>` — nunca colisiona con taskIds de planilla. */
  task_id: string
  /** `person:<personId>` (Supabase no tiene member de planilla). */
  scope_key: string
  period: ExcessPeriod
  excess_seconds: number
}

/**
 * Folds the raw delivery rows into the platform excess buckets (082,
 * rework-baches F6.5). Agrupa por `(art_date, schema_id, personId)` — el mismo
 * grupo con el que `buildSupabaseBaches` arma la timeline — y acumula el exceso
 * con el motor puro compartido. Los usernames sin match se saltean (no hay
 * persona a la que anclar el bucket). `personIdOf` recibe la clave NORMALIZADA
 * del username (misma que persiste el agregado).
 */
export function foldDeliveryExcessBuckets(
  rows: DeliveryDailyRawRow[],
  personIdOf: (normalizedUsername: string) => string | null,
  maxToleranceSeconds: number,
): DeliveryExcessBucket[] {
  type Group = { art_date: string; schema_id: string; personId: string; rows: DeliveryDailyRawRow[] }
  const groups = new Map<string, Group>()
  for (const row of rows) {
    const username = normalizeDeliveryUsername(row.rpc_username)
    const personId = personIdOf(username)
    if (!personId) continue
    const key = `${row.art_date}\u0000${row.schema_id}\u0000${personId}`
    const group = groups.get(key)
    if (group) group.rows.push(row)
    else groups.set(key, { art_date: row.art_date, schema_id: row.schema_id, personId, rows: [row] })
  }

  const out: DeliveryExcessBucket[] = []
  for (const group of groups.values()) {
    const intervals: TaskInterval[] = []
    for (const winner of dedupeDeliveries(group.rows)) {
      const interval = toInterval(
        winner.submitted_at,
        winner.duration_seconds,
        winner.session_submits_ms,
      )
      if (interval) intervals.push(interval)
    }
    // Modelo cortito (bache-overtime-in-tarea 2026-09-30): piso M (`G <= M`
    // transición, `M < G < 600` cortito = `G` completo). Mismo acumulador que
    // planilla/overview (fuente única).
    const buckets: ExcessBucket[] = accumulateCortitoBucketsForGaps(
      platformDayExcessGapRanges(intervals, [], maxToleranceSeconds),
      maxToleranceSeconds,
    )
    for (const bucket of buckets) {
      if (bucket.excessSeconds <= 0) continue
      out.push({
        art_date: group.art_date,
        schema_id: group.schema_id,
        task_id: `supabase:${group.schema_id}`,
        scope_key: `person:${group.personId}`,
        period: bucket.period,
        excess_seconds: bucket.excessSeconds,
      })
    }
  }
  return out
}
