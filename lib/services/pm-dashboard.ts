/**
 * PM dashboard service — agregados read-only cross-tenant para el bento /pm
 * (spec pm-dashboard, design pm-dashboard-rework).
 *
 * Un solo contrato `getPmDashboard(filters)` que orquesta en `Promise.all`
 * consultas SQL acotadas por bloque (patrón analytics.ts) y arma
 * `PmDashboardData`. Solo lectura; el guard requirePm() es responsabilidad
 * de la página. Las reglas M1/M2 reusan constantes y dominio compartidos
 * (LATE_LOGIN_THRESHOLD, utcMinutesOfDay, lib/domain/location) — cero drift
 * con el detector de notifications.
 *
 * Día ART: jornada [D 11:00 UTC, D+1 11:00 UTC) = [D 08:00 ART, D+1 08:00 ART)
 * — misma convención que hasEarlierLoginToday/getPmUserDayAction; los bounds
 * se comparan de forma
 * lexicográfica sobre el ISO (SQLite parsea el sufijo Z en date()).
 */
import { query, queryOne } from "@/lib/db/query-switch"
import { listMembersGlobalWithPerson, type GlobalMember } from "@/lib/db/repos/members-switch"
import { listDeliveriesByRange } from "@/lib/db/repos/initiatives-switch"
import { getActiveForRange } from "@/lib/db/repos/gap-justifications-switch"
import type { AccessLogEntry, AccessLogGroup } from "@/lib/db/repos/login-logs-switch"
import { LATE_LOGIN_THRESHOLD } from "@/lib/services/notifications"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { celulaByPersonIndex } from "@/lib/services/daily-tasks"
import { listOfficialOnDate } from "@/lib/db/repos/peopleforce-switch"
import { addDays, eachDateInRange, toArgHour, toArgTime, utcMinutesOfDay } from "@/lib/domain/date"
import { LOCATION_HISTORY_WINDOW, isLocationChange, previousLocations } from "@/lib/domain/location"
import { buildNetGaps, isIdleSpan, msToArtDaySeconds, normalizeInitiativeName, toInterval } from "@/lib/domain/seguimiento"
import { BACHE_MIN_SECONDS, applyFlexBreaks, clampedJustificationSeconds, parseBacheDaySeconds, type FlexBreakItem, type MeetingWindowMs } from "@/lib/domain/baches"
import { isCoveredByWindows, secondsOfDay } from "@/lib/services/task-sheets"
import { listMeetingsByPersonsAndDates } from "@/lib/db/repos/meetings-switch"
import { listSheetRowsByMembersAndDate } from "@/lib/db/repos/task-sheets-switch"

// ---------------------------------------------------------------------------
// Contratos
// ---------------------------------------------------------------------------

export type PmFilters = {
  desde: string
  hasta: string
  /** null = todas las células. */
  celula: string | null
}

export type LateLoginRow = {
  personId: string
  personName: string | null
  celula: string | null
  /** Jornada ART del primer ingreso. */
  date: string
  firstLoginAt: string
  /** Hora ART (HH:MM) del primer ingreso. */
  time: string
  /** Google photo URL — null when unknown. */
  picture: string | null
}

export type LocationChangeRow = {
  personId: string
  personName: string | null
  celula: string | null
  location: string | null
  previousLocations: string[]
}

export type GapRow = {
  taskId: string
  title: string
  /** Célula REAL de la iniciativa (task.created_by → users.celula);
   * null solo si el creador no tiene célula (R5 — bucket "Sin célula"). */
  celula: string | null
  gapSeconds: number
  gapMinutes: number
}

/**
 * Umbral de "bache largo": vive en dominio puro (lib/domain/baches) para que
 * la UI lo importe sin arrastrar el service al cliente. Re-exportado por
 * compatibilidad con quien ya lo consumía desde acá.
 */
import { LONG_BACHE_MINUTES } from "@/lib/domain/baches"
export { LONG_BACHE_MINUTES }

/** Persona afectada por baches dentro de una iniciativa. */
export type GapMemberLeader = {
  memberId: string
  /** people.id para filas Supabase; ausente en sheets. */
  personId?: string
  personName: string
  celula: string | null
  /** Minutos totales sobre el umbral en el período. */
  minutes: number
  /**
   * Split por justificaciones activas (spec V1): lo justificado se RESTA
   * para el tono/conteo azul, el total crudo (`minutes`) queda intacto.
   * justifiedMinutes nunca supera a minutes (tope).
   */
  justifiedMinutes: number
  /** minutes − justifiedMinutes. */
  unjustifiedMinutes: number
  /** Jornadas (miembro-día) con al menos un bache. */
  bacheDays: number
  /** Jornadas con bache largo (≥ LONG_BACHE_MINUTES acumulados). */
  longBacheDays: number
}

/** Una iniciativa vista "para adentro": quiénes concentran el tiempo inactivo. */
export type GapInitiativeInsight = {
  taskId: string
  title: string
  celula: string | null
  /** Neto pendiente (suma de unjustifiedMinutes de los leaders). */
  totalMinutes: number
  bacheDays: number
  longBacheDays: number
  /** Personas ordenadas por minutos desc. */
  leaders: GapMemberLeader[]
}

/** Una persona con actividad registrada en una iniciativa (foto de `hasta`). */
export type TrabajoPersona = {
  personId: string
  personName: string
  celula: string | null
  /** Google photo URL — null when unknown. */
  picture: string | null
}

/**
 * Una iniciativa con actividad registrada en la fecha `hasta`: quién trabaja
 * en qué (nombre elegido por consistencia con el resto del dominio en
 * español: `iniciativas`, `baches`, `ausentes`).
 */
export type TrabajoPorIniciativa = {
  /** Misma key mergeada que `iniciativas` (`sheets:<taskId>` / `supabase:<schemaId>`, primer wins). */
  key: string
  /** Mismo título que `iniciativas` (ambas cards acuerdan). */
  title: string
  celula: string | null
  /** taskId/schemaId detrás de `key` — para el link a /seguimiento. */
  schemaRef: string
  /** Personas dedupadas de la iniciativa, ordenadas por nombre (es-locale). */
  personas: TrabajoPersona[]
}

export type PmDashboardData = {
  kpis: {
    activos: number
    /** Marcas de asistencia en la fecha `hasta` (default hoy). */
    presentesHoy: number
    /** % de primeros ingresos a horario (≤ 09:30 ART); null sin logins. */
    puntualidadPct: number | null
    /** SUM neto pendiente del período (crudo menos justificado activo), en minutos (redondeado). */
    bachesMinutos: number
  }
  redZone: {
    lateLogins: LateLoginRow[]
    locationChanges: LocationChangeRow[]
    gaps: GapRow[]
  }
  /** Personas del roster (matched) que NO ingresaron sesión en la fecha `hasta`. */
  ausentes: { personId: string; personName: string; celula: string | null; onLeave: boolean; picture: string | null }[]
  ingresos: {
    daily: { date: string; onTime: number; late: number }[]
    /** Por célula; null = bucket "Sin célula" (solo matcheados sin member). */
    byCelula: { celula: string | null; latePct: number }[]
  }
  /** Logs de acceso del período, solo matched=1 (el unmatched no sirve). */
  accessLogs: AccessLogGroup[]
  /** Distribución horaria ART de los accesos: SIEMPRE 24 buckets (0..23),
   * derivados de las mismas rows que accessLogs (re-ingresos cuentan). */
  accessByHour: { hour: number; count: number }[]
  /** Ranking de ubicaciones de acceso (desc por conteo, empate alfabético);
   * los accesos sin ubicación no figuran. */
  accessByGeo: { location: string; count: number }[]
  /** Personas ÚNICAS por ubicación (mismo orden que accessByGeo) — el modal
   * del donut lista una sola vez a cada persona de la porción clickeada. */
  accessByGeoPeople: { location: string; people: { personName: string; celula: string | null }[] }[]
  /** Iniciativas (Sheets + Supabase, mergeadas por nombre normalizado) con
   * las tareas realizadas SOLO en la fecha `hasta`. */
  iniciativas: { key: string; title: string; celula: string | null; doneToday: number }[]
  /** Baches agrupados por (día, tarea, célula). */
  baches: { date: string; taskId: string; title: string; celula: string | null; gapSeconds: number }[]
  /** Analítica de baches por iniciativa: quiénes concentran el tiempo inactivo. */
  gapInsights: GapInitiativeInsight[]
  /**
   * Top de los baches MÁS GRANDES sin filtrar por iniciativa (spec 2026-09):
   * persona + iniciativa del bache + minutos + fecha, desc por tamaño. Es la
   * vista DEFAULT del ranking; el selector por iniciativa usa gapInsights.
   */
  topBaches: TopBacheRow[]
  /**
   * Quién trabaja en qué iniciativa en la fecha `hasta`: snapshot de la
   * actividad REGISTRADA ese día (explícitamente NO realtime). Una sección
   * por iniciativa con ≥1 persona; iniciativas ordenadas como `iniciativas`
   * (doneToday desc, luego título es-locale).
   */
  trabajoPorIniciativa: TrabajoPorIniciativa[]
}

/** Un bache (jornada miembro-día dentro de una iniciativa) del ranking general. */
export type TopBacheRow = {
  memberId: string
  /** people.id para filas Supabase (memberId "" — sin member de planilla). */
  personId?: string
  personName: string
  celula: string | null
  taskId: string
  title: string
  /** Minutos sobre el umbral de esa jornada (redondeado). */
  minutes: number
  /**
   * Split por justificaciones activas (spec V1): lo justificado se RESTA
   * para el tono/conteo azul, el total crudo (`minutes`) queda intacto.
   * justifiedMinutes nunca supera a minutes (tope).
   */
  justifiedMinutes: number
  /** minutes − justifiedMinutes. */
  unjustifiedMinutes: number
  date: string
}

// ---------------------------------------------------------------------------
// Umbrales
// ---------------------------------------------------------------------------

/** 09:30 ART = 12:30 UTC — fuente única importada del detector (D6). */
const LATE_MINUTES_UTC = LATE_LOGIN_THRESHOLD.hour * 60 + LATE_LOGIN_THRESHOLD.minute

// ---------------------------------------------------------------------------
// Consultas (agregados read-only, acotados por período)
// ---------------------------------------------------------------------------

type FirstLoginRow = { personId: string; personName: string | null; artDay: string; firstLogin: string; picture: string | null }

/** Primer ingreso por (persona, jornada ART) — base de M1 y puntualidad. */
async function queryFirstLogins(bounds: [string, string]): Promise<FirstLoginRow[]> {
  return query<FirstLoginRow>(
    {
      // Postgres deltas: unquoted camelCase aliases fold to lowercase (quote
      // them), `date(x,'-11 hours')` -> to_char over the UTC-shifted timestamp,
      // and every non-aggregated SELECT column must appear in GROUP BY (SQLite
      // allowed the bare p.* columns; p.id = l.person_id is a PK join, so the
      // extra grouping keys do not change the groups).
      libsql: `SELECT l.person_id AS personId,
            p.display_name AS personName,
            p.picture AS picture,
            date(l.logged_in_at, '-11 hours') AS artDay,
            MIN(l.logged_in_at) AS firstLogin
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.person_id IS NOT NULL
       AND l.logged_in_at >= ? AND l.logged_in_at < ?
     GROUP BY l.person_id, artDay`,
      supabase: `SELECT l.person_id AS "personId",
            p.display_name AS "personName",
            p.picture AS "picture",
            to_char((l.logged_in_at - interval '11 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "artDay",
            MIN(l.logged_in_at) AS "firstLogin"
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.person_id IS NOT NULL
       AND l.logged_in_at >= ? AND l.logged_in_at < ?
     GROUP BY l.person_id, p.display_name, p.picture, "artDay"`,
    },
    bounds,
  )
}

type WindowRow = { personId: string; loggedInAt: string; location: string | null; personName: string | null; rn: number }

/**
 * Login actual + LOCATION_HISTORY_WINDOW previas por persona (desc) —
 * réplica exacta del window del detector de location-change
 * (listRecentByPerson(personId, 8, logId)): tras descartar el login actual
 * en JS quedan EXACTAMENTE 8 previas (design D1).
 *
 * NOTA CAPA 1 (decisión documentada): a PROPÓSITO sin WHERE de rango. Acotar
 * el historial al período visible cambiaría números: con prediodos cortos
 * (el default de /pm es UN día) las previas quedarían truncadas y
 * previousLocations([]) vs. historial real invierte el resultado en casos
 * borde (falsos positivos/negativos M2). Correctitud sobre ahorro — el
 * ahorro de esta pantalla viene del roster reusado + el deliveries único.
 */
async function queryLocationWindow(): Promise<WindowRow[]> {
  return query<WindowRow>(
    {
      // Postgres deltas: quoted camelCase aliases, row_number() is bigint
      // (cast to int), and a FROM subquery requires an alias.
      libsql: `SELECT person_id AS personId, logged_in_at AS loggedInAt, location, display_name AS personName, rn
     FROM (
       SELECT l.person_id, l.logged_in_at, l.location, p.display_name,
              ROW_NUMBER() OVER (PARTITION BY l.person_id ORDER BY l.logged_in_at DESC) AS rn
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       WHERE l.matched = 1 AND l.person_id IS NOT NULL
     )
     WHERE rn <= ?`,
      supabase: `SELECT person_id AS "personId", logged_in_at AS "loggedInAt", location, display_name AS "personName", rn
     FROM (
       SELECT l.person_id, l.logged_in_at, l.location, p.display_name,
              ROW_NUMBER() OVER (PARTITION BY l.person_id ORDER BY l.logged_in_at DESC)::int AS rn
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       WHERE l.matched = 1 AND l.person_id IS NOT NULL
     ) AS ranked
     WHERE rn <= ?`,
    },
    // El detector compara contra 8 previas EXCLUYENDO el log actual, así que
    // la ventana trae actual + 8 (9 filas) y el slice(1) deja las 8 previas.
    [LOCATION_HISTORY_WINDOW + 1],
  )
}

/** Filas de login del período (matched=1), asc — para agrupar logs de acceso
 * y derivar la analítica horaria/geo. El límite alto (2000) evita subcontar
 * períodos largos sin paginar (design pm-ui-revamp). */
const ACCESS_ROWS_LIMIT = 2000

async function queryAccessRows(bounds: [string, string]): Promise<AccessLogEntry[]> {
  const rows = await query<{
    id: string
    person_id: string | null
    email: string
    logged_in_at: string
    ip: string | null
    location: string | null
    user_agent: string | null
    matched: number
    person_name: string | null
    person_picture: string | null
  }>(
    `SELECT l.id, l.person_id, l.email, l.logged_in_at, l.ip, l.location, l.user_agent, l.matched,
            p.display_name AS person_name, p.picture AS person_picture
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.logged_in_at >= ? AND l.logged_in_at < ?
     ORDER BY l.logged_in_at ASC
     LIMIT ${ACCESS_ROWS_LIMIT}`,
    bounds,
  )
  return rows.map((r) => ({
    id: r.id,
    personId: r.person_id,
    email: r.email,
    loggedInAt: r.logged_in_at,
    ip: r.ip,
    location: r.location,
    userAgent: r.user_agent,
    matched: r.matched === 1,
    personName: r.person_name,
    picture: r.person_picture,
  }))
}

async function queryActivos(celula: string | null): Promise<number> {
  const row = await queryOne<{ n: number }>(
    {
      // Postgres COUNT() is bigint (string); cast to int.
      libsql: `SELECT COUNT(*) AS n FROM members m
     JOIN users u ON u.id = m.user_id
     WHERE m.status = 'active'${celula ? " AND u.celula = ?" : ""}`,
      supabase: `SELECT COUNT(*)::int AS n FROM members m
     JOIN users u ON u.id = m.user_id
     WHERE m.status = 'active'${celula ? " AND u.celula = ?" : ""}`,
    },
    celula ? [celula] : [],
  )
  return Number(row?.n ?? 0)
}

async function queryPresentesHoy(hasta: string, celula: string | null): Promise<number> {
  const row = await queryOne<{ n: number }>(
    {
      // Postgres COUNT(DISTINCT ...) is bigint (string); cast to int.
      libsql: `SELECT COUNT(DISTINCT a.member_id) AS n FROM attendance a
     JOIN users u ON u.id = a.user_id
     WHERE a.date = ?${celula ? " AND u.celula = ?" : ""}`,
      supabase: `SELECT COUNT(DISTINCT a.member_id)::int AS n FROM attendance a
     JOIN users u ON u.id = a.user_id
     WHERE a.date = ?${celula ? " AND u.celula = ?" : ""}`,
    },
    celula ? [hasta, celula] : [hasta],
  )
  return Number(row?.n ?? 0)
}

type GapStatRow = {
  taskId: string
  date: string
  memberId: string
  gapSeconds: number
  doneCount: number
  title: string
  sheetUrl: string | null
  /** Célula del MEMBER (fila de stats) — granularidad del bloque baches. */
  celula: string | null
  /** Célula del CREADOR de la tarea (task.created_by → users.celula) — la
   * célula real de la iniciativa para la zona roja y el bloque iniciativas. */
  taskCelula: string | null
}

/** Stats 'done' del período con la célula del member y la del creador. */
async function queryGapStats(desde: string, hasta: string): Promise<GapStatRow[]> {
  return query<GapStatRow>(
    {
      // Postgres folds unquoted camelCase aliases to lowercase; quote them.
      libsql: `SELECT tds.task_id AS taskId, tds.date AS date, tds.member_id AS memberId,
            tds.total_gap_seconds AS gapSeconds, tds.count AS doneCount,
            t.title, t.sheet_url AS sheetUrl, u.celula AS celula, cu.celula AS taskCelula
     FROM task_daily_stats tds
     JOIN tasks t ON t.id = tds.task_id
     LEFT JOIN members m ON m.id = tds.member_id
     LEFT JOIN users u ON u.id = m.user_id
     LEFT JOIN users cu ON cu.id = t.created_by
     WHERE tds.result = 'done' AND tds.date >= ? AND tds.date <= ?`,
      supabase: `SELECT tds.task_id AS "taskId", tds.date AS date, tds.member_id AS "memberId",
            tds.total_gap_seconds AS "gapSeconds", tds.count AS "doneCount",
            t.title, t.sheet_url AS "sheetUrl", u.celula AS celula, cu.celula AS "taskCelula"
     FROM task_daily_stats tds
     JOIN tasks t ON t.id = tds.task_id
     LEFT JOIN members m ON m.id = tds.member_id
     LEFT JOIN users u ON u.id = m.user_id
     LEFT JOIN users cu ON cu.id = t.created_by
     WHERE tds.result = 'done' AND tds.date >= ? AND tds.date <= ?`,
    },
    [desde, hasta],
  )
}

// ---------------------------------------------------------------------------
// API pública
// ---------------------------------------------------------------------------

/**
 * Todo el bento del PM en un render: zona roja (M1/M2/M6), KPIs y bloques.
 * Cada bloque es un agregado acotado; el mapeo persona→célula es el índice
 * central `celulaByPersonIndex` (design D2): persona en célula X ⇔
 * index[personId]?.includes(X); sin personId o sin member → bucket
 * "Sin célula" (null).
 */
export async function getPmDashboard(
  filters: PmFilters,
  opts?: {
    /**
     * Roster ya cargado por el caller (CAPA 1): /pm lo lee para validar el
     * filtro de célula — reusarlo acá evita el segundo scan completo del
     * roster por render. Mismas filas, cero queries extra.
     */
    roster?: GlobalMember[]
  },
): Promise<PmDashboardData> {
  const { desde, hasta, celula } = filters
  const celulaIndex = await celulaByPersonIndex()
  // Jornada ART [D 08:00 ART, D+1 08:00 ART) = [D 11:00 UTC, D+1 11:00 UTC).
  const bounds: [string, string] = [`${desde}T11:00:00.000Z`, `${addDays(hasta, 1)}T11:00:00.000Z`]

  /** Célula de display de una persona (primera de su índice). */
  const celulaOf = (personId: string | null): string | null =>
    personId ? (celulaIndex[personId]?.[0] ?? null) : null

  /** ¿La persona pertenece a la célula filtrada? (D2 — sin filtro, todas). */
  const inFilter = (personId: string | null): boolean => {
    if (!celula) return true
    if (!personId) return false
    return (celulaIndex[personId] ?? []).includes(celula)
  }

  const [firstRows, windowRows, accessRows, activos, presentesHoy, gapStats, roster, rangeDeliveries, activeJustifications] =
    await Promise.all([
      queryFirstLogins(bounds),
      queryLocationWindow(),
      queryAccessRows(bounds),
      queryActivos(celula),
      queryPresentesHoy(hasta, celula),
      queryGapStats(desde, hasta),
      opts?.roster ? Promise.resolve(opts.roster) : listMembersGlobalWithPerson(),
      listDeliveriesByRange(desde, hasta),
      // Justificaciones activas del rango — UNA query; el split justificado/
      // sin-justificar matchea en memoria (sin N+1, sin recomputar ventanas
      // por fila: ver nota en el split de gapInsights).
      getActiveForRange(desde, hasta),
    ])
  // Las entregas del día `hasta` son un subconjunto del rango ya leído —
  // filtrar en memoria evita la segunda query (mismo orden: el sort por
  // submitted_at del rango se preserva en el filtro).
  const deliveries = rangeDeliveries.filter((d) => d.art_date === hasta)

  // ---- M1 + puntualidad + ingresos (una sola pasada sobre firstRows) ----
  const lateLogins: LateLoginRow[] = []
  const byDay = new Map<string, { onTime: number; late: number }>()
  const byCelula = new Map<string | null, { onTime: number; late: number }>()
  let onTimeTotal = 0
  let lateTotal = 0

  for (const row of firstRows) {
    if (!inFilter(row.personId)) continue
    const isLate = utcMinutesOfDay(row.firstLogin) > LATE_MINUTES_UTC
    const day = byDay.get(row.artDay) ?? { onTime: 0, late: 0 }
    const cellKey = celulaOf(row.personId)
    const cell = byCelula.get(cellKey) ?? { onTime: 0, late: 0 }
    if (isLate) {
      lateLogins.push({
        personId: row.personId,
        personName: row.personName,
        celula: cellKey,
        date: row.artDay,
        firstLoginAt: row.firstLogin,
        time: toArgTime(new Date(row.firstLogin)),
        picture: row.picture,
      })
      day.late += 1
      cell.late += 1
      lateTotal += 1
    } else {
      day.onTime += 1
      cell.onTime += 1
      onTimeTotal += 1
    }
    byDay.set(row.artDay, day)
    byCelula.set(cellKey, cell)
  }
  lateLogins.sort((a, b) => b.firstLoginAt.localeCompare(a.firstLoginAt))

  const firstLoginTotal = onTimeTotal + lateTotal
  const puntualidadPct = firstLoginTotal === 0 ? null : Math.round((onTimeTotal / firstLoginTotal) * 100)

  const ingresosDaily = eachDateInRange(desde, hasta).map((date) => {
    const day = byDay.get(date) ?? { onTime: 0, late: 0 }
    return { date, onTime: day.onTime, late: day.late }
  })
  const ingresosByCelula = [...byCelula.entries()]
    .map(([celulaKey, v]) => ({
      celula: celulaKey,
      latePct: Math.round((v.late / (v.onTime + v.late)) * 100),
    }))
    .sort((a, b) => b.latePct - a.latePct || (a.celula ?? "").localeCompare(b.celula ?? "", "es"))

  // ---- M2 — cambio de ubicación (ventana de 8, regla del dominio) ----
  const locationChanges: LocationChangeRow[] = []
  const byPerson = new Map<string, WindowRow[]>()
  for (const row of windowRows) {
    const list = byPerson.get(row.personId)
    if (list) list.push(row)
    else byPerson.set(row.personId, [row])
  }
  for (const [personId, rows] of byPerson) {
    if (!inFilter(personId)) continue
    const current = rows[0] // rn=1 — el más reciente
    // Solo personas activas en el período: la ubicación actual debe caer
    // dentro del rango consultado.
    if (current.loggedInAt < bounds[0] || current.loggedInAt >= bounds[1]) continue
    if (!current.location) continue
    // slice(1) descarta el login actual → quedan las 8 previas del detector.
    const prev = previousLocations(rows.slice(1).map((r) => r.location))
    if (!isLocationChange(prev, current.location)) continue
    locationChanges.push({
      personId,
      personName: current.personName,
      celula: celulaOf(personId),
      location: current.location,
      previousLocations: prev,
    })
  }

  // ---- Logs de acceso (matched=1, agrupados por persona) + analítica ----
  const byAccessKey = new Map<string, AccessLogEntry[]>()
  const hourBuckets = new Array<number>(24).fill(0)
  const geoCounts = new Map<string, number>()
  // Personas ÚNICAS por ubicación (para el modal del donut: una sola vez por
  // persona, sin penalizar a las ubicaciones con un único registro).
  const geoPeople = new Map<string, Map<string, string>>()
  for (const entry of accessRows) {
    if (!inFilter(entry.personId)) continue
    const key = entry.personId ?? `email:${entry.email.toLowerCase()}`
    const list = byAccessKey.get(key)
    if (list) list.push(entry)
    else byAccessKey.set(key, [entry])
    // Analítica horaria ART: misma TZ que el resto del service; los
    // re-ingresos cuentan (a diferencia de M1, acá es volumen de accesos).
    hourBuckets[toArgHour(new Date(entry.loggedInAt))] += 1
    if (entry.location) {
      geoCounts.set(entry.location, (geoCounts.get(entry.location) ?? 0) + 1)
      if (entry.personId) {
        let people = geoPeople.get(entry.location)
        if (!people) {
          people = new Map()
          geoPeople.set(entry.location, people)
        }
        if (!people.has(entry.personId) && entry.personName) {
          people.set(entry.personId, entry.personName)
        }
      }
    }
  }
  const accessLogs: AccessLogGroup[] = [...byAccessKey.values()].map((entries) => {
    const first = entries[0]
    return {
      personId: first.personId,
      personName: first.personName,
      email: first.email,
      matched: first.matched,
      picture: first.picture,
      first,
      entries,
      total: entries.length,
    }
  })
  accessLogs.sort((a, b) => b.first.loggedInAt.localeCompare(a.first.loggedInAt))

  const accessByHour = hourBuckets.map((count, hour) => ({ hour, count }))
  const accessByGeo = [...geoCounts.entries()]
    .map(([location, count]) => ({ location, count }))
    .sort((a, b) => b.count - a.count || a.location.localeCompare(b.location, "es"))
  const accessByGeoPeople = [...geoPeople.entries()]
    .map(([location, people]) => ({
      location,
      people: [...people.entries()]
        .map(([personId, personName]) => ({ personName, celula: celulaOf(personId) }))
        .sort((a, b) => a.personName.localeCompare(b.personName, "es")),
    }))
    .sort((a, b) => a.location.localeCompare(b.location, "es"))

  // ---- Ausentes: personas del roster (matched) SIN acceso en la fecha `hasta` ----
  // La jornada corta a las 08:00 ART (offset −11h), igual que el resto del
  // sistema: quien ingresó 8:52/8:55 YA está presente ese día y no
  // debe figurar como ausente (spec 2026-09: "considerar a partir de las 8am").
  const artDayOfIso = (iso: string): string => new Date(new Date(iso).getTime() - 11 * 60 * 60 * 1000).toISOString().slice(0, 10)
  const accessedOnHasta = new Set<string>()
  for (const entry of accessRows) {
    if (!entry.personId) continue
    if (artDayOfIso(entry.loggedInAt) === hasta) accessedOnHasta.add(entry.personId)
  }
  // Además del login, la MARCACIÓN de asistencia cuenta como "presente": hay
  // gente que entra (marca asistencia) sin pasar por el login OAuth de la
  // app — sin esto, Ana Videla / Juan Revay figuraban ausentes con su
  // asistencia registrada (spec 2026-09).
  const attendanceByDate = await query<{ member_id: string }>(
    "SELECT DISTINCT member_id FROM attendance WHERE date = ?",
    [hasta],
  )
  const memberToPerson = new Map<string, string>()
  for (const member of roster) {
    if (member.personId) memberToPerson.set(member.id, member.personId)
  }
  const attendedOnHasta = new Set<string>()
  for (const row of attendanceByDate) {
    const personId = memberToPerson.get(row.member_id)
    if (personId) attendedOnHasta.add(personId)
  }
  const personByMember = new Map<string, { personName: string; celula: string | null; picture: string | null }>()
  for (const member of roster) {
    if (!member.personId || personByMember.has(member.personId)) continue
    personByMember.set(member.personId, {
      personName: member.displayName ?? member.name,
      celula: member.celula ?? null,
      picture: member.picture,
    })
  }

  /**
   * Cuentas de TEST que no deben figurar en el listado de ausentes (spec
   * 2026-09): pares (displayName, célula) hardcodeados. Solo afectan a esta
   * tabla — el resto del dashboard las trata normal.
   */
  const AUSENTES_EXCLUDED: ReadonlyArray<{ personName: string; celula: string | null }> = [
    { personName: "test", celula: "Celula 5" },
    { personName: "Test Diego", celula: "Celula 3" },
  ]
  const isExcludedAusente = (personName: string, celula: string | null): boolean =>
    AUSENTES_EXCLUDED.some(
      (excluded) =>
        excluded.personName.toLowerCase() === personName.toLowerCase() &&
        (excluded.celula ?? "").toLowerCase() === (celula ?? "").toLowerCase(),
    )

  // Los ausentes en licencia oficial (REQ-7) se quedan LISTADOS (nunca se
  // filtran) y se marcan onLeave para el badge; los counts no cambian.
  const ausentesBase = [...personByMember.entries()]
    .filter(
      ([personId]) =>
        inFilter(personId) && !accessedOnHasta.has(personId) && !attendedOnHasta.has(personId),
    )
    .filter(([, info]) => !isExcludedAusente(info.personName, info.celula))
  const onLeaveSet = new Set<string>()
  if (ausentesBase.length > 0) {
    const leaves = await listOfficialOnDate(ausentesBase.map(([personId]) => personId), hasta)
    for (const leave of leaves) onLeaveSet.add(leave.personId)
  }
  const ausentes = ausentesBase
    .map(([personId, info]) => ({
      personId,
      personName: info.personName,
      celula: info.celula,
      onLeave: onLeaveSet.has(personId),
      picture: info.picture,
    }))
    .sort((a, b) => a.personName.localeCompare(b.personName, "es"))

  // ---- Split justificado/sin-justificar (spec V1 + Supabase por persona) ----
  // NOTA DE COSTO (decisión documentada): matcheamos por agregado
  // (task, member[, fecha]) en sheets y (task, person[, fecha]) en Supabase,
  // en vez de recomputar las ventanas de cada fila con el core del diálogo.
  // Recomputar costaría una lectura de planilla + busy-index por fila (top 10
  // + todos los leaders de todas las iniciativas: ~100 queries extra por
  // render del dashboard). El match por agregado es O(1) queries y suficiente:
  // la justificación ancla a (task, member|person, fecha, desde, hasta) y sus
  // minutos se restan con tope en el total crudo.
  //
  // FIX wall-vs-net (2026-09-14, lunch-only desde la regla flexible
  // 2026-09-16): cada justificación aporta min(wall*60, net de SU ventana) —
  // el net sale de la MISMA matemática del splitter (solo almuerzo, sin
  // meetings) sin leer filas. Sin esto, una fila wall restaba de más del
  // total neto y la card divergía del detalle. El agregado es suma de aportes
  // por ventana; el total crudo queda intacto. Los meetings no entran en el
  // aporte puro: el total del día (que sí los incluye) cape la suma. El
  // auto-break flexible NO entra acá: vive por-gap en el overview de baches,
  // independiente de las justificaciones.
  //
  // El split alimenta los NETOS que ordenan y totalizan: leaders e insights
  // ordenan por unjustifiedMinutes, los totalMinutes de cada insight y el KPI
  // bachesMinutos son netos. El crudo (`minutes`) queda intacto para el
  // display del split (rojo + azul inline).
  const justifiedSecondsByTaskMemberDay = new Map<string, number>()
  const justifiedSecondsByTaskMember = new Map<string, number>()
  const justifiedSecondsByTaskPersonDay = new Map<string, number>()
  const justifiedSecondsByTaskPerson = new Map<string, number>()
  for (const justification of activeJustifications) {
    const clampedSec = clampedJustificationSeconds(
      justification.minutes,
      justification.windowFrom,
      justification.windowTo,
    )
    if (justification.personId) {
      const dayKey = `${justification.taskId}|${justification.personId}|${justification.gapDate}`
      const personKey = `${justification.taskId}|${justification.personId}`
      justifiedSecondsByTaskPersonDay.set(dayKey, (justifiedSecondsByTaskPersonDay.get(dayKey) ?? 0) + clampedSec)
      justifiedSecondsByTaskPerson.set(personKey, (justifiedSecondsByTaskPerson.get(personKey) ?? 0) + clampedSec)
    } else {
      const dayKey = `${justification.taskId}|${justification.memberId}|${justification.gapDate}`
      const memberKey = `${justification.taskId}|${justification.memberId}`
      justifiedSecondsByTaskMemberDay.set(dayKey, (justifiedSecondsByTaskMemberDay.get(dayKey) ?? 0) + clampedSec)
      justifiedSecondsByTaskMember.set(memberKey, (justifiedSecondsByTaskMember.get(memberKey) ?? 0) + clampedSec)
    }
  }
  /** Tope: lo justificado nunca supera el total crudo (los minutos quedan intactos). */
  const splitJustified = (totalMinutes: number, justifiedSum: number): { justifiedMinutes: number; unjustifiedMinutes: number } => {
    const justifiedMinutes = Math.max(0, Math.min(totalMinutes, Math.round(justifiedSum)))
    return { justifiedMinutes, unjustifiedMinutes: totalMinutes - justifiedMinutes }
  }

  // ---- M6 + baches + iniciativas (una pasada sobre gapStats) ----
  const gapByTask = new Map<string, { title: string; celula: string | null; sum: number }>()
  const memberAggByTask = new Map<string, Map<string, { minutes: number; bacheDays: number; longDays: number }>>()
  const baches: PmDashboardData["baches"] = []
  const iniciativasMap = new Map<string, { taskId: string; title: string; celula: string | null; doneByDay: Map<string, number> }>()
  let bachesUnjustifiedSeconds = 0

  for (const row of gapStats) {
    if (celula && row.celula !== celula) continue
    if (row.sheetUrl) {
      let ini = iniciativasMap.get(row.taskId)
      if (!ini) {
        // Célula REAL de la iniciativa: la del supervisor creador
        // (task.created_by → users.celula); null solo si el creador no
        // tiene célula — el bucket "Sin célula" no se usa sin motivo (R5).
        ini = { taskId: row.taskId, title: row.title, celula: row.taskCelula, doneByDay: new Map() }
        iniciativasMap.set(row.taskId, ini)
      }
      ini.doneByDay.set(row.date, (ini.doneByDay.get(row.date) ?? 0) + Number(row.doneCount))
    }
    if (Number(row.gapSeconds) > 0) {
      const gapSeconds = Number(row.gapSeconds)
      // KPI neto: la misma resta con tope del split, pero en segundos para
      // no cambiar el redondeo del caso sin justificaciones. El aporte ya
      // viene clampeado por ventana (wall-vs-net), solo se topea al total.
      const justifiedSeconds = Math.min(
        gapSeconds,
        justifiedSecondsByTaskMemberDay.get(`${row.taskId}|${row.memberId}|${row.date}`) ?? 0,
      )
      bachesUnjustifiedSeconds += Math.max(0, gapSeconds - justifiedSeconds)
      baches.push({ date: row.date, taskId: row.taskId, title: row.title, celula: row.celula, gapSeconds: Number(row.gapSeconds) })
      const agg = gapByTask.get(row.taskId) ?? { title: row.title, celula: row.taskCelula, sum: 0 }
      agg.sum += Number(row.gapSeconds)
      gapByTask.set(row.taskId, agg)

      // Desglose por persona para gapInsights (jornada = miembro-día).
      let membersAgg = memberAggByTask.get(row.taskId)
      if (!membersAgg) {
        membersAgg = new Map()
        memberAggByTask.set(row.taskId, membersAgg)
      }
      const member = membersAgg.get(row.memberId) ?? { minutes: 0, bacheDays: 0, longDays: 0 }
      member.minutes += Number(row.gapSeconds) / 60
      member.bacheDays += 1
      if (Number(row.gapSeconds) >= LONG_BACHE_MINUTES * 60) member.longDays += 1
      membersAgg.set(row.memberId, member)
    }
  }
  const gaps: GapRow[] = [...gapByTask.entries()].map(([taskId, agg]) => ({
    taskId,
    title: agg.title,
    celula: agg.celula,
    gapSeconds: agg.sum,
    gapMinutes: Math.round(agg.sum / 60),
  }))
  gaps.sort((a, b) => b.gapSeconds - a.gapSeconds)
  baches.sort((a, b) => a.date.localeCompare(b.date) || b.gapSeconds - a.gapSeconds)

  // ---- Iniciativas del día `hasta` (Sheets + Supabase mergeadas por nombre) ----
  const nameByMemberId = new Map(roster.map((member) => [member.id, { name: member.displayName ?? member.name, celula: member.celula ?? null }]))
  const todayBySheet = [...iniciativasMap.entries()].map(([taskId, ini]) => ({
    key: `sheets:${taskId}`,
    title: ini.title,
    celula: ini.celula,
    done: ini.doneByDay.get(hasta) ?? 0,
  }))
  const todayBySupa = new Map<string, { title: string; done: number }>()
  for (const delivery of deliveries) {
    const entry = todayBySupa.get(delivery.schema_id) ?? { title: delivery.initiative_name ?? delivery.schema_id, done: 0 }
    entry.done += 1
    todayBySupa.set(delivery.schema_id, entry)
  }
  const mergedInitiatives = new Map<string, { key: string; title: string; celula: string | null; doneToday: number }>()
  const addInitiative = (key: string, title: string, celula: string | null, done: number): void => {
    const name = normalizeInitiativeName(title) || title
    const existing = mergedInitiatives.get(name)
    if (existing) {
      existing.doneToday += done
      return
    }
    mergedInitiatives.set(name, { key, title, celula, doneToday: done })
  }
  for (const ini of todayBySheet) addInitiative(ini.key, ini.title, ini.celula, ini.done)
  for (const [schemaId, supa] of todayBySupa) addInitiative(`supabase:${schemaId}`, supa.title, null, supa.done)
  const iniciativas = [...mergedInitiatives.values()]
    .sort((a, b) => b.doneToday - a.doneToday || a.title.localeCompare(b.title, "es"))

  // ---- Baches "para adentro": por iniciativa → quiénes concentran minutos ----
  // Totales y orden NETOS (lo justificado descuenta); el crudo por leader
  // (`minutes`) queda intacto para el display del split. bacheDays /
  // longBacheDays siguen contando jornadas (granularidad de día, sin
  // atribución por ventana en este path por agregado).
  const gapInsights: GapInitiativeInsight[] = [...memberAggByTask.entries()]
    .map(([taskId, members]) => {
      const meta = gapByTask.get(taskId)
      // Se descartan miembros que ya no existen en el roster (miembros
      // borrados): sus stats quedaron en task_daily_stats y serían ruido
      // "Miembro eliminado" en el donut y el ranking.
      const leaders = [...members.entries()]
        .filter(([memberId]) => nameByMemberId.has(memberId))
        .map(([memberId, agg]) => {
          const total = Math.round(agg.minutes)
          const split = splitJustified(total, (justifiedSecondsByTaskMember.get(`${taskId}|${memberId}`) ?? 0) / 60)
          return {
            memberId,
            personName: nameByMemberId.get(memberId)!.name,
            celula: nameByMemberId.get(memberId)!.celula,
            minutes: total,
            ...split,
            bacheDays: agg.bacheDays,
            longBacheDays: agg.longDays,
          }
        })
        .sort((a, b) => b.unjustifiedMinutes - a.unjustifiedMinutes || b.minutes - a.minutes)
      return {
        taskId,
        title: meta?.title ?? "",
        celula: meta?.celula ?? null,
        totalMinutes: leaders.reduce((sum, leader) => sum + leader.unjustifiedMinutes, 0),
        bacheDays: leaders.reduce((sum, leader) => sum + leader.bacheDays, 0),
        longBacheDays: leaders.reduce((sum, leader) => sum + leader.longBacheDays, 0),
        leaders,
      }
    })
    .sort((a, b) => b.totalMinutes - a.totalMinutes)

  // ---- Baches de SUPABASE (plataforma): mismos agregados que sheets, con el
  // algoritmo canónico (buildNetGaps + piso 10 min, almuerzo descontado) +
  // cobertura cross-schema y cross-source + break flexible por-gap (S3, mismas
  // reglas exactas que el overview y que el diálogo: overlap estricto, sin
  // prorrateo, idle-spans que no cubren, flex cronológico por persona/tarea).
  // Sin esto el top-10 sumaba tiempo cubierto que el detalle excluye (ej:
  // 208' + 11' + 15' = 234' en vez de 26'). La vista del PM incluye ambas
  // fuentes. ----
  const uniqueSupUsernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
  for (const delivery of rangeDeliveries) {
    const key = delivery.rpc_username.trim().toLowerCase()
    if (!uniqueSupUsernames.has(key)) {
      uniqueSupUsernames.set(key, { rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name })
    }
  }
  const supaMatches = await preloadRpcMatches([...uniqueSupUsernames.values()])
  const supaByPerson = new Map<string, typeof rangeDeliveries>()
  for (const delivery of rangeDeliveries) {
    const match = supaMatches.get(delivery.rpc_username.trim().toLowerCase())
    if (!match || match.status !== "matched") continue
    const list = supaByPerson.get(match.personId)
    if (list) list.push(delivery)
    else supaByPerson.set(match.personId, [delivery])
  }

  // Cobertura cross-schema por (persona, día): trabajo NO-idle por schema
  // (espejo de buildSupabaseBaches — los idle-spans son inactividad probada y
  // no cubren). La propia iniciativa se excluye al filtrar por schemaId.
  type SupaCoverEntry = { startSec: number; endSec: number; schemaId: string }
  const supaCoverByPersonDay = new Map<string, SupaCoverEntry[]>()
  for (const [personId, deliveries] of supaByPerson) {
    if (!inFilter(personId)) continue
    const byDay = new Map<string, typeof deliveries>()
    for (const delivery of deliveries) {
      const list = byDay.get(delivery.art_date)
      if (list) list.push(delivery)
      else byDay.set(delivery.art_date, [delivery])
    }
    for (const [artDay, rows] of byDay) {
      const items = rows
        .map((d) => {
          const iv = toInterval(d.submitted_at, d.duration_seconds)
          return iv ? { ...iv, schemaId: d.schema_id } : null
        })
        .filter((iv): iv is { startMs: number; endMs: number; schemaId: string } => iv !== null)
      const entries: SupaCoverEntry[] = []
      for (const item of items) {
        if (isIdleSpan(item, items)) continue
        const startSec = msToArtDaySeconds(item.startMs)
        const endSec = msToArtDaySeconds(item.endMs)
        if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
        entries.push({ startSec, endSec, schemaId: item.schemaId })
      }
      if (entries.length > 0) supaCoverByPersonDay.set(`${personId}|${artDay}`, entries)
    }
  }

  // Huecos contados por (persona, día, schema), ya netos de cobertura
  // cross-schema (la cobertura de planilla, que necesita queries, se aplica
  // en el paso siguiente sobre los días candidatos).
  type SupaCountedGap = {
    personId: string
    artDay: string
    schemaId: string
    title: string
    /** HH:MM ART (misma precisión que el overview: minuto truncado). */
    from: string
    to: string
    seconds: number
  }
  const countedGaps: SupaCountedGap[] = []
  // Reuniones por (persona, día) en UNA query (exclusión total 2026-09-16):
  // el top Supabase no cuenta baches con reunión (espejo del overview).
  const busyByPersonDay = new Map<string, MeetingWindowMs[]>()
  try {
    const personIds = [...supaByPerson.keys()].filter((p) => inFilter(p))
    const dateArts = [...new Set([...supaByPerson.values()].flatMap((rows) => rows.map((r) => r.art_date)))]
    if (personIds.length > 0 && dateArts.length > 0) {
      const meetings = await listMeetingsByPersonsAndDates(personIds, dateArts)
      for (const m of meetings) {
        const fromMs = new Date(m.start).getTime()
        const toMs = new Date(m.end).getTime()
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) continue
        const key = `${m.personId}|${m.dateArt}`
        const list = busyByPersonDay.get(key)
        if (list) list.push({ fromMs, toMs })
        else busyByPersonDay.set(key, [{ fromMs, toMs }])
      }
    }
  } catch {
    // Best-effort: sin reuniones, el top queda como antes.
  }
  for (const [personId, deliveries] of supaByPerson) {
    if (!inFilter(personId)) continue
    // Por (día ART, schema): la timeline del día en ESA iniciativa.
    const byDaySchema = new Map<string, typeof deliveries>()
    for (const delivery of deliveries) {
      const key = `${delivery.art_date}|${delivery.schema_id}`
      const list = byDaySchema.get(key)
      if (list) list.push(delivery)
      else byDaySchema.set(key, [delivery])
    }
    for (const [key, rows] of byDaySchema) {
      const [artDay, schemaId] = key.split("|")
      const intervals = rows
        .map((r) => {
          const iv = toInterval(r.submitted_at, r.duration_seconds)
          if (!iv) return null
          return { ...iv, key: r.schema_id, source: "supabase", initiativeName: r.initiative_name ?? null }
        })
        .filter((iv): iv is { startMs: number; endMs: number; key: string; source: string; initiativeName: string | null } => iv !== null)
        .sort((a, b) => a.startMs - b.startMs)
      const busy = busyByPersonDay.get(`${personId}|${artDay}`) ?? []
      const net = buildNetGaps(intervals, {
        thresholdSeconds: BACHE_MIN_SECONDS,
        ...(busy.length > 0 ? { busy } : null),
      })
      const cover = supaCoverByPersonDay.get(`${personId}|${artDay}`) ?? []
      const title = rows[0]?.initiative_name ?? schemaId
      for (const gap of net.counted) {
        const from = toArgTime(new Date(gap.fromMs))
        const to = toArgTime(new Date(gap.toMs))
        const fromSec = parseBacheDaySeconds(from) ?? NaN
        const toSec = parseBacheDaySeconds(to) ?? NaN
        if (Number.isFinite(fromSec) && Number.isFinite(toSec) && cover.length > 0) {
          if (isCoveredByWindows(fromSec, toSec, cover.filter((c) => c.schemaId !== schemaId))) continue
        }
        countedGaps.push({ personId, artDay, schemaId, title, from, to, seconds: gap.seconds })
      }
    }
  }

  // Cobertura de planilla (misma dirección que el overview): filas de la
  // persona en el día, cualquier tarea. Carga acotada a los (persona, día)
  // con huecos (1 query indexada por fecha con movimiento).
  const personIdByMember = new Map<string, string>()
  const memberIdsByPerson = new Map<string, string[]>()
  for (const member of roster) {
    if (!member.personId) continue
    personIdByMember.set(member.id, member.personId)
    const list = memberIdsByPerson.get(member.personId)
    if (list) list.push(member.id)
    else memberIdsByPerson.set(member.personId, [member.id])
  }
  const candidateDays = new Map<string, Set<string>>()
  for (const gap of countedGaps) {
    let set = candidateDays.get(gap.artDay)
    if (!set) {
      set = new Set()
      candidateDays.set(gap.artDay, set)
    }
    set.add(gap.personId)
  }
  const planillaCoverByPersonDay = new Map<string, Array<{ startSec: number; endSec: number }>>()
  for (const [artDay, personIds] of candidateDays) {
    const memberIds = [...new Set([...personIds].flatMap((p) => memberIdsByPerson.get(p) ?? []))]
    if (memberIds.length === 0) continue
    const rows = await listSheetRowsByMembersAndDate(memberIds, artDay)
    for (const row of rows) {
      if (!row.timestampStart || !row.timestampEnd) continue
      const personId = personIdByMember.get(row.memberId)
      if (!personId || !personIds.has(personId)) continue
      const startSec = secondsOfDay(row.timestampStart)
      const endSec = secondsOfDay(row.timestampEnd)
      if (!Number.isFinite(startSec) || !Number.isFinite(endSec) || endSec <= startSec) continue
      const key = `${personId}|${artDay}`
      const list = planillaCoverByPersonDay.get(key)
      if (list) list.push({ startSec, endSec })
      else planillaCoverByPersonDay.set(key, [{ startSec, endSec }])
    }
  }

  // Supervivientes (también netos de planilla) + flex por (persona, tarea).
  const survivors: SupaCountedGap[] = []
  for (const gap of countedGaps) {
    const planilla = planillaCoverByPersonDay.get(`${gap.personId}|${gap.artDay}`) ?? []
    if (planilla.length > 0) {
      const fromSec = parseBacheDaySeconds(gap.from) ?? NaN
      const toSec = parseBacheDaySeconds(gap.to) ?? NaN
      if (Number.isFinite(fromSec) && Number.isFinite(toSec) && isCoveredByWindows(fromSec, toSec, planilla)) {
        continue
      }
    }
    survivors.push(gap)
  }
  const flexGroups = new Map<string, Array<{ gap: SupaCountedGap; item: FlexBreakItem }>>()
  for (const gap of survivors) {
    const key = `${gap.personId}|supabase:${gap.schemaId}`
    const item: FlexBreakItem = { date: gap.artDay, from: gap.from, to: gap.to, seconds: gap.seconds, autoBreak: false }
    const list = flexGroups.get(key)
    if (list) list.push({ gap, item })
    else flexGroups.set(key, [{ gap, item }])
  }
  const autoByGap = new Map<SupaCountedGap, number>()
  for (const list of flexGroups.values()) {
    list.sort((a, b) =>
      a.gap.artDay === b.gap.artDay ? a.gap.from.localeCompare(b.gap.from) : a.gap.artDay.localeCompare(b.gap.artDay),
    )
    const items = list.map((entry) => entry.item)
    applyFlexBreaks(items)
    list.forEach((entry, index) => {
      autoByGap.set(entry.gap, items[index].autoBreak ? (items[index].autoBreakSeconds ?? 0) : 0)
    })
  }
  const netSecondsOf = (gap: SupaCountedGap): number => Math.max(0, gap.seconds - (autoByGap.get(gap) ?? 0))

  type SupaAgg = { seconds: number; days: number }
  const supaBySchema = new Map<string, { title: string; byPerson: Map<string, SupaAgg>; byPersonDay: Map<string, SupaAgg> }>()
  const supaTopRows: TopBacheRow[] = []
  const netByPersonDaySchema = new Map<string, { personId: string; artDay: string; schemaId: string; title: string; seconds: number }>()
  for (const gap of survivors) {
    const key = `${gap.personId}|${gap.artDay}|${gap.schemaId}`
    const net = netSecondsOf(gap)
    const entry = netByPersonDaySchema.get(key)
    if (entry) entry.seconds += net
    else netByPersonDaySchema.set(key, { personId: gap.personId, artDay: gap.artDay, schemaId: gap.schemaId, title: gap.title, seconds: net })
  }
  for (const entry of netByPersonDaySchema.values()) {
    if (entry.seconds <= 0) continue
    const personName = personByMember.get(entry.personId)?.personName ?? "Miembro"
    let schema = supaBySchema.get(entry.schemaId)
    if (!schema) {
      schema = { title: entry.title, byPerson: new Map(), byPersonDay: new Map() }
      supaBySchema.set(entry.schemaId, schema)
    }
    const personAgg = schema.byPerson.get(entry.personId) ?? { seconds: 0, days: 0 }
    personAgg.seconds += entry.seconds
    personAgg.days += 1
    schema.byPerson.set(entry.personId, personAgg)
    // Snapshot por día (copia): byPersonDay guarda el neto de ESA jornada,
    // nunca la referencia al acumulado (aliasing inflaba longBacheDays cuando
    // el acumulado superaba el umbral aunque ningún día lo hiciera).
    schema.byPersonDay.set(`${entry.personId}|${entry.artDay}`, { seconds: entry.seconds, days: 1 })
    const supaTaskId = `supabase:${entry.schemaId}`
    const supaTotal = Math.round(entry.seconds / 60)
    const supaSplit = splitJustified(supaTotal, (justifiedSecondsByTaskPersonDay.get(`${supaTaskId}|${entry.personId}|${entry.artDay}`) ?? 0) / 60)
    supaTopRows.push({
      memberId: "",
      personId: entry.personId,
      personName,
      celula: celulaOf(entry.personId),
      taskId: supaTaskId,
      title: entry.title,
      minutes: supaTotal,
      ...supaSplit,
      date: entry.artDay,
    })
  }
  const supaInsights: GapInitiativeInsight[] = [...supaBySchema.entries()].map(([schemaId, schema]) => {
    const taskId = `supabase:${schemaId}`
    const leaders = [...schema.byPerson.entries()]
      .map(([personId, agg]) => {
        const total = Math.round(agg.seconds / 60)
        const split = splitJustified(total, (justifiedSecondsByTaskPerson.get(`${taskId}|${personId}`) ?? 0) / 60)
        return {
          memberId: "",
          personId,
          personName: personByMember.get(personId)?.personName ?? "Miembro",
          celula: celulaOf(personId),
          minutes: total,
          ...split,
          bacheDays: agg.days,
          // Por persona (clave personId|día): el conteo global por schema
          // inflaba a todos los leaders con los días largos ajenos.
          longBacheDays: [...schema.byPersonDay.entries()].filter(
            ([key, a]) => key.startsWith(`${personId}|`) && a.seconds >= LONG_BACHE_MINUTES * 60,
          ).length,
        }
      })
      .sort((a, b) => b.unjustifiedMinutes - a.unjustifiedMinutes || b.minutes - a.minutes)
    return {
      taskId,
      title: schema.title,
      celula: null,
      totalMinutes: leaders.reduce((sum, leader) => sum + leader.unjustifiedMinutes, 0),
      bacheDays: leaders.reduce((sum, leader) => sum + leader.bacheDays, 0),
      longBacheDays: leaders.reduce((sum, leader) => sum + leader.longBacheDays, 0),
      leaders,
    }
  })

  const gapInsightsAll = [...gapInsights, ...supaInsights].sort((a, b) => b.totalMinutes - a.totalMinutes)

  // ---- Top de baches MÁS GRANDES (ranking general, sin filtro de iniciativa):
  // cada jornada miembro-día con gap > 0 es un bache — persona + iniciativa,
  // fusionando sheets (stats) y supabase (timelines). Orden NETO (lo
  // justificado descuenta); el crudo por fila (`minutes`) queda intacto. ----
  const topBaches: TopBacheRow[] = [
    ...gapStats
      .filter((row) => Number(row.gapSeconds) > 0 && nameByMemberId.has(row.memberId) && (celula ? row.celula === celula : true))
      .map((row) => {
        const total = Math.round(Number(row.gapSeconds) / 60)
        const split = splitJustified(
          total,
          (justifiedSecondsByTaskMemberDay.get(`${row.taskId}|${row.memberId}|${row.date}`) ?? 0) / 60,
        )
        return {
          memberId: row.memberId,
          personName: nameByMemberId.get(row.memberId)!.name,
          celula: row.celula,
          taskId: row.taskId,
          title: row.title,
          minutes: total,
          ...split,
          date: row.date,
        }
      }),
    ...supaTopRows,
  ]
    .sort((a, b) => b.unjustifiedMinutes - a.unjustifiedMinutes || b.minutes - a.minutes)
    .slice(0, 10)

  // ---- Quién trabaja en qué iniciativa (snapshot `hasta`, NO realtime) ----
  // Reusa filas YA cargadas (cero queries nuevas, cero N+1):
  // - Sheets: (taskId → personIds) desde `gapStats` filtrado a `date === hasta`
  //   (filas done del día), member → person vía roster (mismo patrón que
  //   gapInsights: se saltean members fuera del roster).
  // - Supabase: (schemaId → personIds) desde `deliveries` (ya filtrado a
  //   `hasta`), rpc_username → person vía el bulk `supaMatches`
  //   (preloadRpcMatches, ya calculado arriba). Unmatched → skip silencioso
  //   (la superficie unmatched ya existe en otro lado).
  // - Merge sheets+supabase por nombre normalizado EXACTO como
  //   `mergedInitiatives` (sheets primero, primer key wins) y títulos de
  //   `iniciativas` para que ambas cards acuerden. Filtro global de célula
  //   con la misma regla `inFilter(personId)`; iniciativas vacías se ocultan.
  const memberById = new Map(roster.map((member) => [member.id, member]))
  const sheetsPeopleByTask = new Map<string, { title: string; byPerson: Map<string, TrabajoPersona> }>()
  for (const row of gapStats) {
    if (row.date !== hasta) continue
    const member = memberById.get(row.memberId)
    if (!member?.personId) continue
    const personId = member.personId
    if (!inFilter(personId)) continue
    const info = personByMember.get(personId)
    let entry = sheetsPeopleByTask.get(row.taskId)
    if (!entry) {
      entry = { title: row.title, byPerson: new Map() }
      sheetsPeopleByTask.set(row.taskId, entry)
    }
    if (!entry.byPerson.has(personId)) {
      entry.byPerson.set(personId, {
        personId,
        personName: info?.personName ?? member.displayName ?? member.name,
        celula: celulaOf(personId) ?? info?.celula ?? member.celula ?? null,
        picture: info?.picture ?? member.picture ?? null,
      })
    }
  }
  const supaPeopleBySchema = new Map<string, { title: string; byPerson: Map<string, TrabajoPersona> }>()
  for (const delivery of deliveries) {
    const match = supaMatches.get(delivery.rpc_username.trim().toLowerCase())
    if (!match || match.status !== "matched") continue
    const personId = match.personId
    if (!inFilter(personId)) continue
    const info = personByMember.get(personId)
    const title = delivery.initiative_name ?? delivery.schema_id
    let entry = supaPeopleBySchema.get(delivery.schema_id)
    if (!entry) {
      entry = { title, byPerson: new Map() }
      supaPeopleBySchema.set(delivery.schema_id, entry)
    }
    if (!entry.byPerson.has(personId)) {
      entry.byPerson.set(personId, {
        personId,
        personName: info?.personName ?? delivery.rpc_full_name ?? delivery.rpc_username,
        celula: celulaOf(personId) ?? info?.celula ?? null,
        picture: info?.picture ?? null,
      })
    }
  }
  // Base ordenada como `iniciativas` (doneToday desc, título es-locale): el
  // filtrado posterior preserva ese orden.
  const trabajoByName = new Map<
    string,
    { key: string; title: string; celula: string | null; schemaRef: string; byPerson: Map<string, TrabajoPersona> }
  >()
  for (const ini of iniciativas) {
    const name = normalizeInitiativeName(ini.title) || ini.title
    if (trabajoByName.has(name)) continue
    trabajoByName.set(name, {
      key: ini.key,
      title: ini.title,
      celula: ini.celula,
      schemaRef: ini.key.startsWith("sheets:") ? ini.key.slice("sheets:".length) : ini.key.slice("supabase:".length),
      byPerson: new Map(),
    })
  }
  for (const entry of sheetsPeopleByTask.values()) {
    const target = trabajoByName.get(normalizeInitiativeName(entry.title) || entry.title)
    if (!target) continue
    for (const [personId, persona] of entry.byPerson) {
      if (!target.byPerson.has(personId)) target.byPerson.set(personId, persona)
    }
  }
  for (const entry of supaPeopleBySchema.values()) {
    const target = trabajoByName.get(normalizeInitiativeName(entry.title) || entry.title)
    if (!target) continue
    for (const [personId, persona] of entry.byPerson) {
      if (!target.byPerson.has(personId)) target.byPerson.set(personId, persona)
    }
  }
  const trabajoPorIniciativa: TrabajoPorIniciativa[] = [...trabajoByName.values()]
    .filter((entry) => entry.byPerson.size > 0)
    .map((entry) => ({
      key: entry.key,
      title: entry.title,
      celula: entry.celula,
      schemaRef: entry.schemaRef,
      personas: [...entry.byPerson.values()].sort((a, b) => a.personName.localeCompare(b.personName, "es")),
    }))

  return {
    kpis: {
      activos,
      presentesHoy,
      puntualidadPct,
      bachesMinutos: Math.round(bachesUnjustifiedSeconds / 60),
    },
    redZone: { lateLogins, locationChanges, gaps },
    ausentes,
    ingresos: { daily: ingresosDaily, byCelula: ingresosByCelula },
    accessLogs,
    accessByHour,
    accessByGeo,
    accessByGeoPeople,
    iniciativas,
    baches,
    gapInsights: gapInsightsAll,
    topBaches,
    trabajoPorIniciativa,
  }
}