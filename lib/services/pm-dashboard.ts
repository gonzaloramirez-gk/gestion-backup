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
import type { AccessLogEntry, AccessLogGroup } from "@/lib/db/repos/login-logs-switch"
import { LATE_LOGIN_THRESHOLD } from "@/lib/services/notifications"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { celulaByPersonIndex } from "@/lib/services/daily-tasks"
import { listOfficialOnDate } from "@/lib/db/repos/peopleforce-switch"
import {
  listActiveJustificationsByMembers,
  listActiveJustificationsByMembersAndDates,
} from "@/lib/db/repos/attendance-justifications-switch"
import { getUserById } from "@/lib/db/repos/users-switch"
import { listSanctionsCovering } from "@/lib/db/repos/timeoff-switch"
import { addDays, eachDateInRange, toArgHour, toArgTime, utcMinutesOfDay } from "@/lib/domain/date"
import { LOCATION_HISTORY_WINDOW, isLocationChange, previousLocations } from "@/lib/domain/location"
import { normalizeInitiativeName } from "@/lib/domain/seguimiento"
import { LONG_BACHE_MINUTES, bacheMinutes } from "@/lib/domain/baches"
import { summarizeBacheTotals } from "@/lib/domain/bache-summary"
import { loadBachesOverview, type BacheCelulaGroup, type BacheTaskEntry } from "@/lib/services/baches-overview"
import type { AttendanceJustification } from "@/lib/domain"

/**
 * Justificación de inasistencia tal como la renderiza el dashboard: el motivo
 * del dominio + el nombre del autor (para "ver el detalle").
 */
export type AttendanceJustificationView = AttendanceJustification & { authorName: string | null }

/** Índice personId → member ids del roster global (para resolver justificaciones). */
function buildMemberIdsByPerson(roster: GlobalMember[]): Map<string, string[]> {
  const map = new Map<string, string[]>()
  for (const member of roster) {
    if (!member.personId) continue
    const list = map.get(member.personId)
    if (list) list.push(member.id)
    else map.set(member.personId, [member.id])
  }
  return map
}

/** Nombres de usuario de los autores usados en un set de justificaciones. */
async function loadAuthorNames(justifications: Iterable<AttendanceJustification>): Promise<Map<string, string>> {
  const authorIds = [...new Set([...justifications].map((j) => j.authorUserId))]
  const names = new Map<string, string>()
  for (const authorId of authorIds) {
    const author = await getUserById(authorId)
    if (author) names.set(authorId, author.username)
  }
  return names
}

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
  /** Justificación de ingreso tardío activa (migration 110), o null. */
  justification: AttendanceJustificationView | null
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
    /**
     * Neto pendiente del período (bache + exceso, redondeado) desde la capa
     * canónica compartida: `round(Σ netSeconds / 60)`. Es EXACTAMENTE el
     * número que muestra el supervisor para el mismo scope.
     */
    bachesMinutos: number
  }
  redZone: {
    lateLogins: LateLoginRow[]
    locationChanges: LocationChangeRow[]
    gaps: GapRow[]
  }
  /** Personas del roster (matched) que NO ingresaron sesión en la fecha `hasta`. */
  ausentes: {
    personId: string
    personName: string
    celula: string | null
    onLeave: boolean
    onSanction: boolean
    picture: string | null
    /** Justificación de inasistencia activa de la fecha (migration 109), o null. */
    justification: AttendanceJustificationView | null
  }[]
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

export type FirstLoginRow = { personId: string; personName: string | null; artDay: string; firstLogin: string; picture: string | null }

/**
 * Primer ingreso por (persona, jornada ART) — base de M1 y puntualidad.
 *
 * Exportada (aditivo, cero cambio de comportamiento) para la pestaña Tardíos
 * de /pm/matcheadores: el mismo agregado read-only acotado por período, con
 * bounds del mes en vez del rango del dashboard.
 */
export async function queryFirstLogins(bounds: [string, string]): Promise<FirstLoginRow[]> {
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
            coalesce(pf.full_name, p.display_name) AS "personName",
            coalesce(pf.avatar_url, p.picture) AS "picture",
            to_char((l.logged_in_at - interval '11 hours') AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS "artDay",
            MIN(l.logged_in_at) AS "firstLogin"
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     LEFT JOIN auth_custom.profiles pf ON pf.id = p.profile_id
     WHERE l.matched = 1 AND l.person_id IS NOT NULL
       AND l.logged_in_at >= ? AND l.logged_in_at < ?
     GROUP BY l.person_id, p.display_name, p.picture, pf.full_name, pf.avatar_url, "artDay"`,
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
       SELECT l.person_id, l.logged_in_at, l.location,
              coalesce(pf.full_name, p.display_name) AS display_name,
              ROW_NUMBER() OVER (PARTITION BY l.person_id ORDER BY l.logged_in_at DESC)::int AS rn
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       LEFT JOIN auth_custom.profiles pf ON pf.id = p.profile_id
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
    ip_country: string | null
    ip_asn: string | null
    ip_org: string | null
    ipwho_country: string | null
    ipwho_asn: string | null
    ipwho_org: string | null
    ipwho_location: string | null
    ip_is_vpn: number | null
    ip_is_proxy: number | null
    ip_verdict: string | null
    ip_score: number | null
    ip_confidence: number | null
    ip_signals: string | null
    ip_request_id: string | null
    ip_risk: string | null
  }>(
    {
      libsql: `SELECT l.id, l.person_id, l.email, l.logged_in_at, l.ip, l.location, l.user_agent, l.matched,
            l.ip_country, l.ip_asn, l.ip_org, l.ipwho_country, l.ipwho_asn, l.ipwho_org, l.ipwho_location,
            l.ip_is_vpn, l.ip_is_proxy, l.ip_verdict, l.ip_score,
            l.ip_confidence, l.ip_signals, l.ip_request_id, l.ip_risk,
            p.display_name AS person_name, p.picture AS person_picture
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.logged_in_at >= ? AND l.logged_in_at < ?
     ORDER BY l.logged_in_at ASC
     LIMIT ${ACCESS_ROWS_LIMIT}`,
      supabase: `SELECT l.id, l.person_id, l.email, l.logged_in_at, l.ip, l.location, l.user_agent, l.matched,
            l.ip_country, l.ip_asn, l.ip_org, l.ipwho_country, l.ipwho_asn, l.ipwho_org, l.ipwho_location,
            l.ip_is_vpn, l.ip_is_proxy, l.ip_verdict, l.ip_score,
            l.ip_confidence, l.ip_signals, l.ip_request_id, l.ip_risk,
            coalesce(pf.full_name, p.display_name) AS person_name,
            coalesce(pf.avatar_url, p.picture) AS person_picture
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     LEFT JOIN auth_custom.profiles pf ON pf.id = p.profile_id
     WHERE l.matched = 1 AND l.logged_in_at >= ? AND l.logged_in_at < ?
     ORDER BY l.logged_in_at ASC
     LIMIT ${ACCESS_ROWS_LIMIT}`,
    },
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
    ipCountry: r.ip_country,
    ipAsn: r.ip_asn,
    ipOrg: r.ip_org,
    ipwhoCountry: r.ipwho_country,
    ipwhoAsn: r.ipwho_asn,
    ipwhoOrg: r.ipwho_org,
    ipwhoLocation: r.ipwho_location,
    ipIsVpn: r.ip_is_vpn === null ? null : r.ip_is_vpn === 1,
    ipIsProxy: r.ip_is_proxy === null ? null : r.ip_is_proxy === 1,
    ipVerdict: r.ip_verdict,
    ipScore: r.ip_score,
    ipConfidence: r.ip_confidence,
    ipSignals: parseIpSignals(r.ip_signals),
    ipRequestId: r.ip_request_id,
    ipRisk: r.ip_risk === "vpn" || r.ip_risk === "suspicious" ? r.ip_risk : null,
  }))
}

/** `ip_signals` es un JSON array de strings; un JSON corrupto no rompe el dashboard. */
function parseIpSignals(value: string | null): string[] {
  if (!value) return []
  try {
    const parsed = JSON.parse(value) as unknown
    return Array.isArray(parsed) ? parsed.filter((s): s is string => typeof s === "string") : []
  } catch {
    return []
  }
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
  doneCount: number
  title: string
  sheetUrl: string | null
  /** Célula del MEMBER (fila de stats) — filtro del bloque iniciativas. */
  celula: string | null
  /** Célula del CREADOR de la tarea (task.created_by → users.celula) — la
   * célula real de la iniciativa para la zona roja y el bloque iniciativas. */
  taskCelula: string | null
}

/**
 * Stats 'done' del período (task_daily_stats). Ya NO alimenta los baches: la
 * capa canónica los recalcula en vivo desde `task_sheet_rows`. Acá solo se
 * leen los DONE counts de iniciativas y las filas del snapshot "quién trabaja
 * en qué".
 */
async function queryGapStats(desde: string, hasta: string): Promise<GapStatRow[]> {
  return query<GapStatRow>(
    {
      // Postgres folds unquoted camelCase aliases to lowercase; quote them.
      libsql: `SELECT tds.task_id AS taskId, tds.date AS date, tds.member_id AS memberId,
            tds.count AS doneCount,
            t.title, t.sheet_url AS sheetUrl, u.celula AS celula, cu.celula AS taskCelula
     FROM task_daily_stats tds
     JOIN tasks t ON t.id = tds.task_id
     LEFT JOIN members m ON m.id = tds.member_id
     LEFT JOIN users u ON u.id = m.user_id
     LEFT JOIN users cu ON cu.id = t.created_by
     WHERE tds.result = 'done' AND tds.date >= ? AND tds.date <= ?`,
      supabase: `SELECT tds.task_id AS "taskId", tds.date AS date, tds.member_id AS "memberId",
            tds.count AS "doneCount",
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

  const rangeDeliveries = await listDeliveriesByRange(desde, hasta)
  const [firstRows, windowRows, accessRows, activos, presentesHoy, gapStats, roster, bacheGroups] =
    await Promise.all([
      queryFirstLogins(bounds),
      queryLocationWindow(),
      queryAccessRows(bounds),
      queryActivos(celula),
      queryPresentesHoy(hasta, celula),
      queryGapStats(desde, hasta),
      opts?.roster ? Promise.resolve(opts.roster) : listMembersGlobalWithPerson(),
      // UNA sola carga del overview canónico de baches para el rango + célula
      // (mismo motor que /pm/seguimiento/baches y /members/baches): KPI,
      // ranking/top-10, insights y donut del dashboard se derivan de acá.
      // Recibe las entregas del rango YA leídas arriba: cero query duplicada.
      loadBachesOverview(desde, hasta, celula ? [celula] : null, { preloadedDeliveries: rangeDeliveries }),
    ])
  // Las entregas del día `hasta` son un subconjunto del rango ya leído —
  // filtrar en memoria evita la segunda query (mismo orden: el sort por
  // submitted_at del rango se preserva en el filtro).
  const deliveries = rangeDeliveries.filter((d) => d.art_date === hasta)

  // ---- M1 + puntualidad + ingresos (una sola pasada sobre firstRows) ----
  // Índice person → members del roster global: resuelve justificaciones (que
  // viven por member) desde las filas del dashboard (que vienen por persona).
  const memberIdsByPerson = buildMemberIdsByPerson(roster)

  const lateLogins: LateLoginRow[] = []
  const byDay = new Map<string, { onTime: number; late: number }>()
  const byCelula = new Map<string | null, { onTime: number; late: number }>()
  let onTimeTotal = 0
  let lateTotal = 0

  // Pre-carga de justificaciones de tardío (member × fecha): una tardanza
  // justificada NO cuenta —ni en la lista-kpi ni en la puntualidad— pero la
  // fila queda visible marcada. Se resuelve ANTES del conteo.
  const lateCandidates: Array<{ personId: string; date: string }> = []
  for (const row of firstRows) {
    if (!row.personId || !inFilter(row.personId)) continue
    if (utcMinutesOfDay(row.firstLogin) <= LATE_MINUTES_UTC) continue
    lateCandidates.push({ personId: row.personId, date: row.artDay })
  }
  const candidateMemberIds = [
    ...new Set(lateCandidates.flatMap((c) => memberIdsByPerson.get(c.personId) ?? [])),
  ]
  const candidateDates = [...new Set(lateCandidates.map((c) => c.date))]
  const lateJustifications = await listActiveJustificationsByMembersAndDates(
    candidateMemberIds,
    candidateDates,
    "late",
  )
  const lateAuthorNames = await loadAuthorNames(lateJustifications.values())
  const lateJustificationFor = (personId: string, date: string): AttendanceJustificationView | null => {
    for (const memberId of memberIdsByPerson.get(personId) ?? []) {
      const justification = lateJustifications.get(`${memberId}\u0000${date}`)
      if (justification) {
        return { ...justification, authorName: lateAuthorNames.get(justification.authorUserId) ?? null }
      }
    }
    return null
  }

  for (const row of firstRows) {
    if (!inFilter(row.personId)) continue
    const isLate = utcMinutesOfDay(row.firstLogin) > LATE_MINUTES_UTC
    const day = byDay.get(row.artDay) ?? { onTime: 0, late: 0 }
    const cellKey = celulaOf(row.personId)
    const cell = byCelula.get(cellKey) ?? { onTime: 0, late: 0 }
    if (isLate) {
      const justification = row.personId ? lateJustificationFor(row.personId, row.artDay) : null
      lateLogins.push({
        personId: row.personId,
        personName: row.personName,
        celula: cellKey,
        date: row.artDay,
        firstLoginAt: row.firstLogin,
        time: toArgTime(new Date(row.firstLogin)),
        picture: row.picture,
        justification,
      })
      // Justificada: NO cuenta (ni tarde ni a horario) — no baja la puntualidad.
      if (!justification) {
        day.late += 1
        cell.late += 1
        lateTotal += 1
      }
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
  // Sanción vigente en `hasta`: se queda LISTADA (nunca se filtra) y se marca
  // onSanction para el badge — batched single JOIN read, sin N+1. El JOIN de
  // listSanctionsCovering devuelve memberId, así que se mapea a personId con
  // el roster ya cargado (memberToPerson).
  const sanctionedSet = new Set<string>()
  if (ausentesBase.length > 0) {
    const sanctions = await listSanctionsCovering(
      ausentesBase.map(([personId]) => personId),
      hasta,
    )
    for (const sanction of sanctions) {
      const personId = memberToPerson.get(sanction.memberId)
      if (personId) sanctionedSet.add(personId)
    }
  }
  const ausentes = await (async () => {
    // Justificaciones de inasistencia de la fecha (migration 109): el PM las ve
    // y las administra desde la card de ausentes. Se leen por member (bulk) y
    // se mapean a personId con el índice ya construido; si una persona tiene
    // varios members, gana la primera justificación activa.
    const ausenteMemberIds = ausentesBase.flatMap(([personId]) => memberIdsByPerson.get(personId) ?? [])
    const justificationByMember = await listActiveJustificationsByMembers(ausenteMemberIds, hasta)
    const authorNameById = await loadAuthorNames(justificationByMember.values())
    const justificationByPerson = new Map<string, AttendanceJustificationView>()
    for (const [memberId, personId] of memberToPerson.entries()) {
      if (justificationByPerson.has(personId)) continue
      const justification = justificationByMember.get(memberId)
      if (justification) {
        justificationByPerson.set(personId, {
          ...justification,
          authorName: authorNameById.get(justification.authorUserId) ?? null,
        })
      }
    }
    return ausentesBase
      .map(([personId, info]) => ({
        personId,
        personName: info.personName,
        celula: info.celula,
        onLeave: onLeaveSet.has(personId),
        onSanction: sanctionedSet.has(personId),
        picture: info.picture,
        justification: justificationByPerson.get(personId) ?? null,
      }))
      .sort((a, b) => a.personName.localeCompare(b.personName, "es"))
  })()

  // ---- Baches / exceso / justificados: capa canónica -----------------------
  // El dashboard consume el MISMO agregado que /pm/seguimiento/baches y
  // /members/baches (`loadBachesOverview`, UNA carga por render): KPI, zona
  // roja, ranking/top-10, insights y donut se derivan de ESE resultado con
  // `buildPmBacheSummary` (función pura, sin segundo motor). El "número del
  // supervisor" para el mismo scope es la suma de `netSeconds` del grupo, así
  // que ambos lados no pueden divergir (piso ≥10′ al residuo y justificado por
  // ventana incluidos).

  // ---- Iniciativas de planilla del día `hasta` (done counts persistidos) ----
  // `task_daily_stats` SIGUE usándose acá solo para DONE counts (cuántas filas
  // cerradas por tarea/día) y para el snapshot "quién trabaja en qué"; los
  // baches ya NO se leen de los stats.
  const iniciativasMap = new Map<string, { taskId: string; title: string; celula: string | null; doneByDay: Map<string, number> }>()
  const taskMeta = new Map<string, { title: string; celula: string | null }>()
  for (const row of gapStats) {
    if (celula && row.celula !== celula) continue
    taskMeta.set(row.taskId, { title: row.title, celula: row.taskCelula })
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
  }

  // Persona canónica (`personId` o `member:<id>`) → memberId para abrir el
  // diálogo de planilla. El agregado canónico fusiona members por persona;
  // para personas con un único member el mapeo es exacto (roster = misma
  // fuente que usa la capa canónica).
  const memberIdByPersonKey = new Map<string, string>()
  for (const member of roster) {
    if (member.personId) {
      if (!memberIdByPersonKey.has(member.personId)) memberIdByPersonKey.set(member.personId, member.id)
    } else {
      memberIdByPersonKey.set(`member:${member.id}`, member.id)
    }
  }

  const bacheSummary = buildPmBacheSummary(bacheGroups, taskMeta, memberIdByPersonKey)

  // ---- Iniciativas del día `hasta` (Sheets + Supabase mergeadas por nombre) ----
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

  // ---- Matcher bulk de usernames Supabase (una sola query) -----------------
  // Lo usa el snapshot "quién trabaja en qué"; los baches Supabase ya vienen
  // resueltos por la capa canónica (`loadBachesOverview`).
  const uniqueSupUsernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
  for (const delivery of rangeDeliveries) {
    const key = delivery.rpc_username.trim().toLowerCase()
    if (!uniqueSupUsernames.has(key)) {
      uniqueSupUsernames.set(key, { rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name })
    }
  }
  const supaMatches = await preloadRpcMatches([...uniqueSupUsernames.values()])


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
      bachesMinutos: bacheSummary.bachesMinutos,
    },
    redZone: { lateLogins, locationChanges, gaps: bacheSummary.gaps },
    ausentes,
    ingresos: { daily: ingresosDaily, byCelula: ingresosByCelula },
    accessLogs,
    accessByHour,
    accessByGeo,
    accessByGeoPeople,
    iniciativas,
    baches: bacheSummary.baches,
    gapInsights: bacheSummary.gapInsights,
    topBaches: bacheSummary.topBaches,
    trabajoPorIniciativa,
  }
}

// ---------------------------------------------------------------------------
// Derivación pura de los bloques de baches (sin BD)
// ---------------------------------------------------------------------------

/** Meta de una iniciativa para los bloques de baches (célula REAL del creador). */
export type PmBacheTaskMeta = { title: string; celula: string | null }

/**
 * Proyecta el agregado canónico de baches (`BacheCelulaGroup[]` de
 * `loadBachesOverview`) sobre el shape público del dashboard: KPI, zona roja,
 * ranking general (top 10), insights por iniciativa y agrupado por
 * día/tarea/célula.
 *
 * Es PURA y sin BD: la consume `getPmDashboard` con UNA sola carga del overview
 * y la puede testear el suite sin tocar la base. TODOS los números salen del
 * MISMO resultado que `/pm/seguimiento/baches` y `/members/baches`, así el
 * dashboard no puede divergir del supervisor para el mismo scope.
 *
 * Términos (alineados con la capa canónica):
 * - `minutes` = crudo (bache + exceso), para el display del split (rojo + azul).
 * - `justifiedMinutes` = aporte justificado minutes-aware (bache + exceso).
 * - `unjustifiedMinutes` = neto pendiente canónico (`netSeconds`), con el piso
 *   de 10′ aplicado al residuo de cada ventana y el exceso pendiente.
 *
 * El justificado del EXCESO viaja por bucket (`BacheExcessPeriod.justifiedSeconds`)
 * desde 2026-11-18: antes `dayTotals` lo pasaba en 0 y el top mostraba como
 * pendientes minutos de exceso que ya estaban justificados (el modal sí los
 * descontaba, porque recalcula por ventana).
 */
export function buildPmBacheSummary(
  groups: BacheCelulaGroup[],
  taskMeta: ReadonlyMap<string, PmBacheTaskMeta>,
  memberIdByPersonKey: ReadonlyMap<string, string>,
): {
  bachesMinutos: number
  gaps: GapRow[]
  baches: PmDashboardData["baches"]
  gapInsights: GapInitiativeInsight[]
  topBaches: TopBacheRow[]
} {
  const personIdOf = (personKey: string): string | undefined =>
    personKey.startsWith("member:") ? undefined : personKey
  const isSupabaseTask = (taskId: string): boolean => taskId.startsWith("supabase:")

  /**
   * Net canónico de UNA jornada (bache + exceso) vía la MISMA capa compartida
   * (`summarizeBacheTotals`), con el piso de 10′ sobre el residuo. La
   * justificación de exceso se pasa en 0: no es atribuible por día en el
   * agregado (ver nota del contrato).
   */
  /**
   * Totales del día para el top del PM.
   *
   * El exceso trae su justificado por bucket: si se pasa 0, `netSeconds` cuenta
   * como pendiente todo el exceso aunque esté justificado, y el top muestra
   * minutos sin justificar que no existen (el modal sí los descuenta). Bug
   * reportado 2026-11-18: Alejo Ferrari 105' cuando el bache real era 13'.
   */
  const dayTotals = (task: BacheTaskEntry, date: string) => {
    const dayExcess = task.excessByPeriod.filter((bucket) => bucket.date === date)
    return summarizeBacheTotals({
      baches: task.baches.filter((bache) => bache.date === date),
      excessByPeriod: dayExcess,
      justifiedExcessSeconds: dayExcess.reduce(
        (sum, bucket) => sum + (bucket.justifiedSeconds ?? 0),
        0,
      ),
    })
  }

  let totalNetSeconds = 0
  const gapsByTask = new Map<string, { title: string; celula: string | null; seconds: number }>()
  const bachesByKey = new Map<string, PmDashboardData["baches"][number]>()
  const topRows: TopBacheRow[] = []
  type LeaderAgg = {
    personKey: string
    personName: string
    celula: string | null
    minutes: number
    justifiedMinutes: number
    unjustifiedMinutes: number
    bacheDays: number
    longBacheDays: number
  }
  const insightsByTask = new Map<string, { title: string; celula: string | null; netSeconds: number; leaders: Map<string, LeaderAgg> }>()

  for (const group of groups) {
    totalNetSeconds += group.netSeconds
    for (const person of group.persons) {
      const personId = personIdOf(person.key)
      for (const task of person.tasks) {
        const celula = group.celula
        const meta = taskMeta.get(task.taskId)
        const taskCelula = meta?.celula ?? (isSupabaseTask(task.taskId) ? null : celula)

        // Ranking por iniciativa (totales canónicos por persona-tarea, exactos).
        let insight = insightsByTask.get(task.taskId)
        if (!insight) {
          insight = { title: task.taskTitle, celula: taskCelula, netSeconds: 0, leaders: new Map() }
          insightsByTask.set(task.taskId, insight)
        }
        // El total de la iniciativa se redondea UNA vez sobre los segundos
        // canónicos (no sobre leaders ya redondeados): así coincide con el
        // número del supervisor y evita el ±1 de doble redondeo.
        insight.netSeconds += task.netSeconds
        const days = new Set(task.baches.map((bache) => bache.date))
        let longBacheDays = 0
        for (const date of days) {
          if (bacheMinutes(dayTotals(task, date).netSeconds) >= LONG_BACHE_MINUTES) longBacheDays += 1
        }
        insight.leaders.set(person.key, {
          personKey: person.key,
          personName: person.displayName,
          celula,
          minutes: bacheMinutes(task.totalSeconds),
          justifiedMinutes: bacheMinutes(task.justifiedSeconds + task.justifiedExcessSeconds),
          unjustifiedMinutes: bacheMinutes(task.netSeconds),
          bacheDays: days.size,
          longBacheDays,
        })

        // Ranking general: una fila por (persona, tarea, día).
        const byDate = new Map<string, number>()
        for (const bache of task.baches) byDate.set(bache.date, (byDate.get(bache.date) ?? 0) + 1)
        for (const date of byDate.keys()) {
          const day = dayTotals(task, date)
          const supabase = isSupabaseTask(task.taskId)
          topRows.push({
            memberId: supabase ? "" : (memberIdByPersonKey.get(person.key) ?? ""),
            ...(supabase && personId ? { personId } : null),
            personName: person.displayName,
            celula,
            taskId: task.taskId,
            title: task.taskTitle,
            minutes: bacheMinutes(day.bacheSeconds + day.excessSeconds),
            justifiedMinutes: bacheMinutes(day.justifiedSeconds + day.justifiedExcessSeconds),
            unjustifiedMinutes: bacheMinutes(day.netSeconds),
            date,
          })
        }

        // Bloques agregados: zona roja (por tarea, crudo canónico) y
        // agrupado por (día, tarea, célula) para `baches[]`.
        const agg = gapsByTask.get(task.taskId) ?? { title: task.taskTitle, celula: taskCelula, seconds: 0 }
        agg.seconds += task.totalSeconds
        gapsByTask.set(task.taskId, agg)
        for (const bache of task.baches) {
          const key = `${bache.date}|${task.taskId}|${celula ?? ""}`
          const existing = bachesByKey.get(key)
          if (existing) {
            existing.gapSeconds += bache.seconds
          } else {
            bachesByKey.set(key, {
              date: bache.date,
              taskId: task.taskId,
              title: task.taskTitle,
              celula,
              gapSeconds: bache.seconds,
            })
          }
        }
      }
    }
  }

  const gaps: GapRow[] = [...gapsByTask.entries()]
    .map(([taskId, agg]) => ({
      taskId,
      title: agg.title,
      celula: agg.celula,
      gapSeconds: agg.seconds,
      gapMinutes: Math.round(agg.seconds / 60),
    }))
    .sort((a, b) => b.gapSeconds - a.gapSeconds)

  const baches: PmDashboardData["baches"] = [...bachesByKey.values()].sort(
    (a, b) => a.date.localeCompare(b.date) || b.gapSeconds - a.gapSeconds,
  )

  const gapInsights: GapInitiativeInsight[] = [...insightsByTask.entries()]
    .map(([taskId, insight]) => {
      const supabase = isSupabaseTask(taskId)
      const leaders: GapMemberLeader[] = [...insight.leaders.values()]
        .map((agg) => {
          const personId = personIdOf(agg.personKey)
          return {
            memberId: supabase ? "" : (memberIdByPersonKey.get(agg.personKey) ?? ""),
            ...(supabase && personId ? { personId } : null),
            personName: agg.personName,
            celula: agg.celula,
            minutes: agg.minutes,
            justifiedMinutes: agg.justifiedMinutes,
            unjustifiedMinutes: agg.unjustifiedMinutes,
            bacheDays: agg.bacheDays,
            longBacheDays: agg.longBacheDays,
          }
        })
        .sort((a, b) => b.unjustifiedMinutes - a.unjustifiedMinutes || b.minutes - a.minutes)
      return {
        taskId,
        title: insight.title,
        celula: insight.celula,
        totalMinutes: bacheMinutes(insight.netSeconds),
        bacheDays: leaders.reduce((sum, leader) => sum + leader.bacheDays, 0),
        longBacheDays: leaders.reduce((sum, leader) => sum + leader.longBacheDays, 0),
        leaders,
      }
    })
    .sort((a, b) => b.totalMinutes - a.totalMinutes)

  const topBaches = [...topRows]
    .sort((a, b) => b.unjustifiedMinutes - a.unjustifiedMinutes || b.minutes - a.minutes)
    .slice(0, 10)

  return { bachesMinutos: bacheMinutes(totalNetSeconds), gaps, baches, gapInsights, topBaches }
}