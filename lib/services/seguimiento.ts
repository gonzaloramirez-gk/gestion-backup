/**
 * Seguimiento de supervisores — matching RPC → persona local + reporte diario.
 *
 * Patrón lib/services/supervisor-vacations.ts: orquesta dominio puro
 * (lib/domain/seguimiento.ts) + repos. Sin cliente Supabase ni red: solo
 * capa local.
 *
 * Matching (RPC username → persona local):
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
import {
  aggregateMemberDeliveries,
  buildDayTimeline,
  rankMembers,
  type DayTimeline,
  type MemberDayStats,
  type RankedMember,
} from "@/lib/domain/seguimiento"
import { query, queryOne } from "@/lib/db/query"
import type { UserRow } from "@/lib/db/schema"
import { getPersonByCanonical, getPersonByEmail, getPersonById } from "@/lib/db/repos/people"
import { listMembers, listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import {
  compareDeliveriesBySubmittedAt,
  listActiveInitiativeSchemas,
  listDeliveriesByDate,
  listDeliveriesByDateAndSchema,
  type DeliveryInput,
} from "@/lib/db/repos/initiatives"
import type { InitiativeDeliveryRow, InitiativeRow } from "@/lib/db/schema"
import { getHolidaysByRange } from "@/lib/db/repos/holidays"

export const SEGUIMIENTO_EMAIL_DOMAIN = "@grupokelsoft.com"

/** Email corporativo derivado de un RPC username (`juan.munoz` → email). */
export function rpcEmailOf(rpcUsername: string): string {
  const clean = rpcUsername.trim().toLowerCase()
  return clean.includes("@") ? clean : `${clean}${SEGUIMIENTO_EMAIL_DOMAIN}`
}

export type RpcMatch =
  | { status: "matched"; personId: string; via: "email" | "canonical"; email: string }
  | { status: "unlinked"; personId: null; via: null; email: string }

/**
 * Resuelve un usuario RPC a persona local. Nunca lanza por filas
 * desconocidas: lo no matcheado va al bucket "sin vincular".
 */
export async function matchRpcUser(rpcUsername: string, rpcFullName: string | null): Promise<RpcMatch> {
  const email = rpcEmailOf(rpcUsername)

  // (1) Email exacto: users.username (case-insensitive) o people.google_email.
  const userHit = await queryOne<UserRow>("SELECT * FROM users WHERE username = ? COLLATE NOCASE", [email])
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
 * Bulk de matchRpcUser: resuelve TODOS los usernames distintos con 2 queries
 * `IN (...)` (people.google_email, people.canonical_name) en vez de 2-3
 * queries POR username. Misma semántica que matchRpcUser fila por fila (email
 * exacto → fallback canónico full_name y username → bucket): el hit en
 * users.username no cambia el resultado (ambas ramas consultan persona por
 * email igual), así que el bulk lo omite y el resultado es idéntico con costo
 * constante.
 *
 * Clave del Map: rpc_username normalizado (`trim().toLowerCase()`, igual que
 * el groupBy de abajo y consistente con `rpcEmailOf` que también trimmea).
 */
export async function preloadRpcMatches(
  inputs: Array<{ rpcUsername: string; rpcFullName: string | null }>,
): Promise<Map<string, RpcMatch>> {
  const firstByKey = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
  for (const input of inputs) {
    const key = input.rpcUsername.trim().toLowerCase()
    if (!firstByKey.has(key)) firstByKey.set(key, input)
  }
  const entries = [...firstByKey.entries()]
  const result = new Map<string, RpcMatch>()
  if (entries.length === 0) return result

  const emails = entries.map(([, input]) => rpcEmailOf(input.rpcUsername).toLowerCase())
  const emailPlaceholders = emails.map(() => "?").join(", ")
  // LOWER() en SQL = el COLLATE NOCASE de getPersonByEmail (emails ASCII).
  const peopleByEmailRows = await query<{ id: string; google_email: string }>(
    `SELECT id, google_email FROM people WHERE LOWER(google_email) IN (${emailPlaceholders})`,
    emails,
  )
  const personByEmail = new Map<string, string>()
  for (const row of peopleByEmailRows) {
    const lowered = row.google_email.toLowerCase()
    if (!personByEmail.has(lowered)) personByEmail.set(lowered, row.id)
  }

  const canonicals = new Set<string>()
  for (const [, input] of entries) {
    for (const candidate of [input.rpcFullName ?? "", input.rpcUsername]) {
      const canonical = normalizePersonName(candidate)
      if (canonical) canonicals.add(canonical)
    }
  }
  const personByCanonical = new Map<string, string>()
  if (canonicals.size > 0) {
    const list = [...canonicals]
    const rows = await query<{ id: string; canonical_name: string }>(
      `SELECT id, canonical_name FROM people WHERE canonical_name IN (${list.map(() => "?").join(", ")})`,
      list,
    )
    for (const row of rows) {
      if (!personByCanonical.has(row.canonical_name)) personByCanonical.set(row.canonical_name, row.id)
    }
  }

  for (const [key, input] of entries) {
    const email = rpcEmailOf(input.rpcUsername)
    const personId = personByEmail.get(email.toLowerCase())
    if (personId) {
      result.set(key, { status: "matched", personId, via: "email", email })
      continue
    }
    // Fallback canónico: full name primero, username con puntos después
    // (mismo orden que matchRpcUser — tradeoff heurístico validado, no tocar).
    let matched: RpcMatch = { status: "unlinked", personId: null, via: null, email }
    for (const candidate of [input.rpcFullName ?? "", input.rpcUsername]) {
      const canonical = normalizePersonName(candidate)
      if (!canonical) continue
      const canonicalId = personByCanonical.get(canonical)
      if (canonicalId) {
        matched = { status: "matched", personId: canonicalId, via: "canonical", email }
        break
      }
    }
    result.set(key, matched)
  }
  return result
}

export type SupervisorMemberInfo = {
  memberId: string
  personId: string | null
  displayName: string
  email: string | null
}

export type SupervisorMemberReportStats = MemberDayStats & SupervisorMemberInfo

export type UnlinkedDelivery = {
  rpcUsername: string
  rpcFullName: string | null
  email: string
  stats: MemberDayStats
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
export async function buildDailyReport(
  members: ReportMemberInput[],
  deliveries: InitiativeDeliveryRow[],
  holidays: Array<{ date: string; name: string }>,
  artDate: string,
  schemaId: string | null,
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
  // Bulk: 2 queries IN (...) para todos los usernames, no N × matchRpcUser.
  const byUsername = groupBy(deliveries, (d) => d.rpc_username.trim().toLowerCase())
  const matches = await preloadRpcMatches(
    [...byUsername.values()].map((rows) => ({
      rpcUsername: rows[0].rpc_username,
      rpcFullName: rows[0].rpc_full_name,
    })),
  )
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
  await Promise.all(
    members.map(async (member) => {
      const rows = member.personId ? (matchedByPerson.get(member.personId) ?? []) : []
      const person = member.personId ? await getPersonById(member.personId) : undefined
      // Timeline por miembro sobre las MISMAS deliveries matcheadas del
      // ranking (buildDayTimeline es puro y barato: un día por miembro).
      // null = sin entregas = sin timeline.
      timelines[member.id] = rows.length === 0 ? null : buildDayTimeline(rows)
      entries.push({
        key: member.id,
        stats: {
          ...aggregateMemberDeliveries(rows),
          memberId: member.id,
          personId: member.personId,
          displayName: person?.displayName ?? member.name,
          email: person?.googleEmail ?? null,
        },
      })
    }),
  )

  const unlinkedGroups = groupBy(unlinkedRows, (row) => row.rpc_username.trim().toLowerCase())
  const unlinked: UnlinkedDelivery[] = [...unlinkedGroups.entries()].map(([username, rows]) => ({
    rpcUsername: rows[0].rpc_username,
    rpcFullName: rows[0].rpc_full_name,
    email: rpcEmailOf(username),
    stats: aggregateMemberDeliveries(rows),
  }))
  unlinked.sort((a, b) => a.rpcUsername.localeCompare(b.rpcUsername))

  return {
    artDate,
    schemaId,
    // Condición del usuario: 1 tarea realizada para mostrarse. El dominio
    // (rankMembers) sigue rankeando el orden total con ceros; el FILTRO es
    // política del reporte (aplica igual a iniciativa puntual y a "Todas").
    ranked: rankMembers(entries).filter((r) => r.stats.tareas >= 1),
    zeroCount: entries.filter((e) => e.stats.tareas === 0).length,
    unlinked,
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
  const [roster, deliveries, holidays] = await Promise.all([
    listMembers(supervisorUserId),
    schemaId ? listDeliveriesByDateAndSchema(artDate, schemaId) : listDeliveriesByDate(artDate),
    getHolidaysByRange(artDate, artDate),
  ])
  return buildDailyReport(roster, deliveries, holidays, artDate, schemaId)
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
): Promise<SupervisorDailyReport> {
  const [global, deliveries, holidays] = await Promise.all([
    listMembersGlobalWithPerson(),
    schemaId ? listDeliveriesByDateAndSchema(artDate, schemaId) : listDeliveriesByDate(artDate),
    getHolidaysByRange(artDate, artDate),
  ])
  const roster = global.filter((m) => m.celula === celula)
  return buildDailyReport(roster, deliveries, holidays, artDate, schemaId)
}

/** Iniciativas activas del día: DISTINCT schema_id con art_date = fecha (global). */
export async function getActiveInitiatives(artDate: string): Promise<InitiativeRow[]> {
  return listActiveInitiativeSchemas(artDate)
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
 * Timeline del día de UN miembro (visual del drill-down): misma validación de
 * roster global que getMemberDayDeliveries — solo agrega presentación
 * (buildDayTimeline) sobre las entregas ya matcheadas, sin tocar agregaciones.
 */
export async function getMemberDayTimeline(
  supervisorUserId: string,
  artDate: string,
  schemaId: string | null,
  memberId: string,
): Promise<DayTimeline> {
  const deliveries = await getMemberDayDeliveries(supervisorUserId, artDate, schemaId, memberId)
  return buildDayTimeline(deliveries)
}

export type { DeliveryInput }
export type { InitiativeDeliveryRow }
