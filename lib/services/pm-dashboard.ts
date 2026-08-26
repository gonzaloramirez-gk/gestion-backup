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
 * Día ART: jornada [D 12:00 UTC, D+1 12:00 UTC) — misma convención que
 * listAccessLogs/hasEarlierLoginToday; los bounds se comparan de forma
 * lexicográfica sobre el ISO (SQLite parsea el sufijo Z en date()).
 */
import { query, queryOne } from "@/lib/db/query"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import type { AccessLogEntry, AccessLogGroup } from "@/lib/db/repos/login-logs"
import { LATE_LOGIN_THRESHOLD } from "@/lib/services/notifications"
import { celulaByPersonIndex } from "@/lib/services/daily-tasks"
import { addDays, eachDateInRange, toArgHour, toArgTime, utcMinutesOfDay } from "@/lib/domain/date"
import { LOCATION_HISTORY_WINDOW, isLocationChange, previousLocations } from "@/lib/domain/location"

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
  personName: string
  celula: string | null
  /** Minutos totales sobre el umbral en el período. */
  minutes: number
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
  totalMinutes: number
  bacheDays: number
  longBacheDays: number
  /** Personas ordenadas por minutos desc. */
  leaders: GapMemberLeader[]
}

export type PmDashboardData = {
  kpis: {
    activos: number
    /** Marcas de asistencia en la fecha `hasta` (default hoy). */
    presentesHoy: number
    /** % de primeros ingresos a horario (≤ 09:25 ART); null sin logins. */
    puntualidadPct: number | null
    asignadas: number
    sinAbrir: number
    /** SUM(total_gap_seconds) del período, en minutos (redondeado). */
    bachesMinutos: number
  }
  redZone: {
    lateLogins: LateLoginRow[]
    locationChanges: LocationChangeRow[]
    gaps: GapRow[]
  }
  ingresos: {
    daily: { date: string; onTime: number; late: number }[]
    /** Por célula; null = bucket "Sin célula" (solo matcheados sin member). */
    byCelula: { celula: string | null; latePct: number }[]
  }
  tasksDaily: { date: string; assigned: number; opened: number; unopened: number }[]
  /** Logs de acceso del período, solo matched=1 (el unmatched no sirve). */
  accessLogs: AccessLogGroup[]
  /** Distribución horaria ART de los accesos: SIEMPRE 24 buckets (0..23),
   * derivados de las mismas rows que accessLogs (re-ingresos cuentan). */
  accessByHour: { hour: number; count: number }[]
  /** Ranking de ubicaciones de acceso (desc por conteo, empate alfabético);
   * los accesos sin ubicación no figuran. */
  accessByGeo: { location: string; count: number }[]
  iniciativas: { taskId: string; title: string; celula: string | null; doneByDay: { date: string; done: number }[] }[]
  /** Baches agrupados por (día, tarea, célula). */
  baches: { date: string; taskId: string; title: string; celula: string | null; gapSeconds: number }[]
  /** Analítica de baches por iniciativa: quiénes concentran el tiempo inactivo. */
  gapInsights: GapInitiativeInsight[]
}

// ---------------------------------------------------------------------------
// Umbrales
// ---------------------------------------------------------------------------

/** 09:25 ART = 12:25 UTC — fuente única importada del detector (D6). */
const LATE_MINUTES_UTC = LATE_LOGIN_THRESHOLD.hour * 60 + LATE_LOGIN_THRESHOLD.minute

// ---------------------------------------------------------------------------
// Consultas (agregados read-only, acotados por período)
// ---------------------------------------------------------------------------

type FirstLoginRow = { personId: string; personName: string | null; artDay: string; firstLogin: string }

/** Primer ingreso por (persona, jornada ART) — base de M1 y puntualidad. */
async function queryFirstLogins(bounds: [string, string]): Promise<FirstLoginRow[]> {
  return query<FirstLoginRow>(
    `SELECT l.person_id AS personId,
            p.display_name AS personName,
            date(l.logged_in_at, '-12 hours') AS artDay,
            MIN(l.logged_in_at) AS firstLogin
     FROM login_logs l
     LEFT JOIN people p ON p.id = l.person_id
     WHERE l.matched = 1 AND l.person_id IS NOT NULL
       AND l.logged_in_at >= ? AND l.logged_in_at < ?
     GROUP BY l.person_id, artDay`,
    bounds,
  )
}

type WindowRow = { personId: string; loggedInAt: string; location: string | null; personName: string | null; rn: number }

/**
 * Login actual + LOCATION_HISTORY_WINDOW previas por persona (desc) —
 * réplica exacta del window del detector de location-change
 * (listRecentByPerson(personId, 8, logId)): tras descartar el login actual
 * en JS quedan EXACTAMENTE 8 previas (design D1).
 */
async function queryLocationWindow(): Promise<WindowRow[]> {
  return query<WindowRow>(
    `SELECT person_id AS personId, logged_in_at AS loggedInAt, location, display_name AS personName, rn
     FROM (
       SELECT l.person_id, l.logged_in_at, l.location, p.display_name,
              ROW_NUMBER() OVER (PARTITION BY l.person_id ORDER BY l.logged_in_at DESC) AS rn
       FROM login_logs l
       LEFT JOIN people p ON p.id = l.person_id
       WHERE l.matched = 1 AND l.person_id IS NOT NULL
     )
     WHERE rn <= ?`,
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
  }>(
    `SELECT l.id, l.person_id, l.email, l.logged_in_at, l.ip, l.location, l.user_agent, l.matched,
            p.display_name AS person_name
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
  }))
}

async function queryActivos(celula: string | null): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(*) AS n FROM members m
     JOIN users u ON u.id = m.user_id
     WHERE m.status = 'active'${celula ? " AND u.celula = ?" : ""}`,
    celula ? [celula] : [],
  )
  return Number(row?.n ?? 0)
}

async function queryPresentesHoy(hasta: string, celula: string | null): Promise<number> {
  const row = await queryOne<{ n: number }>(
    `SELECT COUNT(DISTINCT a.member_id) AS n FROM attendance a
     JOIN users u ON u.id = a.user_id
     WHERE a.date = ?${celula ? " AND u.celula = ?" : ""}`,
    celula ? [hasta, celula] : [hasta],
  )
  return Number(row?.n ?? 0)
}

type AssignmentRow = { assignDate: string; personId: string; assignmentId: string; opens: number }

async function queryAssignments(desde: string, hasta: string): Promise<AssignmentRow[]> {
  return query<AssignmentRow>(
    `SELECT a.assign_date AS assignDate, a.person_id AS personId, a.id AS assignmentId, COUNT(e.id) AS opens
     FROM task_assignments a
     LEFT JOIN task_open_events e ON e.assignment_id = a.id
     WHERE a.assign_date >= ? AND a.assign_date <= ?
     GROUP BY a.id`,
    [desde, hasta],
  )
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
    `SELECT tds.task_id AS taskId, tds.date AS date, tds.member_id AS memberId,
            tds.total_gap_seconds AS gapSeconds, tds.count AS doneCount,
            t.title, t.sheet_url AS sheetUrl, u.celula AS celula, cu.celula AS taskCelula
     FROM task_daily_stats tds
     JOIN tasks t ON t.id = tds.task_id
     LEFT JOIN members m ON m.id = tds.member_id
     LEFT JOIN users u ON u.id = m.user_id
     LEFT JOIN users cu ON cu.id = t.created_by
     WHERE tds.result = 'done' AND tds.date >= ? AND tds.date <= ?`,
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
export async function getPmDashboard(filters: PmFilters): Promise<PmDashboardData> {
  const { desde, hasta, celula } = filters
  const celulaIndex = await celulaByPersonIndex()
  const bounds: [string, string] = [`${desde}T12:00:00.000Z`, `${addDays(hasta, 1)}T12:00:00.000Z`]

  /** Célula de display de una persona (primera de su índice). */
  const celulaOf = (personId: string | null): string | null =>
    personId ? (celulaIndex[personId]?.[0] ?? null) : null

  /** ¿La persona pertenece a la célula filtrada? (D2 — sin filtro, todas). */
  const inFilter = (personId: string | null): boolean => {
    if (!celula) return true
    if (!personId) return false
    return (celulaIndex[personId] ?? []).includes(celula)
  }

  const [firstRows, windowRows, accessRows, activos, presentesHoy, assignmentRows, gapStats, roster] =
    await Promise.all([
      queryFirstLogins(bounds),
      queryLocationWindow(),
      queryAccessRows(bounds),
      queryActivos(celula),
      queryPresentesHoy(hasta, celula),
      queryAssignments(desde, hasta),
      queryGapStats(desde, hasta),
      listMembersGlobalWithPerson(),
    ])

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
    }
  }
  const accessLogs: AccessLogGroup[] = [...byAccessKey.values()].map((entries) => {
    const first = entries[0]
    return {
      personId: first.personId,
      personName: first.personName,
      email: first.email,
      matched: first.matched,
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

  // ---- Asignaciones (tareas diarias + KPIs) ----
  const byAssignDate = new Map<string, { assigned: number; opened: number }>()
  let asignadas = 0
  let sinAbrir = 0
  for (const row of assignmentRows) {
    if (!inFilter(row.personId)) continue
    const day = byAssignDate.get(row.assignDate) ?? { assigned: 0, opened: 0 }
    day.assigned += 1
    if (Number(row.opens) > 0) day.opened += 1
    else sinAbrir += 1
    asignadas += 1
    byAssignDate.set(row.assignDate, day)
  }
  const tasksDaily = eachDateInRange(desde, hasta).map((date) => {
    const day = byAssignDate.get(date) ?? { assigned: 0, opened: 0 }
    return { date, assigned: day.assigned, opened: day.opened, unopened: day.assigned - day.opened }
  })

  // ---- M6 + baches + iniciativas (una pasada sobre gapStats) ----
  const gapByTask = new Map<string, { title: string; celula: string | null; sum: number }>()
  const memberAggByTask = new Map<string, Map<string, { minutes: number; bacheDays: number; longDays: number }>>()
  const baches: PmDashboardData["baches"] = []
  const iniciativasMap = new Map<string, { taskId: string; title: string; celula: string | null; doneByDay: Map<string, number> }>()
  let bachesSeconds = 0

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
      bachesSeconds += Number(row.gapSeconds)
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

  const iniciativas = [...iniciativasMap.values()]
    .map((ini) => ({
      taskId: ini.taskId,
      title: ini.title,
      celula: ini.celula,
      doneByDay: [...ini.doneByDay.entries()]
        .map(([date, done]) => ({ date, done }))
        .sort((a, b) => a.date.localeCompare(b.date)),
    }))
    .sort((a, b) => a.title.localeCompare(b.title, "es"))

  // ---- Baches "para adentro": por iniciativa → quiénes concentran minutos ----
  const nameByMemberId = new Map(roster.map((member) => [member.id, { name: member.name, celula: member.celula ?? null }]))
  const gapInsights: GapInitiativeInsight[] = [...memberAggByTask.entries()]
    .map(([taskId, members]) => {
      const meta = gapByTask.get(taskId)
      // Se descartan miembros que ya no existen en el roster (miembros
      // borrados): sus stats quedaron en task_daily_stats y serían ruido
      // "Miembro eliminado" en el donut y el ranking.
      const leaders = [...members.entries()]
        .filter(([memberId]) => nameByMemberId.has(memberId))
        .map(([memberId, agg]) => ({
          memberId,
          personName: nameByMemberId.get(memberId)!.name,
          celula: nameByMemberId.get(memberId)!.celula,
          minutes: Math.round(agg.minutes),
          bacheDays: agg.bacheDays,
          longBacheDays: agg.longDays,
        }))
        .sort((a, b) => b.minutes - a.minutes)
      return {
        taskId,
        title: meta?.title ?? "",
        celula: meta?.celula ?? null,
        totalMinutes: Math.round((meta?.sum ?? 0) / 60),
        bacheDays: leaders.reduce((sum, leader) => sum + leader.bacheDays, 0),
        longBacheDays: leaders.reduce((sum, leader) => sum + leader.longBacheDays, 0),
        leaders,
      }
    })
    .sort((a, b) => b.totalMinutes - a.totalMinutes)

  return {
    kpis: {
      activos,
      presentesHoy,
      puntualidadPct,
      asignadas,
      sinAbrir,
      bachesMinutos: Math.round(bachesSeconds / 60),
    },
    redZone: { lateLogins, locationChanges, gaps },
    ingresos: { daily: ingresosDaily, byCelula: ingresosByCelula },
    tasksDaily,
    accessLogs,
    accessByHour,
    accessByGeo,
    iniciativas,
    baches,
    gapInsights,
  }
}