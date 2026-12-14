/**
 * Seguimiento de supervisores — matching RPC → persona local + reporte diario.
 *
 * Patrón lib/services/supervisor-vacations.ts: orquesta dominio puro
 * (lib/domain/seguimiento.ts) + repos. Sin cliente Supabase ni red: solo
 * capa local.
 *
 * Matching (RPC username → persona local):
 *   0. vínculo manual `rpc_person_links` (supervisor, desde "Sin vincular") —
 *      prevalece sobre todo lo automático;
 *   1. email exacto `rpcUsername + "@grupokelsoft.com"` contra users.username
 *      (case-insensitive) y people.google_email (getPersonByEmail) —
 *      el dominio corporativo es el mismo en ambas tablas;
 *   2. fallback a nombre normalizado (normalizePersonName) contra
 *      people.canonical_name (getPersonByCanonical), probando rpc_full_name
 *      y rpc_username ("juan.munoz" normaliza al mismo canonical que
 *      "Juan Muñoz").
 * Lo no matcheado → bucket "sin vincular" (visible, nunca silencioso).
 *
 * Scope supervisor: su roster (listMembers userId) → personId → email; la UI
 * filtra los miembros propios DESPUÉS de leer las iniciativas activas del
 * día (global, cualquier usuario). Auditoría cross-célula:
 * getCelulaDailyReport usa el roster global filtrado por célula y el
 * drill-down valida contra el roster global (cualquier miembro auditable).
 */
import { normalizePersonName } from "@/lib/domain/person"
import type { SyncJobBudget } from "@/lib/services/sync-jobs"
import { eachDateInRange, todayISO } from "@/lib/domain/date"
import {
  buildInitiativeHourlyTasks,
  type HourlyMemberInput,
  type InitiativeHourlyTasks,
} from "@/lib/domain/initiative-hourly-tasks"
import {
  aggregateMemberDeliveries,
  artDateMidnightMs,
  buildDayTimeline,
  buildUnifiedDayTimeline,
  dedupeDeliveries,
  EXTERNAL_WORK_FALLBACK_LABEL,
  isIdleSpan,
  msToArtDaySeconds,
  parseSheetTimestampMs,
  rankMembers,
  SHEETS_INITIATIVE_PREFIX,
  toInterval,
  unionCoverage,
  unionCoverNames,
  type DayTimeline,
  type DayTimelineGap,
  type ExternalWorkInterval,
  type InitiativeSwitch,
  type MemberDayStats,
  type RankedMember,
} from "@/lib/domain/seguimiento"
import { query, queryOne } from "@/lib/db/query-switch"
import type { UserRow } from "@/lib/db/schema"
import { getPersonByCanonical, getPersonByEmail, getPersonById, listCelulas } from "@/lib/db/repos/people-switch"
import { listActiveForSupabaseTask, listActiveForTaskPerson, getActiveExcessForRange, type GapJustification } from "@/lib/db/repos/gap-justifications-switch"
import { justifiedGapViewKey, normalizeGapHM } from "@/lib/domain/gap-justification-keys"
import { listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import {
  SLACK_BACHE_MIN_SECONDS,
  buildClosedBacheMessage,
  SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
  accumulateCortitoBucketsByMemberDate,
  clampedExcessJustificationSeconds,
  clampedJustificationSeconds,
} from "@/lib/domain/baches"
import { summarizeBacheTotals, summarizeInitiativeDay, splitByCoverage, type SheetDayReconcile } from "@/lib/domain/bache-summary"
import { loadCaptchaWorkByPersonByDate } from "@/lib/services/captcha-coverage"
import { sendSlackDm } from "@/lib/services/slack-notifications"
import { listSheetRowsByMembersAndDate, listSheetRowsByMembersAndDates } from "@/lib/db/repos/task-sheets-switch"
import { listMeetingsByPersonsAndDates, type Meeting } from "@/lib/db/repos/meetings-switch"
import type { MeetingWindowMs } from "@/lib/domain/baches"
import type { TaskWindow } from "@/lib/domain/sheet"
import { getRpcPersonLink, getRpcPersonLinksMap } from "@/lib/db/repos/rpc-links-switch"
import { listMembers, listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import {
  compareDeliveriesBySubmittedAt,
  getInitiativeToleranceSeconds,
  listActiveInitiatives,
  listActiveInitiativeSchemas,
  listDeliveriesByDate,
  listDeliveriesByDateAndSchema,
  listDeliveriesByRange,
  listDeliveriesByRangeAndSchema,
  listInitiativeToleranceSeconds,
  type DeliveryInput,
} from "@/lib/db/repos/initiatives-switch"
import type { InitiativeDeliveryRow, InitiativeRow } from "@/lib/db/schema"
import { getHolidaysByRange } from "@/lib/db/repos/holidays-switch"
import {
  cellSupervisorTargets,
  notificationsEnabled,
  notify,
  type NotificationTarget,
} from "@/lib/services/notifications"
import { NOTIFICATION_GAP_THRESHOLD_SECONDS } from "@/lib/domain/baches"
import {
  loadProductivityWindowsByPersonDay,
  mergeBusyWindows,
} from "@/lib/services/productivity-hours-windows"
import {
  preloadRpcMatches,
  rpcEmailOf,
  SEGUIMIENTO_EMAIL_DOMAIN,
  type RpcMatch,
} from "@/lib/db/repos/rpc-links-switch"

// El matching bulk RPC → persona vive en el repo (rework-baches F6.5: la
// mantención del agregado de plataforma lo necesita sin invertir la capa).
// Acá se re-exporta para no cambiar la API pública del service.
export { preloadRpcMatches, rpcEmailOf, SEGUIMIENTO_EMAIL_DOMAIN }
export type { RpcMatch }

/**
 * Resuelve un usuario RPC a persona local. Nunca lanza por filas
 * desconocidas: lo no matcheado va al bucket "sin vincular".
 */
export async function matchRpcUser(rpcUsername: string, rpcFullName: string | null): Promise<RpcMatch> {
  const email = rpcEmailOf(rpcUsername)

  // (0) Vínculo manual del supervisor: prevalece sobre todo lo automático.
  // Stale (persona borrada — en la práctica nunca se borran people) → se
  // ignora y cae al automático en vez de bloquear el match.
  const manual = await getRpcPersonLink(rpcUsername)
  if (manual) {
    const linked = await getPersonById(manual.personId)
    if (linked) return { status: "matched", personId: linked.id, via: "manual", email }
  }

  // (1) Email exacto: users.username (case-insensitive) o people.google_email.
  const userHit = await queryOne<UserRow>(
    {
      // SQLite COLLATE NOCASE -> Postgres lower(...) comparison, served by the
      // functional index idx_users_username_lower. ILIKE is avoided because
      // emails may contain "_", which ILIKE would treat as a wildcard.
      libsql: "SELECT * FROM users WHERE username = ? COLLATE NOCASE",
      supabase:
        "SELECT u.* FROM users u LEFT JOIN auth_custom.profiles p ON p.id = u.profile_id WHERE lower(coalesce(p.email, u.username)) = lower(?)",
    },
    [email],
  )
  if (userHit) {
    const person = await getPersonByEmail(email)
    if (person) return { status: "matched", personId: person.id, via: "email", email }
    // El user existe pero sin persona vinculada: igual es match por email
    // (la persona se resuelve por canonical abajo o queda pendiente).
  } else {
    const person = await getPersonByEmail(email)
    if (person) return { status: "matched", personId: person.id, via: "email", email }
  }

  // (2) Fallback canónico: full name primero, username con puntos después.
  const candidates = [rpcFullName ?? "", rpcUsername]
  for (const candidate of candidates) {
    const canonical = normalizePersonName(candidate)
    if (!canonical) continue
    const person = await getPersonByCanonical(canonical)
    if (person) return { status: "matched", personId: person.id, via: "canonical", email }
  }

  return { status: "unlinked", personId: null, via: null, email }
}

/**
 * Bulk de matchRpcUser: resuelve TODOS los usernames distintos con 3 queries
 * `IN (...)` (rpc_person_links, people.google_email,
 * people.canonical_name) en vez de 2-3 queries POR username. Misma semántica
 * que matchRpcUser fila por fila (manual → email exacto → fallback canónico
 * full_name y username → bucket): el hit en users.username no cambia el
 * resultado (ambas ramas consultan persona por email igual), así que el bulk
 * lo omite y el resultado es idéntico con costo constante.
 *
 * Clave del Map: rpc_username normalizado (`trim().toLowerCase()`, igual que
 * el groupBy de abajo y consistente con `rpcEmailOf` que también trimmea).
 */

export type SupervisorMemberInfo = {
  memberId: string
  personId: string | null
  displayName: string
  email: string | null
  /** people.picture (Google photo) — null when never linked via OAuth. */
  picture?: string | null
}

export type SupervisorMemberReportStats = MemberDayStats &
  SupervisorMemberInfo & {
    /**
     * Términos canónicos del footer del diálogo de planilla ("Resumen del
     * día"): los calcula el builder de planilla desde `summarizeBacheTotals`
     * (misma fuente que las filas listadas, las stats y el overview) y el
     * cliente solo los renderiza — 0 matemática en JS (Opción A 2026-10-09).
     * Ausente en plataforma.
     */
    reconcile?: SheetDayReconcile
    /**
     * Conteos canónicos de pausas del día (mismo fold que `pauseTotals` del
     * server): el header de la timeline los pinta tal cual — los MISMOS que las
     * filas/stats. Ausente = plataforma.
     */
    pauseCounts?: { count: number; excessCount: number; bacheCount: number }
  }

export type UnlinkedDelivery = {
  rpcUsername: string
  rpcFullName: string | null
  email: string
  stats: MemberDayStats
}

export type ManualLinkInfo = {
  rpcUsername: string
  rpcFullName: string | null
  personId: string
  displayName: string | null
}

export type SupervisorDailyReport = {
  artDate: string
  schemaId: string | null
  /**
   * Miembros con al menos 1 tarea (regla del usuario: "1 tarea realizada
   * para mostrarlo en las estadísticas diarias") — los ceros NO se listan.
   */
  ranked: Array<RankedMember<SupervisorMemberReportStats>>
  /** Miembros del roster sin entregas ese día (KPI "En cero": señal, no lista). */
  zeroCount: number
  /** Entregas sin match local, agrupadas por rpc_username (visibles). */
  unlinked: UnlinkedDelivery[]
  /**
   * Vínculos manuales aplicados en este día/schema (vía "manual"): para la
   * UI de desvinculación. Incluye TODOS los manuales con entregas ese día
   * (aunque apunten fuera del roster filtrado), ordenados por username.
   */
  manualLinks: ManualLinkInfo[]
  /** Feriado del día (si aplica — p. ej. baches que lo contienen). */
  holiday: { date: string; name: string } | null
  /**
   * Timeline del día por miembro (solo presentación, mismas deliveries que el
   * ranking): key = member.id (igual que ranked[].key); null = sin entregas
   * ese día (sin timeline). Los unlinked no llevan timeline.
   */
  timelines: Record<string, DayTimeline | null>
}

export type SupervisorMemberReport = SupervisorMemberInfo & { stats: MemberDayStats }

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

/** Entrada mínima del núcleo del reporte: vale tanto roster propio como global por célula. */
export type ReportMemberInput = {
  id: string
  name: string
  personId: string | null
  /**
   * Célula del miembro (users.celula) cuando el roster la trae (vista global
   * por célula / PM). Ausente en el roster propio del supervisor.
   */
  celula?: string | null
  /** people.display_name cuando el roster ya lo resolvió (vista global). */
  displayName?: string | null
}

/**
 * Display name + email de varias personas en UN solo `IN (...)` — misma
 * resolución que N × getPersonById (displayName ?? member.name,
 * googleEmail ?? null), sin el N+1 del ranking.
 */
async function getPeopleBasicMap(
  ids: string[],
): Promise<Map<string, { displayName: string; googleEmail: string | null; picture: string | null }>> {
  const map = new Map<string, { displayName: string; googleEmail: string | null; picture: string | null }>()
  if (ids.length === 0) return map
  const rows = await query<{ id: string; display_name: string; google_email: string | null; picture: string | null }>(
    {
      libsql: `SELECT id, display_name, google_email, picture FROM people WHERE id IN (${ids.map(() => "?").join(", ")})`,
      supabase: `SELECT p.id,
                        coalesce(pf.full_name, p.display_name) AS display_name,
                        coalesce(pf.email, p.google_email) AS google_email,
                        coalesce(pf.avatar_url, p.picture) AS picture
                 FROM people p
                 LEFT JOIN auth_custom.profiles pf ON pf.id = p.profile_id
                 WHERE p.id IN (${ids.map(() => "?").join(", ")})`,
    },
    ids,
  )
  for (const row of rows) {
    if (!map.has(row.id)) map.set(row.id, { displayName: row.display_name, googleEmail: row.google_email, picture: row.picture })
  }
  return map
}

/**
 * Entregas externas YA cargadas → intervalos por persona (nombre incluido).
 * Núcleo único de la cobertura externa (misma regla para el día y el rango):
 * descarta el schema propio, resuelve identidad por username (mapa de matches
 * ya calculado) y filtra a las personas pedidas (`personIds`).
 */
function externalWorkFromDeliveries(
  deliveries: InitiativeDeliveryRow[],
  personIds: ReadonlySet<string>,
  matches: ReadonlyMap<string, RpcMatch>,
): Map<string, ExternalWorkInterval[]> {
  const out = new Map<string, ExternalWorkInterval[]>()
  if (deliveries.length === 0 || personIds.size === 0) return out
  const byUsername = groupBy(deliveries, (d) => d.rpc_username.trim().toLowerCase())
  for (const [username, rows] of byUsername) {
    const match = matches.get(username)
    if (!match || match.status !== "matched" || !personIds.has(match.personId)) continue
    const intervals = out.get(match.personId) ?? []
    // Sin dedupe: el chequeo es de solape (una copia repetida no cambia nada).
    for (const row of rows) {
      const interval = toInterval(row.submitted_at, row.duration_seconds)
      if (!interval) continue
      intervals.push({
        startMs: interval.startMs,
        endMs: interval.endMs,
        initiativeName: row.initiative_name ?? row.schema_id,
        schemaId: row.schema_id,
      })
    }
    if (intervals.length > 0) out.set(match.personId, intervals)
  }
  return out
}

/**
 * Matches para los usernames que no vinieran ya resueltos: UNA pasada bulk
 * (`preloadRpcMatches`) por los faltantes, sin N+1 ni repeticiones.
 */
async function matchesForUsernames(
  rows: InitiativeDeliveryRow[],
  knownMatches?: Map<string, RpcMatch>,
): Promise<Map<string, RpcMatch>> {
  const byUsername = groupBy(rows, (d) => d.rpc_username.trim().toLowerCase())
  const missing = [...byUsername.entries()].filter(([username]) => !knownMatches?.has(username))
  if (missing.length === 0) return knownMatches ?? new Map()
  const extra = await preloadRpcMatches(
    missing.map(([, rowsOfUser]) => ({
      rpcUsername: rowsOfUser[0].rpc_username,
      rpcFullName: rowsOfUser[0].rpc_full_name,
    })),
  )
  if (!knownMatches) return extra
  for (const [username, match] of extra) if (!knownMatches.has(username)) knownMatches.set(username, match)
  return knownMatches
}

/**
 * Ventanas de PLANILLA (task_sheet_rows) por persona+fecha en ms UTC: la otra
 * mitad de la cobertura cross-iniciativa (capa 1). El trabajo de la MISMA
 * persona en OTRAS iniciativas incluye las tareas de planilla, no solo los
 * otros schemas Supabase — sin esto un hueco de plataforma con trabajo en una
 * planilla seguía rojo (Mailén 2026-09-28: gap 09:21→10:33 en Search 1P Legacy
 * con M6 trabajado en la planilla).
 *
 * Mismo join que el overview `/members/baches` y `detectSupabaseLongGaps`:
 * `task_sheet_rows.member_id = members.id` + `members.person_id` (`personKeyOf`).
 * `initiativeName` = título de la tarea (la etiqueta que pintan la timeline, el
 * diálogo y el overview). UNA query cross-task por rango
 * (`listSheetRowsByMembersAndDates`) + UNA de títulos; sin personas/miembros → {}.
 */
async function loadSheetWorkByPersonByDate(
  desde: string,
  hasta: string,
  personIds: ReadonlySet<string>,
  membersRoster: ReadonlyArray<{ id: string; personId: string | null }>,
): Promise<Map<string, Map<string, ExternalWorkInterval[]>>> {
  const out = new Map<string, Map<string, ExternalWorkInterval[]>>()
  if (personIds.size === 0) return out
  const memberToPerson = new Map<string, string>()
  for (const member of membersRoster) {
    if (member.personId && personIds.has(member.personId)) memberToPerson.set(member.id, member.personId)
  }
  if (memberToPerson.size === 0) return out
  const dates = eachDateInRange(desde, hasta)
  if (dates.length === 0) return out
  const rows = await listSheetRowsByMembersAndDates([...memberToPerson.keys()], dates)
  if (rows.length === 0) return out
  const taskIds = [...new Set(rows.map((row) => row.taskId))]
  const titleByTask = new Map<string, string>()
  if (taskIds.length > 0) {
    const taskRows = await query<{ id: string; title: string }>(
      `SELECT id, title FROM tasks WHERE id IN (${taskIds.map(() => "?").join(", ")})`,
      taskIds,
    )
    for (const taskRow of taskRows) titleByTask.set(taskRow.id, taskRow.title)
  }
  for (const row of rows) {
    const personId = memberToPerson.get(row.memberId)
    if (!personId) continue
    if (!row.timestampStart || !row.timestampEnd) continue
    const startMs = parseSheetTimestampMs(row.timestampStart)
    const endMs = parseSheetTimestampMs(row.timestampEnd)
    if (startMs === null || endMs === null || !(endMs > startMs)) continue
    let byPerson = out.get(row.date)
    if (!byPerson) {
      byPerson = new Map<string, ExternalWorkInterval[]>()
      out.set(row.date, byPerson)
    }
    const list = byPerson.get(personId) ?? []
    list.push({ startMs, endMs, initiativeName: titleByTask.get(row.taskId) ?? null })
    byPerson.set(personId, list)
  }
  return out
}

/**
 * Member↔person pairs para el join de planilla: el roster que ya tiene el
 * caller (0 queries) o el global (1 query, misma fuente que el overview).
 */
async function memberPersonPairs(
  roster?: ReadonlyArray<{ id: string; personId: string | null }>,
): Promise<ReadonlyArray<{ id: string; personId: string | null }>> {
  return roster ?? (await listMembersGlobalWithPerson())
}

/**
 * Cobertura externa de UN día por persona (2026-09-16): el trabajo de la MISMA
 * persona+fecha en OTRAS iniciativas — los otros schemas Supabase más las
 * tareas de PLANILLA (`loadSheetWorkByPersonByDate`, capa 1 cross-source como
 * el overview) — para que la timeline per-iniciativa no pinte rojo un hueco en
 * el que la persona estaba trabajando en otro lado.
 *
 * Costo: UNA query de entregas del día (`listDeliveriesByDate`, todas las
 * iniciativas, con `initiative_name` por el JOIN) + UNA query cross-task de
 * planilla + los matches de los usernames no resueltos (0 si `knownMatches`
 * cubre a todos). Sin `schemaId` no hay "otra iniciativa" (la vista ya trae
 * todas) → no se consulta nada.
 */
async function loadExternalWorkByPerson(
  artDate: string,
  schemaId: string | null,
  personIds: ReadonlySet<string>,
  knownMatches?: Map<string, RpcMatch>,
  membersRoster?: ReadonlyArray<{ id: string; personId: string | null }>,
): Promise<Map<string, ExternalWorkInterval[]>> {
  if (!schemaId || personIds.size === 0) return new Map()
  const dayDeliveries = await listDeliveriesByDate(artDate)
  const external = dayDeliveries.filter((d) => d.schema_id !== schemaId)
  const matches = await matchesForUsernames(external, knownMatches)
  const byPerson = externalWorkFromDeliveries(external, personIds, matches)
  const sheetByPerson = (await loadSheetWorkByPersonByDate(
    artDate,
    artDate,
    personIds,
    await memberPersonPairs(membersRoster),
  )).get(artDate)
  if (sheetByPerson) {
    for (const [personId, intervals] of sheetByPerson) {
      const list = byPerson.get(personId)
      if (list) list.push(...intervals)
      else byPerson.set(personId, [...intervals])
    }
  }
  // Cobertura CAPTCHA (sesiones válidas ≥10 min como "cambio de iniciativa"):
  // mismo merge que planilla, sin tocar su lógica.
  const captchaByPerson = (await loadCaptchaWorkByPersonByDate(artDate, artDate, personIds)).get(artDate)
  if (captchaByPerson) {
    for (const [personId, intervals] of captchaByPerson) {
      const list = byPerson.get(personId)
      if (list) list.push(...intervals)
      else byPerson.set(personId, [...intervals])
    }
  }
  return byPerson
}

/**
 * Cobertura externa de TODO un rango, por (fecha → persona), SIN excluir ningún
 * schema: devuelve los intervalos etiquetados con `schemaId`. La usa el overview
 * de baches para aplicar la MISMA fuente que la timeline/modal (otros schemas +
 * planilla + captcha) y excluir la propia iniciativa por `taskId` en memoria.
 */
export async function loadAllExternalWorkByPersonByDate(
  desde: string,
  hasta: string,
  personIds: ReadonlySet<string>,
  knownMatches?: Map<string, RpcMatch>,
  preloadedRange?: InitiativeDeliveryRow[],
  membersRoster?: ReadonlyArray<{ id: string; personId: string | null }>,
): Promise<Map<string, Map<string, ExternalWorkInterval[]>>> {
  const out = new Map<string, Map<string, ExternalWorkInterval[]>>()
  if (personIds.size === 0) return out
  const rangeDeliveries = preloadedRange ?? (await listDeliveriesByRange(desde, hasta))
  if (rangeDeliveries.length > 0) {
    const matches = await matchesForUsernames(rangeDeliveries, knownMatches)
    for (const [date, rows] of groupBy(rangeDeliveries, (d) => d.art_date)) {
      const byPerson = externalWorkFromDeliveries(rows, personIds, matches)
      if (byPerson.size > 0) out.set(date, byPerson)
    }
  }
  const sheetByDate = await loadSheetWorkByPersonByDate(
    desde,
    hasta,
    personIds,
    await memberPersonPairs(membersRoster),
  )
  for (const [date, byPerson] of sheetByDate) {
    const existing = out.get(date)
    if (!existing) {
      out.set(date, new Map(byPerson))
      continue
    }
    for (const [personId, intervals] of byPerson) {
      const list = existing.get(personId)
      if (list) list.push(...intervals)
      else existing.set(personId, [...intervals])
    }
  }
  const captchaByDate = await loadCaptchaWorkByPersonByDate(desde, hasta, personIds)
  for (const [date, byPerson] of captchaByDate) {
    const existing = out.get(date)
    if (!existing) {
      out.set(date, new Map(byPerson))
      continue
    }
    for (const [personId, intervals] of byPerson) {
      const list = existing.get(personId)
      if (list) list.push(...intervals)
      else existing.set(personId, [...intervals])
    }
  }
  return out
}

/**
 * Cobertura externa de TODO un rango, por (fecha → persona): UNA sola query de
 * entregas (`listDeliveriesByRange`) + UNA sola query cross-task de planilla
 * (`listSheetRowsByMembersAndDates`) + UNA pasada de matches para el rango
 * entero — en lugar de una query por día con movimiento. Mismo resultado que la
 * versión por día (mismo núcleo `externalWorkFromDeliveries` + la misma
 * cobertura de planilla, capa 1).
 */
export async function loadExternalWorkByPersonByDate(
  desde: string,
  hasta: string,
  schemaId: string | null,
  personIds: ReadonlySet<string>,
  knownMatches?: Map<string, RpcMatch>,
  preloadedRange?: InitiativeDeliveryRow[],
  membersRoster?: ReadonlyArray<{ id: string; personId: string | null }>,
): Promise<Map<string, Map<string, ExternalWorkInterval[]>>> {
  const out = new Map<string, Map<string, ExternalWorkInterval[]>>()
  if (!schemaId || personIds.size === 0) return out
  const rangeDeliveries =
    preloadedRange ?? (await listDeliveriesByRange(desde, hasta))
  const external = rangeDeliveries.filter((d) => d.schema_id !== schemaId)
  if (external.length > 0) {
    const matches = await matchesForUsernames(external, knownMatches)
    for (const [date, rows] of groupBy(external, (d) => d.art_date)) {
      const byPerson = externalWorkFromDeliveries(rows, personIds, matches)
      if (byPerson.size > 0) out.set(date, byPerson)
    }
  }
  // Cobertura de PLANILLA (capa 1 cross-source): el trabajo de la persona en
  // tareas de planilla del rango cubre igual que otro schema Supabase.
  const sheetByDate = await loadSheetWorkByPersonByDate(
    desde,
    hasta,
    personIds,
    await memberPersonPairs(membersRoster),
  )
  for (const [date, byPerson] of sheetByDate) {
    const existing = out.get(date)
    if (!existing) {
      out.set(date, new Map(byPerson))
      continue
    }
    for (const [personId, intervals] of byPerson) {
      const list = existing.get(personId)
      if (list) list.push(...intervals)
      else existing.set(personId, [...intervals])
    }
  }
  // Cobertura CAPTCHA por fecha (mismo merge que planilla).
  const captchaByDate = await loadCaptchaWorkByPersonByDate(desde, hasta, personIds)
  for (const [date, byPerson] of captchaByDate) {
    const existing = out.get(date)
    if (!existing) {
      out.set(date, new Map(byPerson))
      continue
    }
    for (const [personId, intervals] of byPerson) {
      const list = existing.get(personId)
      if (list) list.push(...intervals)
      else existing.set(personId, [...intervals])
    }
  }
  return out
}

/**
 * Trabajo de plataforma (Supabase) por persona y fecha, para las fechas dadas:
 * lo usa el writer de planilla para aplicar la cobertura cross-source hacia
 * adelante (un hueco de planilla con trabajo en otra iniciativa no es bache).
 *
 * Los IDLE-SPANS (bloques largos sin heartbeat que se comen el almuerzo) se
 * excluyen de la cobertura con la MISMA regla del overview de baches
 * (`isIdleSpan`): "inactividad probada no cubre" — si no, un bloque fantasma
 * de 4 h taparía huecos reales de planilla y el front (que sí los excluye)
 * mostraría un bache donde el stat dice cero.
 *
 * Costo: UNA query de rango (`listDeliveriesByRange`, todas las iniciativas,
 * con `initiative_name` por el JOIN) + UNA sola pasada de matches para todos
 * los usernames de todas las fechas (no por fecha).
 */
export async function loadSupabaseWorkByPersonByDates(
  dates: readonly string[],
  personIds: ReadonlySet<string>,
): Promise<Map<string, Map<string, ExternalWorkInterval[]>>> {
  const out = new Map<string, Map<string, ExternalWorkInterval[]>>()
  if (dates.length === 0 || personIds.size === 0) return out
  const uniq = [...new Set(dates)].sort()
  const desde = uniq[0]
  const hasta = uniq[uniq.length - 1]
  const wanted = new Set(uniq)
  const rangeRows = await listDeliveriesByRange(desde, hasta)
  const byDate = new Map<string, InitiativeDeliveryRow[]>()
  for (const row of rangeRows) {
    if (!wanted.has(row.art_date)) continue
    const list = byDate.get(row.art_date)
    if (list) list.push(row)
    else byDate.set(row.art_date, [row])
  }
  if (byDate.size === 0) return out
  const matches = await matchesForUsernames([...byDate.values()].flat(), undefined)
  for (const [date, rows] of byDate) {
    const byPerson = externalWorkFromDeliveries(rows, personIds, matches)
    if (byPerson.size === 0) continue
    const filtered = new Map<string, ExternalWorkInterval[]>()
    for (const [personId, intervals] of byPerson) {
      // `all` = la jornada completa de esa persona en ese día (todas las
      // iniciativas): el chequeo de interioridad de `isIdleSpan` mira el resto
      // de los heartbeats del día, igual que el overview.
      const kept = intervals.filter((interval) => !isIdleSpan(interval, intervals))
      if (kept.length > 0) filtered.set(personId, kept)
    }
    if (filtered.size > 0) out.set(date, filtered)
  }
  return out
}

/**
 * Núcleo del reporte diario: agrega las entregas del (artDate, schemaId?)
 * por miembro del roster dado y rankea peor-primero. SOLO entran al ranking
 * los miembros con >= 1 tarea (regla validada con el usuario: los ceros no
 * se muestran en las estadísticas); los que no trabajaron se cuentan en
 * `zeroCount` (KPI "En cero" — señal, no lista). Las entregas sin match van
 * al bucket `unlinked` GLOBAL sin filtrar (personas sin match no son
 * atribuibles a ninguna célula). Si schemaId es null se agregan todas las
 * iniciativas del día.
 */
export type DailyReportReadContext = {
  people: Awaited<ReturnType<typeof getPeopleBasicMap>>
  windowJustifications?: Array<GapJustification & { authorName: string | null }>
  meetings?: Meeting[]
}

export async function buildDailyReport(
  members: ReportMemberInput[],
  deliveries: InitiativeDeliveryRow[],
  holidays: Array<{ date: string; name: string }>,
  artDate: string,
  schemaId: string | null,
  /**
   * Matches ya calculados sobre las MISMAS `deliveries` (el caller los
   * reutiliza para no pagar el doble preloadRpcMatches: 3 queries IN).
   */
  preloadedMatches?: Map<string, RpcMatch>,
  /**
   * Cobertura externa YA cargada del día (persona → intervalos). El reporte de
   * rango la preloada UNA vez para todo el rango y pasa el slice del día; si
   * viene `undefined` se carga con 1 query (`loadExternalWorkByPerson`).
   */
  preloadedExternalWork?: ReadonlyMap<string, ExternalWorkInterval[]>,
  /**
   * Justificaciones de EXCESO YA cargadas (el reporte de rango las preloada
   * UNA vez para todo el rango). Ausente = se cargan con 1 query para
   * `artDate`; solo las de `excessDate === artDate` descuentan (R7.4).
   */
  preloadedExcessJustifications?: readonly GapJustification[],
  /**
   * Máximo tolerable de la iniciativa de plataforma vista (085). Solo aplica
   * con `schemaId` plataforma; ausente = constante legacy. El reporte de
   * rango lo resuelve UNA vez (el parent lo pasa por preload) para no pagar
   * 1 query por día.
   */
  supabaseToleranceSeconds?: number,
  /** Request-local inputs from the range; standalone daily callers keep their existing reads. */
  readContext?: DailyReportReadContext,
): Promise<SupervisorDailyReport> {
  const rosterByPerson = new Map<string, ReportMemberInput>()
  for (const member of members) {
    if (member.personId) rosterByPerson.set(member.personId, member)
  }

  const matchedByPerson = new Map<string, InitiativeDeliveryRow[]>()
  const unlinkedRows: InitiativeDeliveryRow[] = []
  // Un match por username distinto (no por fila) + bucket estricto: solo lo
  // que NO matchea a ninguna persona va a "sin vincular". Lo matcheado a
  // personas de OTRO roster se excluye (cada supervisor ve su célula).
  // Bulk: 3 queries IN (...) para todos los usernames, no N × matchRpcUser.
  const byUsername = groupBy(deliveries, (d) => d.rpc_username.trim().toLowerCase())
  // Pre-cargado por el caller cuando ya matcheó las MISMAS deliveries (la
  // page lo reutiliza para las células dependientes): evita el doble
  // preloadRpcMatches sobre el mismo set.
  const matches =
    preloadedMatches ??
    (await preloadRpcMatches(
      [...byUsername.values()].map((rows) => ({
        rpcUsername: rows[0].rpc_username,
        rpcFullName: rows[0].rpc_full_name,
      })),
    ))
  for (const [username, rows] of byUsername) {
    const match = matches.get(username)
    if (!match || match.status === "unlinked") {
      unlinkedRows.push(...rows)
    } else if (rosterByPerson.has(match.personId)) {
      const group = matchedByPerson.get(match.personId)
      if (group) group.push(...rows)
      else matchedByPerson.set(match.personId, [...rows])
    }
  }

  const entries: Array<{ key: string; stats: SupervisorMemberReportStats }> = []
  const timelines: Record<string, DayTimeline | null> = {}

  // Vínculos manuales aplicados en este día/schema (para desvincular desde
  // la UI): todos los matches vía manual con entregas, aunque apunten fuera
  // del roster filtrado (un vínculo erróneo a otra célula igual debe poder
  // deshacerse desde acá).
  const manualEntries = [...byUsername.entries()]
    .map(([username, rows]) => ({ username, rows, match: matches.get(username) }))
    .filter(
      (e): e is { username: string; rows: InitiativeDeliveryRow[]; match: Extract<RpcMatch, { status: "matched" }> } =>
        !!e.match && e.match.status === "matched" && e.match.via === "manual",
    )

  // Nombres/emails en UNA query (ranking + vínculos manuales): mismo
  // resultado que el N+1 de getPersonById por miembro.
  const personIds = new Set<string>()
  for (const member of members) {
    if (member.personId) personIds.add(member.personId)
  }
  for (const entry of manualEntries) personIds.add(entry.match.personId)
  const personById = readContext?.people ?? await getPeopleBasicMap([...personIds])

  // Justificados del día para el pintado azul (2026-09-15): UNA query por
  // reporte (task `supabase:<schema>`, fecha exacta), agrupados por persona.
  // Display-only: si falla, las timelines igual se ven con severidad.
  //
  // `windowJustifiedByPerson` (WU5): la MISMA query alimenta el aporte
  // minutes-aware de cada ventana (suma apilada por persona+ventana), que el
  // bache canónico descuenta — idéntico al overview (R-STACK "Se suman").
  const justifiedByPerson = new Map<
    string,
    {
      keys: Set<string>
      meta: Map<string, { authorName: string | null }>
      minutes: Map<string, number>
    }
  >()
  const windowJustifiedByPerson = new Map<string, number>()
  if (schemaId) {
    try {
      const actives = readContext?.windowJustifications ?? await listActiveForSupabaseTask(`supabase:${schemaId}`, artDate, artDate)
      for (const j of actives) {
        if (!j.personId) continue
        let entry = justifiedByPerson.get(j.personId)
        if (!entry) {
          entry = { keys: new Set(), meta: new Map(), minutes: new Map() }
          justifiedByPerson.set(j.personId, entry)
        }
        const key = justifiedGapViewKey(j.gapDate, j.windowFrom, j.windowTo)
        const minutes = Math.max(0, Math.round(Number(j.minutes)))
        entry.keys.add(key)
        if (!entry.meta.has(key)) entry.meta.set(key, { authorName: j.authorName })
        entry.minutes.set(key, (entry.minutes.get(key) ?? 0) + minutes)
        const stackedKey = `${j.personId}|${normalizeGapHM(j.windowFrom)}|${normalizeGapHM(j.windowTo)}`
        windowJustifiedByPerson.set(
          stackedKey,
          (windowJustifiedByPerson.get(stackedKey) ?? 0) + minutes,
        )
      }
    } catch {
      justifiedByPerson.clear()
      windowJustifiedByPerson.clear()
    }
  }

  // Justificaciones de EXCESO del día (083): indexadas por
  // (persona, tarea, fecha, período) con la MISMA clave que el overview, para
  // que el total del día descuente lo justificado en ambas vistas (R7.4/R6.2).
  // El reporte de rango las preloada UNA vez; acá son 1 query.
  const excessJustifiedByAnchor = new Map<string, number>()
  if (schemaId) {
    try {
      const excessRows = preloadedExcessJustifications ?? (await getActiveExcessForRange(artDate, artDate))
      for (const row of excessRows) {
        if (row.status !== "active" || row.anchorKind !== "excess") continue
        if (!row.excessDate || !row.excessPeriod || row.excessDate !== artDate) continue
        const personKey = row.personId ?? row.memberId
        if (!personKey) continue
        const key = `${personKey}|${row.taskId}|${row.excessDate}|${row.excessPeriod}`
        excessJustifiedByAnchor.set(key, (excessJustifiedByAnchor.get(key) ?? 0) + Math.max(0, Math.round(Number(row.minutes))))
      }
    } catch {
      excessJustifiedByAnchor.clear()
    }
  }

  // Cobertura externa del día (1 query, ver helper — o el slice preloadado por
  // el reporte de rango): trabajo de las personas del roster en OTRAS
  // iniciativas. Solo con la vista scoped a un schema (con "Todas" la timeline
  // ya incluye todas las iniciativas).
  const rosterPersonIds = new Set(members.map((member) => member.personId).filter((id): id is string => !!id))
  const externalByPerson =
    preloadedExternalWork ?? (await loadExternalWorkByPerson(artDate, schemaId, rosterPersonIds, matches, members))

  // Reuniones del día por persona en UNA query (exclusión total 2026-09-16,
  // tick 20min): el bache con reunión no cuenta en timeline ni cards.
  // Best-effort: sin reuniones, todo queda como antes.
  const busyByPerson = new Map<string, MeetingWindowMs[]>()
  try {
    const personIds = [...rosterPersonIds]
    if (personIds.length > 0) {
      const meetings = readContext?.meetings ?? await listMeetingsByPersonsAndDates(personIds, [artDate])
      for (const m of meetings) {
        const fromMs = new Date(m.start).getTime()
        const toMs = new Date(m.end).getTime()
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) continue
        const list = busyByPerson.get(m.personId)
        if (list) list.push({ fromMs, toMs })
        else busyByPerson.set(m.personId, [{ fromMs, toMs }])
      }
    }
  } catch {
    busyByPerson.clear()
  }

  // Horas de productividad del día (migración 124): mismo tratamiento que una
  // reunión de Calendar. Se suman a `busy` para que TODA la matemática de este
  // reporte (timeline, agregados y bache canónico) use la misma exclusión.
  const productivityByPerson = new Map<string, MeetingWindowMs[]>()
  try {
    const windows = await loadProductivityWindowsByPersonDay([...rosterPersonIds], artDate, artDate)
    for (const [key, list] of windows) {
      const personId = key.slice(0, key.indexOf("|"))
      if (personId) productivityByPerson.set(personId, list)
    }
  } catch {
    productivityByPerson.clear()
  }

  for (const member of members) {
    const rows = member.personId ? (matchedByPerson.get(member.personId) ?? []) : []
    const person = member.personId ? personById.get(member.personId) : undefined
    // Timeline por miembro sobre las MISMAS deliveries matcheadas del
    // ranking (buildDayTimeline es puro y barato: un día por miembro).
    // null = sin entregas = sin timeline. El justificado viaja en el gap
    // (azul en compact y full, totales intactos con split en el header).
    const justified = member.personId ? justifiedByPerson.get(member.personId) : undefined
    // Cobertura externa (2026-09-16): trabajo de la persona en OTRAS
    // iniciativas ese día — el hueco de ESTA iniciativa deja de ser rojo.
    const externalWork = member.personId ? externalByPerson.get(member.personId) : undefined
    const meetingBusy = member.personId ? (busyByPerson.get(member.personId) ?? []) : []
    const productivity = member.personId ? (productivityByPerson.get(member.personId) ?? []) : []
    const busy = mergeBusyWindows(meetingBusy, productivity)
    const rawStats = aggregateMemberDeliveries(
      rows,
      busy.length > 0 ? busy : undefined,
      supabaseToleranceSeconds,
    )
    const timeline =
      rows.length === 0
        ? null
        : buildDayTimeline(rows, {
            date: artDate,
            ...(supabaseToleranceSeconds !== undefined
              ? { intraToleranceSeconds: supabaseToleranceSeconds }
              : null),
            ...(justified
              ? {
                  justifiedKeys: justified.keys,
                  justifiedMeta: justified.meta,
                  justifiedMinutes: justified.minutes,
                }
              : null),
            ...(externalWork && externalWork.length > 0 ? { externalWork } : null),
            ...(meetingBusy.length > 0 ? { busy: meetingBusy } : null),
            ...(productivity.length > 0 ? { productivity } : null),
          })
    // --- Bache/exceso/total canónicos (WU5, R1/R6/C1) -----------------------
    // El bache y el exceso del día salen de la CAPA COMPARTIDA, con los MISMOS
    // intervalos (deduplicados), `busy` y tolerancia de plataforma que
    // /members/baches, y la cobertura cross-iniciativa (`externalWork`)
    // inyectada. Cero matemática local: `summarizeInitiativeDay` +
    // `splitByCoverage` + `accumulateCortitoBucketsByMemberDate` +
    // `summarizeBacheTotals`.
    const personKey = member.personId ?? `member:${member.id}`
    // Cobertura UNION en la unidad de la capa compartida (Mailén 2026-09-28):
    // `splitByCoverage` / `accumulateCortitoBucketsByMemberDate` hablan
    // segundos-del-día ART, así que se proyecta a ms sobre la medianoche ART
    // (valores enteros: round-trip exacto, el solape ESTRICTO de interiores no
    // cambia) y se evalúa con `unionCoverNames` — rango ms exacto O veredicto
    // del server (ventana display truncada + idle-filter), la MISMA que la
    // timeline (`buildDayTimeline`) y la lista del diálogo. Sin medianoche
    // (fecha inválida, no pasa en reportes) rige el check exacto en segundos.
    const rawOwnMs: Array<{ startMs: number; endMs: number }> = []
    for (const row of rows) {
      const interval = toInterval(row.submitted_at, row.duration_seconds)
      if (!interval) continue
      rawOwnMs.push({ startMs: interval.startMs, endMs: interval.endMs })
    }
    const coverOf = (fromSec: number, toSec: number): { names: string[]; coveredSeconds: number } => {
      const ext = externalWork ?? []
      if (ext.length === 0) return { names: [], coveredSeconds: 0 }
      const midnight = artDateMidnightMs(artDate)
      if (midnight === null) {
        const names: string[] = []
        let coveredSeconds = 0
        for (const work of ext) {
          const startSec = msToArtDaySeconds(work.startMs)
          const endSec = msToArtDaySeconds(work.endMs)
          const overlap = Math.max(0, Math.min(toSec, endSec) - Math.max(fromSec, startSec))
          if (overlap <= 0) continue
          coveredSeconds += overlap
          const label = work.initiativeName?.trim() ? work.initiativeName : EXTERNAL_WORK_FALLBACK_LABEL
          if (!names.includes(label)) names.push(label)
        }
        return { names, coveredSeconds }
      }
      const split = unionCoverage(
        midnight + fromSec * 1000,
        midnight + toSec * 1000,
        ext,
        rawOwnMs,
      )
      return { names: split.names, coveredSeconds: split.coveredSeconds }
    }
    const day = summarizeInitiativeDay({
      date: artDate,
      intervals: dedupeDeliveries(rows)
        .map((row) => {
          const interval = toInterval(
            row.submitted_at,
            row.duration_seconds,
            (row as { session_submits_ms?: readonly number[] }).session_submits_ms,
          )
          if (!interval) return null
          return {
            ...interval,
            key: row.schema_id ?? null,
            source: "supabase",
            initiativeName: row.initiative_name ?? null,
          }
        })
        .filter((interval): interval is NonNullable<typeof interval> => interval !== null)
        .sort((a, b) => a.startMs - b.startMs),
      ...(busy.length > 0 ? { busy } : null),
      maxToleranceSeconds: supabaseToleranceSeconds ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
    })
    // Cobertura cross-iniciativa PRORRATEADA (2026-10-20): el hueco que pisa
    // trabajo de la persona en OTRA iniciativa resta solo el solape real; el
    // remanente sigue siendo bache (y exceso).
    const { baches: uncoveredBaches } = splitByCoverage(day.baches, coverOf)
    const excessBuckets = schemaId
      ? accumulateCortitoBucketsByMemberDate(
          new Map([[personKey, new Map([[artDate, day.excessGaps]])]]),
          {
            maxToleranceSeconds: supabaseToleranceSeconds ?? SUPABASE_MAX_GAP_TOLERANCE_SECONDS,
            isCovered: (_key, _date, fromSec, toSec) => coverOf(fromSec, toSec).coveredSeconds > 0,
          },
        )
          .get(personKey)
          ?.get(artDate) ?? []
      : day.excessByPeriod
    const supabaseTaskId = schemaId ? `supabase:${schemaId}` : null
    // Aporte minutes-aware por ventana (misma regla que el overview): la suma
    // apilada por (persona, ventana), capeada al neto de la ventana.
    const bacheWindows = uncoveredBaches.map((window) => {
      const stacked =
        windowJustifiedByPerson.get(
          `${personKey}|${normalizeGapHM(window.from)}|${normalizeGapHM(window.to)}`,
        ) ?? 0
      const justifiedSeconds =
        stacked > 0 ? Math.min(window.seconds, clampedJustificationSeconds(stacked, window.from, window.to)) : 0
      return { seconds: window.seconds, justified: justifiedSeconds > 0, justifiedSeconds }
    })
    const justifiedExcessSeconds = excessBuckets.reduce((sum, bucket) => {
      if (!supabaseTaskId) return sum
      const stacked = excessJustifiedByAnchor.get(`${personKey}|${supabaseTaskId}|${artDate}|${bucket.period}`) ?? 0
      return sum + clampedExcessJustificationSeconds(stacked, bucket.excessSeconds)
    }, 0)
    const totals = summarizeBacheTotals({
      baches: bacheWindows,
      excessByPeriod: excessBuckets.map((bucket) => ({ seconds: bucket.excessSeconds })),
      justifiedExcessSeconds,
    })
    timelines[member.id] = timeline
    entries.push({
      key: member.id,
      stats: {
        ...rawStats,
        baches: totals.bacheSeconds,
        memberId: member.id,
        personId: member.personId,
        displayName: person?.displayName ?? member.name,
        email: person?.googleEmail ?? null,
        picture: person?.picture ?? null,
        excessSeconds: totals.excessSeconds,
        justifiedSeconds: totals.justifiedSeconds,
        justifiedExcessSeconds: totals.justifiedExcessSeconds,
        dayTotalSeconds: totals.netSeconds,
        bacheCount: totals.bacheCount,
        justifiedCount: totals.justifiedCount,
        partialCount: totals.partialCount,
        netCount: totals.netCount,
      },
    })
  }

  const unlinkedGroups = groupBy(unlinkedRows, (row) => row.rpc_username.trim().toLowerCase())
  const unlinked: UnlinkedDelivery[] = [...unlinkedGroups.entries()].map(([username, rows]) => ({
    rpcUsername: rows[0].rpc_username,
    rpcFullName: rows[0].rpc_full_name,
    email: rpcEmailOf(username),
    stats: aggregateMemberDeliveries(rows),
  }))
  unlinked.sort((a, b) => a.rpcUsername.localeCompare(b.rpcUsername))

  // Vínculos manuales aplicados en este día/schema (para desvincular desde
  // la UI): todos los matches vía manual con entregas, aunque apunten fuera
  // del roster filtrado (un vínculo erróneo a otra célula igual debe poder
  // deshacerse desde acá).
  const manualLinks: ManualLinkInfo[] = manualEntries.map(({ rows, match }) => {
    const person = personById.get(match.personId)
    return {
      rpcUsername: rows[0].rpc_username,
      rpcFullName: rows[0].rpc_full_name,
      personId: match.personId,
      displayName: person?.displayName ?? null,
    }
  })
  manualLinks.sort((a, b) => a.rpcUsername.localeCompare(b.rpcUsername))

  return {
    artDate,
    schemaId,
    // Condición del usuario: 1 tarea realizada para mostrarse. El dominio
    // (rankMembers) sigue rankeando el orden total con ceros; el FILTRO es
    // política del reporte (aplica igual a iniciativa puntual y a "Todas").
    ranked: rankMembers(entries).filter((r) => r.stats.tareas >= 1),
    zeroCount: entries.filter((e) => e.stats.tareas === 0).length,
    unlinked,
    manualLinks,
    holiday: holidays[0] ? { date: holidays[0].date, name: holidays[0].name } : null,
    timelines,
  }
}

/**
 * Reporte diario de un supervisor: su roster propio (listMembers, sin filtro
 * de status) sobre el núcleo buildDailyReport. Mismo comportamiento de
 * siempre (lo usa el home focos-hoy para la propia célula).
 */
export async function getSupervisorDailyReport(
  supervisorUserId: string,
  artDate: string,
  schemaId: string | null = null,
): Promise<SupervisorDailyReport> {
  const [roster, deliveries, holidays, toleranceSeconds] = await Promise.all([
    listMembers(supervisorUserId),
    schemaId ? listDeliveriesByDateAndSchema(artDate, schemaId) : listDeliveriesByDate(artDate),
    getHolidaysByRange(artDate, artDate),
    resolveReportTolerance(undefined, schemaId),
  ])
  return buildDailyReport(
    roster,
    deliveries,
    holidays,
    artDate,
    schemaId,
    undefined,
    undefined,
    undefined,
    toleranceSeconds,
  )
}

/**
 * Tolerancia intra del reporte (085): la del preload (0 queries) o la de la
 * iniciativa (1 query). Sin schema o sin fila = `undefined` (modelo histórico).
 */
async function resolveReportTolerance(
  preloaded: Pick<CelulaReportPreload, "supabaseToleranceSeconds"> | undefined,
  schemaId: string | null,
): Promise<number | undefined> {
  if (preloaded?.supabaseToleranceSeconds !== undefined) return preloaded.supabaseToleranceSeconds
  if (!schemaId) return undefined
  return getInitiativeToleranceSeconds(schemaId).catch(() => undefined)
}

/**
 * Datos ya cargados por el caller para getCelulaDailyReport: el reporte los
 * reutiliza en vez de re-fetchearlos (la page ya tiene roster + scoped
 * deliveries + matches; el worker/live ya tiene el roster).
 */
export type CelulaReportPreload = {
  /**
   * Roster global ya cargado (se filtra por célula; evita el refetch).
   * displayName es el que trae listMembersGlobalWithPerson (opcional en el
   * tipo porque el núcleo solo exige ReportMemberInput).
   */
  roster?: Array<ReportMemberInput & { celula: string | null; displayName?: string | null; picture?: string | null }>
  /** Entregas del (artDate, schemaId) — o del rango [desde, hasta] para el reporte de rango — ya cargadas. */
  deliveries?: InitiativeDeliveryRow[]
  /** Matches de `deliveries` ya calculados (evita el doble preload). */
  matches?: Map<string, RpcMatch>
  /**
   * Rango COMPLETO ya cargado (todas las iniciativas, M6 2026-09-16): el
   * reporte de rango lo reutiliza para la cobertura externa sin repetir
   * `listDeliveriesByRange` (el parent ya la trajo para derivar `deliveries`).
   */
  rangeDeliveries?: InitiativeDeliveryRow[]
  /**
   * Máximo tolerable de la iniciativa de plataforma vista (085): el parent
   * lo resuelve UNA vez por reporte y los días lo reutilizan (0 queries por
   * día). Ausente = constante legacy.
   */
  supabaseToleranceSeconds?: number
}

/**
 * Reporte diario de UNA célula (auditoría cross-célula): roster = miembros
 * globales filtrados por `celula` (misma semántica que listMembers: sin
 * filtro de status), sobre el mismo núcleo. Célula desconocida → roster
 * vacío (ranked vacío, bucket global igual visible).
 */
export async function getCelulaDailyReport(
  celula: string,
  artDate: string,
  schemaId: string | null = null,
  preloaded?: CelulaReportPreload,
): Promise<SupervisorDailyReport> {
  const [rosterGlobal, deliveries, holidays, toleranceSeconds] = await Promise.all([
    preloaded?.roster ?? listMembersGlobalWithPerson(),
    preloaded?.deliveries ??
      (schemaId ? listDeliveriesByDateAndSchema(artDate, schemaId) : listDeliveriesByDate(artDate)),
    getHolidaysByRange(artDate, artDate),
    // Tolerancia intra (085): el día canónico de plataforma la necesita para
    // el remanente `net − M`. El parent puede traerla ya resuelta (0 queries/día).
    preloaded?.supabaseToleranceSeconds !== undefined
      ? Promise.resolve(preloaded.supabaseToleranceSeconds)
      : schemaId
        ? getInitiativeToleranceSeconds(schemaId).catch(() => undefined)
        : Promise.resolve(undefined),
  ])
  const roster = rosterGlobal.filter((m) => m.celula === celula)
  return buildDailyReport(
    roster,
    deliveries,
    holidays,
    artDate,
    schemaId,
    preloaded?.matches,
    undefined,
    undefined,
    toleranceSeconds,
  )
}

/**
 * Reporte de RANGO [desde, hasta] de una iniciativa: agrega las entregas del
 * rango por miembro (tareas = suma de tareas diarias, promedio ponderado por
 * tareas, baches = suma de baches INTRADÍA — los gaps overnight entre días
 * nunca son bache) y expone UN reporte diario por cada día CON movimiento
 * (mismo núcleo buildDailyReport: mismos KPIs, timelines, buckets y reglas).
 * Los días vacíos no se listan. NO existe timeline mergeada del rango: cada
 * día conserva su DayTimeline propia (ver days[].timelines).
 */
export type SupervisorRangeReport = {
  desde: string
  hasta: string
  schemaId: string | null
  /**
   * Agregado del rango (misma política que el diario: ≥ 1 tarea para
   * rankearse, los ceros solo se cuentan en zeroCount).
   */
  ranked: Array<RankedMember<SupervisorMemberReportStats>>
  zeroCount: number
  /** Sin vincular agregado en todo el rango (mismo bucket global visible). */
  unlinked: UnlinkedDelivery[]
  manualLinks: ManualLinkInfo[]
  /** Un reporte diario por día CON movimiento, orden cronológico. */
  days: SupervisorDailyReport[]
  /** Feriados dentro del rango (los de cada día ya viajan en days[].holiday). */
  holidays: Array<{ date: string; name: string }>
  /**
   * Gráfico de área por franja horaria del turno (tareas por usuario activo):
   * series para el agregado de la iniciativa, cada célula y cada usuario, con
   * `yMax` fijo. Construido con las entregas/ventanas YA cargadas (0 queries
   * nuevas). Ausente en reportes sin roster/entregas (o en el diario).
   */
  hourlyTasks?: InitiativeHourlyTasks
}

/**
 * Suma stats diarias de un miembro en el total del rango: tareas/reintentos/
 * baches se suman, el promedio se pondera por tareas, última = MAX. Los
 * baches se calculan POR DÍA antes de sumar (aggregateMemberDeliveries sobre
 * filas de un solo día): agregar filas multi-día de corrido contaría la noche
 * como bache.
 *
 * Campos canónicos (WU5): se suman SOLO si algún día los trae (el sentinel es
 * `dayTotalSeconds`); si no, la clave queda ausente y el consumidor legacy ve
 * exactamente el mismo objeto que antes (sin-vincular / callers de agregación
 * cruda).
 */
function combineDayStats(days: MemberDayStats[]): MemberDayStats {
  const tareas = days.reduce((acc, d) => acc + d.tareas, 0)
  const workSeconds = days.reduce((acc, d) => acc + (d.promedio ?? 0) * d.tareas, 0)
  const combined: MemberDayStats = {
    tareas,
    promedio: tareas === 0 ? null : workSeconds / tareas,
    baches: days.reduce((acc, d) => acc + d.baches, 0),
    reintentos: days.reduce((acc, d) => acc + d.reintentos, 0),
    ultima: days.reduce<string | null>((acc, d) => {
      if (!d.ultima) return acc
      if (!acc) return d.ultima
      return new Date(d.ultima).getTime() > new Date(acc).getTime() ? d.ultima : acc
    }, null),
  }
  if (days.some((d) => d.dayTotalSeconds !== undefined)) {
    combined.excessSeconds = days.reduce((acc, d) => acc + (d.excessSeconds ?? 0), 0)
    combined.justifiedSeconds = days.reduce((acc, d) => acc + (d.justifiedSeconds ?? 0), 0)
    combined.justifiedExcessSeconds = days.reduce((acc, d) => acc + (d.justifiedExcessSeconds ?? 0), 0)
    combined.dayTotalSeconds = days.reduce((acc, d) => acc + (d.dayTotalSeconds ?? 0), 0)
    combined.bacheCount = days.reduce((acc, d) => acc + (d.bacheCount ?? 0), 0)
    combined.justifiedCount = days.reduce((acc, d) => acc + (d.justifiedCount ?? 0), 0)
    combined.partialCount = days.reduce((acc, d) => acc + (d.partialCount ?? 0), 0)
    combined.netCount = days.reduce((acc, d) => acc + (d.netCount ?? 0), 0)
  }
  // Conteos de macheo (planilla): se suman solo si algún día los trae; si no,
  // la clave queda ausente y el consumidor legacy ve el mismo objeto que antes.
  if (days.some((d) => d.hardMatch !== undefined || d.softMatch !== undefined || d.notFound !== undefined)) {
    combined.hardMatch = days.reduce((acc, d) => acc + (d.hardMatch ?? 0), 0)
    combined.softMatch = days.reduce((acc, d) => acc + (d.softMatch ?? 0), 0)
    combined.notFound = days.reduce((acc, d) => acc + (d.notFound ?? 0), 0)
  }
  return combined
}

/**
 * Tareas por miembro del scope para el gráfico por franja (puro, sin queries):
 * parte de las entregas YA cargadas (inicio = submitted_at − duration_seconds)
 * y del roster YA cargado. Los miembros del roster visto entran siempre (aunque
 * no tengan tareas, con 0) para que el selector los ofrezca; el resto de los
 * usuarios aparece solo si tuvo al menos 1 tarea en el rango. Las entregas sin
 * match (bucket "sin vincular") no son atribuibles a un miembro y se omiten.
 */
function hourlyMembersFromDeliveries(
  roster: ReadonlyArray<ReportMemberInput>,
  scopedMemberIds: ReadonlySet<string>,
  deliveries: ReadonlyArray<InitiativeDeliveryRow>,
  matches: ReadonlyMap<string, RpcMatch>,
  displayNameOf: (member: ReportMemberInput) => string,
): HourlyMemberInput[] {
  const byPerson = new Map<string, ReportMemberInput>()
  for (const member of roster) {
    if (!member.personId || byPerson.has(member.personId)) continue
    byPerson.set(member.personId, member)
  }
  const byMemberId = new Map<string, { member: ReportMemberInput; tasks: HourlyMemberInput["tasks"][number][] }>()
  const ensure = (member: ReportMemberInput): { member: ReportMemberInput; tasks: HourlyMemberInput["tasks"][number][] } => {
    let entry = byMemberId.get(member.id)
    if (!entry) {
      entry = { member, tasks: [] }
      byMemberId.set(member.id, entry)
    }
    return entry
  }
  for (const member of roster) {
    if (scopedMemberIds.has(member.id)) ensure(member)
  }
  for (const delivery of deliveries) {
    const match = matches.get(delivery.rpc_username.trim().toLowerCase())
    if (!match || match.status !== "matched" || !match.personId) continue
    const member = byPerson.get(match.personId)
    if (!member) continue
    const endMs = new Date(delivery.submitted_at).getTime()
    if (!Number.isFinite(endMs)) continue
    const duration = Number(delivery.duration_seconds)
    const startMs = endMs - Math.max(0, Number.isFinite(duration) ? duration : 0) * 1000
    ensure(member).tasks.push({ date: delivery.art_date, atSec: msToArtDaySeconds(startMs) })
  }
  return [...byMemberId.values()].map(({ member, tasks }) => ({
    memberId: member.id,
    personId: member.personId,
    displayName: displayNameOf(member),
    celula: member.celula ?? null,
    tasks,
  }))
}

async function buildRangeReport(
  members: ReportMemberInput[],
  deliveries: InitiativeDeliveryRow[],
  holidays: Array<{ date: string; name: string }>,
  desde: string,
  hasta: string,
  schemaId: string | null,
  preloadedMatches?: Map<string, RpcMatch>,
  preloadedRange?: InitiativeDeliveryRow[],
  /**
   * Máximo tolerable de la iniciativa de plataforma vista (085): se pasa a
   * cada día (1 resolución en el caller, 0 queries por día).
   */
  supabaseToleranceSeconds?: number,
  /**
   * Roster para el gráfico por franja: el GLOBAL ya cargado (todas las
   * células) cuando el caller lo tiene, para que "promedio iniciativa" y las
   * series por célula cubran la iniciativa entera (0 queries nuevas). Ausente
   * = se usa el roster del reporte (scope visto).
   */
  hourlyMembers?: ReadonlyArray<ReportMemberInput>,
): Promise<SupervisorRangeReport> {
  const byUsername = groupBy(deliveries, (d) => d.rpc_username.trim().toLowerCase())
  // Un solo preload para TODO el rango (los reportes por día lo reutilizan:
  // sus usernames son subconjunto de los del rango).
  const matches =
    preloadedMatches ??
    (await preloadRpcMatches(
      [...byUsername.values()].map((rows) => ({
        rpcUsername: rows[0].rpc_username,
        rpcFullName: rows[0].rpc_full_name,
      })),
    ))

  // Bucket "sin vincular" por (username, día): el match se resuelve una vez por
  // username; lo matcheado FUERA del roster se excluye (mismo bucket estricto
  // que buildDailyReport). El agregado canónico por persona sale de los
  // reportes diarios (abajo), no de acá.
  const unlinkedDayStats = new Map<string, MemberDayStats[]>()
  const unlinkedMeta = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
  const byDate = groupBy(deliveries, (d) => d.art_date)
  for (const rows of byDate.values()) {
    const dayByUsername = groupBy(rows, (d) => d.rpc_username.trim().toLowerCase())
    for (const [username, dayRows] of dayByUsername) {
      const match = matches.get(username)
      if (!match || match.status === "unlinked") {
        const list = unlinkedDayStats.get(username) ?? []
        list.push(aggregateMemberDeliveries(dayRows, undefined, supabaseToleranceSeconds))
        unlinkedDayStats.set(username, list)
        if (!unlinkedMeta.has(username)) {
          unlinkedMeta.set(username, { rpcUsername: dayRows[0].rpc_username, rpcFullName: dayRows[0].rpc_full_name })
        }
      }
    }
  }

  // Vínculos manuales aplicados en el rango (misma semántica que el diario).
  const manualEntries = [...byUsername.entries()]
    .map(([username, rows]) => ({ username, rows, match: matches.get(username) }))
    .filter(
      (e): e is { username: string; rows: InitiativeDeliveryRow[]; match: Extract<RpcMatch, { status: "matched" }> } =>
        !!e.match && e.match.status === "matched" && e.match.via === "manual",
    )
  const personIds = new Set<string>()
  for (const member of members) {
    if (member.personId) personIds.add(member.personId)
  }
  for (const entry of manualEntries) personIds.add(entry.match.personId)
  // Cobertura externa del rango: UNA query para todo el rango (antes: 1 por día
  // con movimiento) — o CERO si el parent ya la trajo (`preloadedRange`).
  // El slice del día se pasa al núcleo, que así no consulta.
  const rangePersonIds = new Set(members.map((member) => member.personId).filter((id): id is string => !!id))
  const movementDates = eachDateInRange(desde, hasta).filter((date) => (byDate.get(date)?.length ?? 0) > 0)
  // Independent reads start together. Window justifications and meetings keep
  // their daily best-effort behavior, but are fetched once for the range.
  const [personById, externalByDate, excessRange, windowRange, meetingsRange] = await Promise.all([
    getPeopleBasicMap([...personIds]),
    loadExternalWorkByPersonByDate(desde, hasta, schemaId, rangePersonIds, matches, preloadedRange, hourlyMembers),
    getActiveExcessForRange(desde, hasta),
    schemaId && movementDates.length > 0
      ? listActiveForSupabaseTask(`supabase:${schemaId}`, desde, hasta, movementDates).catch(() => undefined)
      : Promise.resolve([]),
    rangePersonIds.size > 0 && movementDates.length > 0
      ? listMeetingsByPersonsAndDates([...rangePersonIds], movementDates).catch(() => undefined)
      : Promise.resolve([]),
  ])

  // Un reporte diario por día CON movimiento (reutiliza el núcleo: KPIs,
  // ranking, timelines y buckets por día, sin modelo mergeado nuevo).
  const days: SupervisorDailyReport[] = []
  for (const date of movementDates) {
    const dayRows = byDate.get(date) ?? []
    if (dayRows.length === 0) continue
    days.push(
      await buildDailyReport(
        members,
        dayRows,
        holidays.filter((h) => h.date === date),
        date,
        schemaId,
        matches,
        externalByDate.get(date) ?? new Map(),
        excessRange,
        supabaseToleranceSeconds,
        {
          people: personById,
          windowJustifications: windowRange?.filter((row) => row.gapDate === date),
          meetings: meetingsRange?.filter((row) => row.dateArt === date),
        },
      ),
    )
  }

  // Agregado canónico por persona (WU5): se combinan las stats DIARIAS ya
  // canónicas (misma capa compartida) — el bache/exceso/total del rango es la
  // SUMA de los del día, no una segunda matemática sobre las filas del rango.
  const canonicalByPerson = new Map<string, MemberDayStats[]>()
  for (const day of days) {
    for (const row of day.ranked) {
      if (!row.stats.personId) continue
      const list = canonicalByPerson.get(row.stats.personId) ?? []
      list.push(row.stats)
      canonicalByPerson.set(row.stats.personId, list)
    }
  }

  const entries: Array<{ key: string; stats: SupervisorMemberReportStats }> = []
  for (const member of members) {
    const person = member.personId ? personById.get(member.personId) : undefined
    entries.push({
      key: member.id,
      stats: {
        ...combineDayStats(member.personId ? (canonicalByPerson.get(member.personId) ?? []) : []),
        memberId: member.id,
        personId: member.personId,
        displayName: person?.displayName ?? member.name,
        email: person?.googleEmail ?? null,
        picture: person?.picture ?? null,
      },
    })
  }

  const unlinked: UnlinkedDelivery[] = [...unlinkedDayStats.entries()].map(([username, days]) => {
    const meta = unlinkedMeta.get(username) ?? { rpcUsername: username, rpcFullName: null }
    return {
      rpcUsername: meta.rpcUsername,
      rpcFullName: meta.rpcFullName,
      email: rpcEmailOf(username),
      stats: combineDayStats(days),
    }
  })
  unlinked.sort((a, b) => a.rpcUsername.localeCompare(b.rpcUsername))

  const manualLinks: ManualLinkInfo[] = manualEntries.map(({ rows, match }) => {
    const person = personById.get(match.personId)
    return {
      rpcUsername: rows[0].rpc_username,
      rpcFullName: rows[0].rpc_full_name,
      personId: match.personId,
      displayName: person?.displayName ?? null,
    }
  })
  manualLinks.sort((a, b) => a.rpcUsername.localeCompare(b.rpcUsername))

  // Gráfico por franja horaria (0 queries nuevas): entregas + roster YA
  // cargados. Con el roster global provisto por el caller, "Promedio
  // iniciativa" y las series por célula cubren la iniciativa entera; sin él,
  // el scope visto.
  const scopedMemberIds = new Set(members.map((member) => member.id))
  const displayNameOf = (member: ReportMemberInput): string =>
    (member.personId ? personById.get(member.personId)?.displayName : undefined) ?? member.displayName ?? member.name
  const hourlyTasks = buildInitiativeHourlyTasks(
    hourlyMembersFromDeliveries(
      hourlyMembers && hourlyMembers.length > 0 ? hourlyMembers : members,
      scopedMemberIds,
      deliveries,
      matches,
      displayNameOf,
    ),
    eachDateInRange(desde, hasta),
  )

  return {
    desde,
    hasta,
    schemaId,
    ranked: rankMembers(entries).filter((r) => r.stats.tareas >= 1),
    zeroCount: entries.filter((e) => e.stats.tareas === 0).length,
    unlinked,
    manualLinks,
    days,
    holidays: holidays.filter((h) => h.date >= desde && h.date <= hasta),
    hourlyTasks,
  }
}

/**
 * Reporte de rango de un supervisor: su roster propio (listMembers) sobre el
 * núcleo buildRangeReport. Una sola query de entregas para todo el rango.
 */
export async function getSupervisorRangeReport(
  supervisorUserId: string,
  desde: string,
  hasta: string,
  schemaId: string | null = null,
  preloaded?: CelulaReportPreload,
): Promise<SupervisorRangeReport> {
  const [roster, deliveries, holidays, toleranceSeconds] = await Promise.all([
    listMembers(supervisorUserId),
    preloaded?.deliveries ??
      (schemaId ? listDeliveriesByRangeAndSchema(desde, hasta, schemaId) : listDeliveriesByRange(desde, hasta)),
    getHolidaysByRange(desde, hasta),
    resolveReportTolerance(preloaded, schemaId),
  ])
  return buildRangeReport(
    roster,
    deliveries,
    holidays,
    desde,
    hasta,
    schemaId,
    preloaded?.matches,
    preloaded?.rangeDeliveries,
    toleranceSeconds,
    preloaded?.roster,
  )
}

/**
 * Reporte de rango de UNA célula (auditoría cross-célula): roster global
 * filtrado por `celula` + entregas del rango (una query) + feriados del
 * rango. Acepta el mismo preload que getCelulaDailyReport (la page carga
 * roster + entregas del rango + matches UNA vez y los días los reutilizan).
 */
export async function getCelulaRangeReport(
  celula: string,
  desde: string,
  hasta: string,
  schemaId: string | null = null,
  preloaded?: CelulaReportPreload,
): Promise<SupervisorRangeReport> {
  const [rosterGlobal, deliveries, holidays, toleranceSeconds] = await Promise.all([
    preloaded?.roster ?? listMembersGlobalWithPerson(),
    preloaded?.deliveries ??
      (schemaId ? listDeliveriesByRangeAndSchema(desde, hasta, schemaId) : listDeliveriesByRange(desde, hasta)),
    getHolidaysByRange(desde, hasta),
    resolveReportTolerance(preloaded, schemaId),
  ])
  const roster = rosterGlobal.filter((m) => m.celula === celula)
  return buildRangeReport(
    roster,
    deliveries,
    holidays,
    desde,
    hasta,
    schemaId,
    preloaded?.matches,
    preloaded?.rangeDeliveries,
    toleranceSeconds,
    // Roster GLOBAL (todas las células) para el gráfico por franja: el scope
    // visto sigue acotado a `roster`, pero las series de iniciativa/célula
    // cubren la iniciativa entera (0 queries nuevas).
    rosterGlobal,
  )
}

/**
 * Reporte de rango de un GRUPO de tareas (cross-célula): roster global
 * filtrado por pertenencia al grupo (personId ∈ grupo) + entregas del rango
 * (una query) + feriados. Espejo de getCelulaRangeReport cambiando el criterio
 * de scope: el grupo cruza células por diseño (task-groups: "Members are
 * global people — groups are cross-celula by design"). Grupo y célula son
 * excluyentes en la URL (?grupo= xor ?celula=, decisión del usuario
 * 2026-12-14): este reporte es el camino cuando hay ?grupo= válido.
 */
export async function getGrupoRangeReport(
  personIds: ReadonlySet<string>,
  desde: string,
  hasta: string,
  schemaId: string | null = null,
  preloaded?: CelulaReportPreload,
): Promise<SupervisorRangeReport> {
  const [rosterGlobal, deliveries, holidays, toleranceSeconds] = await Promise.all([
    preloaded?.roster ?? listMembersGlobalWithPerson(),
    preloaded?.deliveries ??
      (schemaId ? listDeliveriesByRangeAndSchema(desde, hasta, schemaId) : listDeliveriesByRange(desde, hasta)),
    getHolidaysByRange(desde, hasta),
    resolveReportTolerance(preloaded, schemaId),
  ])
  const roster = rosterGlobal.filter((m) => m.personId !== null && personIds.has(m.personId))
  return buildRangeReport(
    roster,
    deliveries,
    holidays,
    desde,
    hasta,
    schemaId,
    preloaded?.matches,
    preloaded?.rangeDeliveries,
    toleranceSeconds,
    // Roster GLOBAL para el gráfico por franja (mismo criterio que el de
    // célula): el scope visto sigue acotado a `roster`.
    rosterGlobal,
  )
}

/** Iniciativas activas del día: DISTINCT schema_id con art_date = fecha (global). */
export async function getActiveInitiatives(artDate: string): Promise<InitiativeRow[]> {
  return listActiveInitiativeSchemas(artDate)
}

export type LiveCellMember = {
  memberId: string
  displayName: string
  /**
   * Google photo URL (people.picture via the global roster). Null/undefined =
   * initials fallback in the UI. No new image deps: rendered with the
   * existing PersonAvatar (raw <img>, lazy, no next/image remotePatterns).
   */
  picture?: string | null
  /**
   * Última iniciativa trabajada (último intervalo del día, de CUALQUIER
   * fuente); null sin actividad. `source` distingue planilla (clave
   * `sheets:{taskId}`, nombre = título de la tarea) de plataforma.
   */
  currentInitiative: { schemaId: string; name: string | null; source: "sheets" | "supabase" } | null
  /** Minutos desde la última actividad hasta `nowMs`; null sin actividad. */
  minutesSinceLast: number | null
  switchCount: number
  switches: InitiativeSwitch[]
  /**
   * true = hay bache REAL (severidad descanso o mayor, NO explicado por un
   * switch — incluido el cross-source planilla↔plataforma — ni por trabajo en
   * otra iniciativa). Los micro-baches (≤ 5 min, ruido) nunca prenden el semáforo.
   */
  hasRealGap: boolean
  intervalsToday: number
  timeline: DayTimeline | null
}

export type LiveCellStatus = {
  artDate: string
  celula: string
  members: LiveCellMember[]
  /** Miembros por iniciativa actual (solo con actividad), ordenados por count. */
  countsByInitiative: Array<{ schemaId: string; name: string | null; source: "sheets" | "supabase"; count: number }>
  /** Miembros que cambiaron de iniciativa hoy (cualquier dirección/fuente). */
  switchedCount: number
}

/** Fuente de una clave de iniciativa unificada (mismo criterio que gapSourceOfKey). */
function liveSourceOf(schemaId: string): "sheets" | "supabase" {
  return schemaId.startsWith(SHEETS_INITIATIVE_PREFIX) ? "sheets" : "supabase"
}

/**
 * Proyección de una timeline (plataforma o unificada) a la fila "Ahora en mi
 * célula": última iniciativa + minutos desde el fin de cobertura + switches +
 * semáforo de bache real. Núcleo compartido por getLiveCellStatus y
 * getLiveCellStatusUnified (misma regla, sin duplicar la matemática).
 */
function projectLiveMember(
  memberId: string,
  displayName: string,
  timeline: DayTimeline | null,
  nowMs: number,
  picture?: string | null,
): LiveCellMember {
  if (!timeline || timeline.intervals.length === 0 || !timeline.coverage) {
    return {
      memberId,
      displayName,
      picture: picture ?? null,
      currentInitiative: null,
      minutesSinceLast: null,
      switchCount: 0,
      switches: [],
      hasRealGap: false,
      intervalsToday: 0,
      timeline,
    }
  }
  const last = timeline.intervals[timeline.intervals.length - 1]
  const lastEndMs = new Date(timeline.coverage.endIso).getTime()
  const switches = timeline.switches ?? []
  return {
    memberId,
    displayName,
    picture: picture ?? null,
    currentInitiative: last.schemaId
      ? { schemaId: last.schemaId, name: last.initiativeName, source: last.source ?? liveSourceOf(last.schemaId) }
      : null,
    minutesSinceLast: Number.isFinite(lastEndMs)
      ? Math.max(0, Math.round((nowMs - lastEndMs) / 60000))
      : null,
    switchCount: switches.length,
    switches,
    hasRealGap: timeline.gaps.some(
      (gap) =>
        !gap.coveredBySwitch &&
        // Trabajo en otra iniciativa (2026-09-16): el tramo no es bache. En la
        // vista de célula el builder ya resolvió el cross-source como switch,
        // pero el guard queda por defensa.
        (gap.coveredByInitiative?.length ?? 0) === 0 &&
        (gap.severity === "descanso" || gap.severity === "descanso-largo"),
    ),
    intervalsToday: timeline.intervals.length,
    timeline,
  }
}

/**
 * Estado en vivo de UNA célula hoy: reutiliza buildDailyReport (mismo
 * matching + timelines con switches) y proyecta por miembro lo que la UI
 * "Ahora en mi célula" necesita. Las firmas de getCelulaDailyReport y
 * getSupervisorDailyReport no cambian.
 */
export async function getLiveCellStatus(
  celula: string,
  artDate: string,
  nowMs: number = Date.now(),
  /**
   * Roster + entregas del día + matches YA cargados (el detector de baches los
   * reutiliza para TODAS las células: sin esto cada célula re-queryea roster,
   * entregas y preload por su cuenta).
   */
  preloaded?: CelulaReportPreload,
): Promise<LiveCellStatus> {
  // Nombres de TODO el roster (el reporte solo rankea con ≥ 1 tarea; los
  // timelines traen a todos incl. ceros) — misma fuente que el reporte.
  // El roster se carga UNA vez y se pasa al reporte (sin refetch).
  const global = preloaded?.roster ?? (await listMembersGlobalWithPerson())
  const report = await getCelulaDailyReport(celula, artDate, null, {
    roster: global,
    deliveries: preloaded?.deliveries,
    matches: preloaded?.matches,
  })
  const nameByMember = new Map<string, string>()
  const pictureByMember = new Map<string, string | null>()
  for (const member of global) {
    if (member.celula === celula) {
      nameByMember.set(member.id, member.displayName ?? member.name)
      pictureByMember.set(member.id, member.picture ?? null)
    }
  }

  const members: LiveCellMember[] = Object.entries(report.timelines).map(([memberId, timeline]) => {
    const displayName = nameByMember.get(memberId) ?? "Miembro"
    return projectLiveMember(memberId, displayName, timeline, nowMs, pictureByMember.get(memberId) ?? null)
  })
  members.sort((a, b) => a.displayName.localeCompare(b.displayName, "es"))

  const byInitiative = new Map<string, { schemaId: string; name: string | null; source: "sheets" | "supabase"; count: number }>()
  for (const member of members) {
    if (!member.currentInitiative) continue
    const entry = byInitiative.get(member.currentInitiative.schemaId)
    if (entry) entry.count += 1
    else
      byInitiative.set(member.currentInitiative.schemaId, {
        schemaId: member.currentInitiative.schemaId,
        name: member.currentInitiative.name,
        source: member.currentInitiative.source,
        count: 1,
      })
  }

  return {
    artDate,
    celula,
    members,
    countsByInitiative: [...byInitiative.values()].sort((a, b) => b.count - a.count),
    switchedCount: members.filter((m) => m.switchCount > 0).length,
  }
}

/**
 * Estado en vivo UNIFICADO de UNA célula hoy (root del supervisor): plataforma
 * + planilla en una sola timeline por miembro vía `buildUnifiedDayTimeline`.
 *
 * - Plataforma: entregas del día matcheadas al roster (mismo matching que el
 *   reporte — vía `matches`, reutilizable por preload).
 * - Planilla: `task_sheet_rows` de hoy de los miembros de la célula (UNA query
 *   cross-task `listSheetRowsByMembersAndDate`, join directo por members.id) →
 *   ventanas `{start, end}` por tarea, con el título de la tarea como nombre
 *   (`sheets:{taskId}` + task-title, ver `sheetWindowsToUnified`).
 * - Filas sin timestamps no aportan ventanas (cuentan en la planilla pero no
 *   en la línea del día — igual que una entrega sin intervalo válido).
 * - Switch/gap idénticos a la vista de plataforma: el hueco planilla↔plataforma
 *   es `coveredBySwitch` con `coveringSource: "cross"` (cambio, no bache).
 *
 * La proyección por miembro es la misma que getLiveCellStatus
 * (`projectLiveMember`): solo cambia la timeline que la alimenta.
 */
export async function getLiveCellStatusUnified(
  celula: string,
  artDate: string,
  nowMs: number = Date.now(),
  preloaded?: CelulaReportPreload,
): Promise<LiveCellStatus> {
  const global = preloaded?.roster ?? (await listMembersGlobalWithPerson())
  const roster = global.filter((m) => m.celula === celula)
  const empty: LiveCellStatus = { artDate, celula, members: [], countsByInitiative: [], switchedCount: 0 }
  if (roster.length === 0) return empty

  // Plataforma: entregas del día agrupadas por persona del roster (misma
  // semántica de bucket que buildDailyReport: lo no matcheado o de otro roster
  // se excluye — cada célula ve su gente).
  const deliveries = preloaded?.deliveries ?? (await listDeliveriesByDate(artDate))
  const matches = preloaded?.matches ?? (await matchesForUsernames(deliveries, undefined))
  const rosterPersonIds = new Set(roster.map((m) => m.personId).filter((id): id is string => !!id))
  const matchedByPerson = new Map<string, InitiativeDeliveryRow[]>()
  for (const [username, rows] of groupBy(deliveries, (d) => d.rpc_username.trim().toLowerCase())) {
    const match = matches.get(username)
    if (!match || match.status !== "matched" || !rosterPersonIds.has(match.personId)) continue
    const group = matchedByPerson.get(match.personId)
    if (group) group.push(...rows)
    else matchedByPerson.set(match.personId, [...rows])
  }

  // Planilla: filas de hoy de los miembros de la célula (UNA query cross-task)
  // → ventanas por (miembro, tarea). Solo filas con ambos timestamps.
  const memberIds = roster.map((m) => m.id)
  const sheetRows = await listSheetRowsByMembersAndDate(memberIds, artDate)
  const taskIds = [...new Set(sheetRows.map((row) => row.taskId))]
  const titleByTask = new Map<string, string>()
  // M por tarea (modelo baches-overtime-in-tarea 2026-09-30): sin esto la
  // timeline unificada caía al default 180 para TODA tarea, aunque su
  // `max_gap_tolerance_seconds` fuera otro (el intra `net − M` no cerraba con
  // el header de planilla).
  const toleranceByTask = new Map<string, number>()
  if (taskIds.length > 0) {
    const taskRows = await query<{ id: string; title: string; max_gap_tolerance_seconds: number | null }>(
      `SELECT id, title, max_gap_tolerance_seconds FROM tasks WHERE id IN (${taskIds.map(() => "?").join(", ")})`,
      taskIds,
    )
    for (const taskRow of taskRows) {
      titleByTask.set(taskRow.id, taskRow.title)
      const tolerance = Number(taskRow.max_gap_tolerance_seconds)
      if (Number.isFinite(tolerance) && tolerance > 0) toleranceByTask.set(taskRow.id, tolerance)
    }
  }
  const windowsByMemberTask = new Map<string, Map<string, TaskWindow[]>>()
  for (const row of sheetRows) {
    if (!row.timestampStart || !row.timestampEnd) continue
    let byTask = windowsByMemberTask.get(row.memberId)
    if (!byTask) {
      byTask = new Map<string, TaskWindow[]>()
      windowsByMemberTask.set(row.memberId, byTask)
    }
    const windows = byTask.get(row.taskId)
    const window: TaskWindow = { start: row.timestampStart, end: row.timestampEnd }
    if (windows) windows.push(window)
    else byTask.set(row.taskId, [window])
  }

  // Tolerancia intra por iniciativa de plataforma (085): la unificada mezcla
  // varios schemas el mismo día y cada tarea resta su propio M. Best-effort:
  // sin mapa, el builder conserva el modelo histórico.
  const supabaseTolerances = await listInitiativeToleranceSeconds().catch(() => undefined)

  const members: LiveCellMember[] = roster.map((member) => {
    const displayName = member.displayName ?? member.name
    const supabaseRows = member.personId ? (matchedByPerson.get(member.personId) ?? []) : []
    const byTask = windowsByMemberTask.get(member.id)
    const sheetTasks = byTask
      ? [...byTask.entries()]
          .filter(([, windows]) => windows.length > 0)
          .map(([taskId, windows]) => ({
            taskId,
            taskTitle: titleByTask.get(taskId) ?? null,
            windows,
            maxToleranceSeconds: toleranceByTask.get(taskId),
          }))
      : []
    if (supabaseRows.length === 0 && sheetTasks.length === 0) {
      return projectLiveMember(member.id, displayName, null, nowMs, member.picture ?? null)
    }
    return projectLiveMember(
      member.id,
      displayName,
      buildUnifiedDayTimeline(
        { supabaseRows, sheetTasks },
        supabaseTolerances ? { supabaseTolerances } : undefined,
      ),
      nowMs,
      member.picture ?? null,
    )
  })
  members.sort((a, b) => a.displayName.localeCompare(b.displayName, "es"))

  const byInitiative = new Map<string, { schemaId: string; name: string | null; source: "sheets" | "supabase"; count: number }>()
  for (const member of members) {
    if (!member.currentInitiative) continue
    const entry = byInitiative.get(member.currentInitiative.schemaId)
    if (entry) entry.count += 1
    else
      byInitiative.set(member.currentInitiative.schemaId, {
        schemaId: member.currentInitiative.schemaId,
        name: member.currentInitiative.name,
        source: member.currentInitiative.source,
        count: 1,
      })
  }

  return {
    artDate,
    celula,
    members,
    countsByInitiative: [...byInitiative.values()].sort((a, b) => b.count - a.count),
    switchedCount: members.filter((m) => m.switchCount > 0).length,
  }
}

/**
 * Detecta baches largos de Supabase post-sync y notifica al supervisor dueño
 * de la célula del miembro + la PM — espejo worker-side de detectSheetGaps
 * (mismo type "gap", severity warning y copy "Bache largo detectado" de la
 * bell; mismos umbrales: in-app `NOTIFICATION_GAP_THRESHOLD_SECONDS` = 10 min y
 * DM de Slack `SLACK_BACHE_MIN_SECONDS` = 15 min, para los DOS tipos — los
 * gaps `kind: "self"` de la plataforma son el intra).
 * Watermark `supa-gap:{celula}:{memberId}:{date}:{fromIso}` con fromIso del
 * gap: estable entre corridas porque las entregas son inmutables → dedupe
 * (una segunda corrida no re-notifica). Solo gaps de HOY (ART): con otra
 * fecha no notifica (anti-flood de históricos, igual que sheets).
 *
 * Cobertura cross-fuente (tracker inteligente): además de los coveredBySwitch
 * Supabase→Supabase, cada gap candidato se chequea contra el trabajo en
 * PLANILLAS del mismo miembro+día — si la persona estaba en una planilla
 * durante el hueco es cambio de iniciativa (Sheets→Supabase o Supabase→
 * Sheets), no bache, y no notifica. EL JOIN ENTRE FUENTES VIVE ACÁ:
 * - planilla: task_sheet_rows.member_id = members.id (directo, sin matching);
 * - supabase: entregas → preloadRpcMatches → people.id → members.person_id;
 * - la fila del roster listMembersGlobalWithPerson ({id, personId}) une ambas.
 * La cobertura se carga en UNA query cross-task (listSheetRowsByMembersAndDate)
 * y SOLO cuando hay candidatos (sin señales no hay costo extra).
 *
 * Best-effort: un fallo jamás rompe el worker. Devuelve lo notificado.
 */
export async function detectSupabaseLongGaps(
  artDate: string = todayISO(),
  budget?: SyncJobBudget,
): Promise<number> {
  try {
    if (!notificationsEnabled()) return 0
    if (artDate !== todayISO()) return 0
    const celulas = await listCelulas()
    if (celulas.length === 0) return 0
    // U3b-2 — presupuesto OPCIONAL. La unidad es la CÉLULA: `getLiveCellStatus`
    // carga y proyecta la célula entera en una sola pasada, y adentro el estado
    // por miembro/gap no se persiste a medias (las notificaciones son
    // idempotentes por `uniqueKey` y el Slack se dispara dentro de la misma
    // pasada), así que una célula que no se alcanza queda entera y
    // reintentable para la próxima invocación. Sin marcador de staleness por
    // célula (la detección es de HOY y no guarda estado), el orden CON
    // presupuesto es determinista estable por nombre; `listCelulas()` ya viene
    // ordenado NOCASE, así que esto solo lo hace explícito. La equidad depende
    // de que el barrido avance. SIN presupuesto se recorre el array del repo
    // tal cual: mismo alcance y mismo orden que hoy.
    const ordered = budget
      ? [...celulas].sort((a, b) => {
          const la = a.toLowerCase()
          const lb = b.toLowerCase()
          if (la !== lb) return la < lb ? -1 : 1
          return a < b ? -1 : a > b ? 1 : 0
        })
      : celulas
    const global = await listMembersGlobalWithPerson()
    const memberById = new Map(global.map((m) => [m.id, m]))
    // Entregas del día + matches UNA vez para TODAS las células (cada
    // getLiveCellStatus los reutiliza vía preload en vez de re-queryear
    // roster, entregas y preload por célula).
    const deliveries = await listDeliveriesByDate(artDate)
    // Cinto y tirantes (auditoría de reads 2026-09-25): el repo ya excluye las
    // archivadas por defecto, pero este detector alimenta el preload de TODAS
    // las células — se filtra explícitamente por `listActiveInitiatives()` para
    // que una iniciativa archivada jamás genere un candidato a notificación.
    const activeSchemaIds = new Set((await listActiveInitiatives()).map((row) => row.schema_id))
    const activeDeliveries = deliveries.filter((delivery) => activeSchemaIds.has(delivery.schema_id))
    const byUsername = groupBy(activeDeliveries, (d) => d.rpc_username.trim().toLowerCase())
    const matches = await preloadRpcMatches(
      [...byUsername.values()].map((rows) => ({
        rpcUsername: rows[0].rpc_username,
        rpcFullName: rows[0].rpc_full_name,
      })),
    )
    const preload = { roster: global, deliveries: activeDeliveries, matches }

    let notified = 0
    // Diagnóstico (temporal): cuántos miembros/candidatos ve cada corrida —
    // el detector devuelve 0 en silencio y sin esto no se sabe en qué etapa
    // se corta. Barato (contadores) y sólo loguea un resumen.
    let diagMembers = 0
    let diagRealGap = 0
    let diagCandidatos = 0
    let processedCells = 0
    for (const celula of ordered) {
      // Deadline/cupo ANTES de cada célula. Sin presupuesto no corta nunca.
      if (budget && (processedCells >= budget.maxItems || Date.now() >= budget.deadlineAt)) break
      processedCells += 1
      const status = await getLiveCellStatus(celula, artDate, Date.now(), preload)
      // Candidatos por miembro (puros, sin I/O): gaps reales ≥ umbral sobre
      // la timeline Supabase (el almuerzo ya viene excluido; los micro ≤ 5 min
      // nunca prenden hasRealGap pero el corte en segundos los filtra igual
      // que computeSheetGaps; los coveredBySwitch son trabajo en otra
      // iniciativa Supabase, no bache).
      const candidates: Array<{ member: LiveCellMember; gaps: DayTimelineGap[] }> = []
      for (const member of status.members) {
        diagMembers += 1
        if (!member.hasRealGap || !member.timeline) continue
        diagRealGap += 1
        const signals = member.timeline.gaps.filter(
          (gap) => !gap.coveredBySwitch && gap.seconds >= NOTIFICATION_GAP_THRESHOLD_SECONDS,
        )
        if (signals.length === 0) continue
        diagCandidatos += 1
        candidates.push({ member, gaps: signals })
      }
      if (candidates.length === 0) continue

      // Cobertura unificada persona|fecha (misma que el overview de baches):
      // trabajo en planilla (cualquier tarea, vía roster memberId → personId)
      // + trabajo Supabase en otras iniciativas (idle-spans filtrados: la
      // inactividad probada no cubre). Todo en ms UTC y evaluado con el
      // predicado ÚNICO compartido (`unionCoverNames`: overlap exacto O ventana
      // display truncada + idle-filter) — el MISMO que la timeline/overview/
      // diálogo. Un gap que la reconciliación ya explica como cambio de
      // iniciativa NO alerta.
      const personKeyOf = (memberId: string): string => {
        const row = memberById.get(memberId)
        return row?.personId ?? `member:${memberId}`
      }
      const coverage = new Map<string, ExternalWorkInterval[]>()
      const pushWindow = (key: string, startMs: number, endMs: number): void => {
        if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return
        const list = coverage.get(key)
        const entry: ExternalWorkInterval = { startMs, endMs, initiativeName: null }
        if (list) list.push(entry)
        else coverage.set(key, [entry])
      }
      const sheetRows = await listSheetRowsByMembersAndDate(
        candidates.map((c) => c.member.memberId),
        artDate,
      )
      for (const row of sheetRows) {
        if (!row.timestampStart || !row.timestampEnd) continue
        const startMs = parseSheetTimestampMs(row.timestampStart)
        const endMs = parseSheetTimestampMs(row.timestampEnd)
        if (startMs === null || endMs === null || endMs < startMs) continue
        pushWindow(`${personKeyOf(row.memberId)}|${row.date}`, startMs, endMs)
      }
      const candidatePersonIds = new Set<string>()
      for (const { member } of candidates) {
        const personId = memberById.get(member.memberId)?.personId
        if (personId) candidatePersonIds.add(personId)
      }
      if (candidatePersonIds.size > 0) {
        const supaByDate = await loadSupabaseWorkByPersonByDates([artDate], candidatePersonIds)
        for (const [date, byPerson] of supaByDate) {
          for (const [personId, intervals] of byPerson) {
            for (const interval of intervals) {
              pushWindow(`${personId}|${date}`, interval.startMs, interval.endMs)
            }
          }
        }
      }

      for (const { member, gaps } of candidates) {
        const windows = coverage.get(`${personKeyOf(member.memberId)}|${artDate}`) ?? []
        const signals = gaps.filter((gap) => {
          const fromMs = new Date(gap.fromIso).getTime()
          const toMs = new Date(gap.toIso).getTime()
          if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) return true
          return unionCoverNames(fromMs, toMs, windows, windows).length === 0
        })
        if (signals.length === 0) continue

        const row = memberById.get(member.memberId)
        let targets = row?.personId ? await cellSupervisorTargets(row.personId) : null
        if (!targets) {
          // Fallback espejo de sheets: supervisores de la célula u owner.
          const supervisors = await listSupervisorsByCelula(celula)
          const ownerIds =
            supervisors.length > 0 ? supervisors.map((s) => s.id) : row ? [row.userId] : []
          if (ownerIds.length === 0) continue
          const fallback: NotificationTarget[] = ownerIds.map((userId) => ({ userId }))
          fallback.push({ role: "pm" })
          targets = fallback
        }
        for (const gap of signals) {
          // notify devuelve filas NUEVAS (0 en re-corridas idempotentes): el
          // contador cuenta baches recién avisados, no llamadas.
          const created = await notify({
            type: "gap",
            severity: "warning",
            uniqueKey: `supa-gap:${celula}:${member.memberId}:${artDate}:${gap.fromIso}`,
            metadata: {
              // taskTitle mantiene el shape del gap de sheets (la bell lo
              // usa en el copy); sin iniciativa actual, el scope de célula.
              taskTitle: member.currentInitiative?.name ?? `Seguimiento ${celula}`,
              memberName: member.displayName,
              celula,
              seconds: gap.seconds,
              severity: gap.severity,
              from: gap.fromIso,
              to: gap.toIso,
              date: artDate,
            },
            targets,
          })
          if (created === 0) continue
          notified += 1
          // Slack: bache CERRADO ≥ 15 min al supervisor de la célula (solo
          // cuando la señal es nueva). "Entre tareas" = hueco entre
          // entregas de la plataforma. Solo supervisores con email en
          // /profile; el PM no recibe DMs.
          if (gap.seconds >= SLACK_BACHE_MIN_SECONDS) {
            const token = process.env.SLACK_BOT_TOKEN?.trim()
            const supervisors = await listSupervisorsByCelula(celula)
            const emails = supervisors.map((s) => s.slackEmail).filter((email): email is string => Boolean(email && email.trim()))
            if (token && emails.length > 0) {
              const fromHHMM = new Date(gap.fromIso).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" })
              const toHHMM = new Date(gap.toIso).toLocaleTimeString("es-AR", { hour: "2-digit", minute: "2-digit", timeZone: "America/Argentina/Buenos_Aires" })
              await sendSlackDm(
                token,
                emails,
                buildClosedBacheMessage(member.displayName, gap.seconds, member.currentInitiative?.name ?? `Seguimiento ${celula}`, fromHHMM, toHHMM, gap.kind === "self" ? "intra" : "inter"),
              )
            }
          }
        }
      }
    }
    console.log(
      `[supa-gaps] celulas=${celulas.length} miembros=${diagMembers} conBacheReal=${diagRealGap} candidatos=${diagCandidatos} notificados=${notified}`,
    )
    return notified
  } catch (error) {
    // Fire-and-forget: la detección nunca rompe el worker. Pero un fallo NO
    // puede ser mudo: sin este log es imposible distinguir "no había baches"
    // de "se rompió". El caller sólo loguea cuando notifica > 0.
    console.error("[supa-gaps] ERROR:", error instanceof Error ? error.message : error)
    return 0
  }
}


/**
 * Entregas crudas del día de UN miembro (para el drill-down de
 * /seguimiento): reutiliza el matching del reporte y devuelve las filas ya
 * matcheadas, ordenadas por submitted_at. La validación es contra el roster
 * GLOBAL (cualquier miembro de cualquier célula es auditable); si el
 * memberId no existe globalmente → error "No autorizado". El filtro de
 * entregas por `member.personId` queda igual (si una persona está en dos
 * rosters, aparece en ambas vistas — edge aceptado).
 */
export async function getMemberDayDeliveries(
  supervisorUserId: string,
  artDate: string,
  schemaId: string | null,
  memberId: string,
): Promise<InitiativeDeliveryRow[]> {
  void supervisorUserId
  const roster = await listMembersGlobalWithPerson()
  const member = roster.find((m) => m.id === memberId)
  if (!member) throw new Error("No autorizado")
  if (!member.personId) return []

  const deliveries = schemaId
    ? await listDeliveriesByDateAndSchema(artDate, schemaId)
    : await listDeliveriesByDate(artDate)

  const mine: InitiativeDeliveryRow[] = []
  // Misma vía bulk que el reporte (sin repetir el costo global de N match
  // por fila): precarga una vez y filtra por la persona del miembro.
  const byUsername = groupBy(deliveries, (d) => d.rpc_username.trim().toLowerCase())
  const matches = await preloadRpcMatches(
    [...byUsername.values()].map((rows) => ({
      rpcUsername: rows[0].rpc_username,
      rpcFullName: rows[0].rpc_full_name,
    })),
  )
  for (const [username, rows] of byUsername) {
    const match = matches.get(username)
    if (match && match.status === "matched" && match.personId === member.personId) {
      mine.push(...rows)
    }
  }
  mine.sort(compareDeliveriesBySubmittedAt)
  return mine
}

/**
 * Cobertura externa del día de UN miembro (drill-down, 2026-09-16): mismo
 * trabajo externo que alimenta el timeline, expuesto para que las filas por
 * tarea del diálogo se rotulen igual (una sola fuente, sin duplicar la regla).
 * Miembro sin persona linkeada o sin schema → [] (no hay "otra iniciativa").
 */
export async function getMemberDayExternalWork(
  supervisorUserId: string,
  artDate: string,
  schemaId: string | null,
  memberId: string,
): Promise<ExternalWorkInterval[]> {
  void supervisorUserId
  if (!schemaId) return []
  const roster = await listMembersGlobalWithPerson()
  const member = roster.find((m) => m.id === memberId)
  const personId = member?.personId?.trim() ? member.personId : null
  if (!personId) return []
  const byPerson = await loadExternalWorkByPerson(artDate, schemaId, new Set([personId]), undefined, roster)
  return byPerson.get(personId) ?? []
}

/**
 * Timeline del día de UN miembro (visual del drill-down): misma validación de
 * roster global que getMemberDayDeliveries — solo agrega presentación
 * (buildDayTimeline) sobre las entregas ya matcheadas, sin tocar agregaciones.
 * El justificado viaja en el gap (azul en full, totales intactos); la
 * cobertura externa (trabajo en otras iniciativas) marca los huecos para que
 * no se pinten como descanso (2026-09-16).
 */
export async function getMemberDayTimeline(
  supervisorUserId: string,
  artDate: string,
  schemaId: string | null,
  memberId: string,
  /**
   * Precarga opcional (perf 2026-11-03): el modal de /seguimiento ya cargó las
   * filas del día y la cobertura externa para el mismo miembro/día/schema, así
   * que evita repetir las dos lecturas más caras (entregas del día y
   * `loadExternalWorkByPerson`). Sin precarga el comportamiento es idéntico.
   */
  preloaded?: {
    deliveries?: InitiativeDeliveryRow[]
    externalWork?: ExternalWorkInterval[]
    /** personId del miembro: evita releer el roster cuando ya se conoce. */
    personId?: string | null
  },
): Promise<DayTimeline> {
  const deliveries = preloaded?.deliveries ?? (await getMemberDayDeliveries(supervisorUserId, artDate, schemaId, memberId))
  // Tolerancia intra de la iniciativa (085): solo cuando hay entregas y schema;
  // best-effort (un fallo cae al modelo histórico, no rompe el drill-down).
  const toleranceSeconds =
    schemaId && deliveries.length > 0
      ? await getInitiativeToleranceSeconds(schemaId).catch(() => undefined)
      : undefined
  const withTolerance = toleranceSeconds !== undefined ? { intraToleranceSeconds: toleranceSeconds } : null
  if (deliveries.length === 0 || !schemaId) return buildDayTimeline(deliveries, withTolerance ?? undefined)
  try {
    // persona del miembro: precargada o del roster (una sola lectura).
    const personId =
      preloaded?.personId !== undefined
        ? (preloaded.personId ?? "").trim() || null
        : await memberPersonIdOf(memberId)
    if (!personId) return buildDayTimeline(deliveries, withTolerance ?? undefined)
    // Cobertura externa (UNA query extra, best-effort por fuente): entregas de
    // la misma persona/fecha en otros schemas. Sin ella el hueco se pintaba
    // rojo; si esta query falla, la timeline igual se arma con busy/justificado
    // en vez de perderlos todos en el catch de abajo.
    const externalWork =
      preloaded?.externalWork ??
      (
        await loadExternalWorkByPerson(artDate, schemaId, new Set([personId]), undefined, await listMembersGlobalWithPerson()).catch(
          (): Map<string, ExternalWorkInterval[]> => new Map(),
        )
      ).get(personId) ??
      []
    const withExternal = externalWork.length > 0 ? { externalWork } : null
    // Reuniones de la persona/fecha (exclusión total 2026-09-16, best-effort).
    let busy: MeetingWindowMs[] = []
    try {
      const meetings = await listMeetingsByPersonsAndDates([personId], [artDate])
      for (const m of meetings) {
        const fromMs = new Date(m.start).getTime()
        const toMs = new Date(m.end).getTime()
        if (!Number.isFinite(fromMs) || !Number.isFinite(toMs) || !(toMs > fromMs)) continue
        busy.push({ fromMs, toMs })
      }
    } catch {
      busy = []
    }
    let productivity: MeetingWindowMs[] = []
    try {
      productivity =
        (await loadProductivityWindowsByPersonDay([personId], artDate, artDate)).get(`${personId}|${artDate}`) ?? []
    } catch {
      // Best-effort: sin horas declaradas, la timeline queda como antes.
    }
    const withBusy = busy.length > 0 ? { busy } : null
    const withProductivity = productivity.length > 0 ? { productivity } : null
    // Justificados (best-effort): si esta query falla, la timeline igual viaja
    // con cobertura+busy en vez de caerse al catch pelado de abajo.
    let actives: Array<GapJustification & { authorName: string | null }> = []
    try {
      actives = await listActiveForTaskPerson(`supabase:${schemaId}`, personId, artDate, artDate)
    } catch {
      actives = []
    }
    if (actives.length === 0)
      return buildDayTimeline(deliveries, {
        ...(withTolerance ?? {}),
        ...(withExternal ?? {}),
        ...(withBusy ?? {}),
        ...(withProductivity ?? {}),
      })
    const keys = new Set<string>()
    const meta = new Map<string, { authorName: string | null }>()
    const minutes = new Map<string, number>()
    for (const j of actives) {
      const key = justifiedGapViewKey(j.gapDate, j.windowFrom, j.windowTo)
      keys.add(key)
      if (!meta.has(key)) meta.set(key, { authorName: j.authorName })
      minutes.set(key, (minutes.get(key) ?? 0) + Math.max(0, Math.round(Number(j.minutes))))
    }
    return buildDayTimeline(deliveries, {
        date: artDate,
        justifiedKeys: keys,
        justifiedMeta: meta,
        justifiedMinutes: minutes,
        ...(withTolerance ?? {}),
        ...(withExternal ?? {}),
        ...(withBusy ?? {}),
        ...(withProductivity ?? {}),
      })
  } catch {
    return buildDayTimeline(deliveries, withTolerance ?? undefined)
  }
}

/** `members.person_id` de un memberId del roster global (null si no existe). */
async function memberPersonIdOf(memberId: string): Promise<string | null> {
  const roster = await listMembersGlobalWithPerson()
  const member = roster.find((m) => m.id === memberId)
  return member?.personId?.trim() ? member.personId : null
}

export type { DeliveryInput }
export type { InitiativeDeliveryRow }
