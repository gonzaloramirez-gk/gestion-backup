/**
 * Vista de tiempos por iniciativa (/analytics, S2–S9): por usuario y por
 * RANGO de fechas, desde datos PERSISTIDOS (0 agregación de crudos al render):
 *
 * - Plataforma: `initiative_delivery_daily` (077/103: bruto diario +
 *   `first_start_at`/`last_submitted_at`) y `initiative_daily_gap_stats` (084:
 *   bache diario), ambas recortadas al rango.
 * - Planilla: `task_daily_stats` (bruto = `avg_elapsed_seconds ×
 *   rows_with_elapsed`, bache = `total_gap_seconds`) y
 *   `coverage_start`/`coverage_end`, recortadas al rango.
 * - Justificado: Σ minutos activos de `gap_justifications` por ancla y DÍA
 *   (`COALESCE(excess_date, gap_date)`, filtrado en SQL por rango).
 *
 * Salida: filas por usuario (horario típico promedio EN EL RANGO), totales y
 * la serie diaria del rango (para el área). El recorte por célula se aplica
 * ANTES de los totales y de la serie; el plegado puro vive en
 * `lib/domain/initiative-times`.
 */
import { eachDateInRange } from "@/lib/domain/date"
import { sumActiveJustificationMinutes } from "@/lib/db/repos/gap-justifications"
import {
  listDeliveryDailyForSchema,
  listInitiativeDailyGapStats,
} from "@/lib/db/repos/initiatives"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { type RpcMatch } from "@/lib/db/repos/rpc-links"
import { listDoneStatsByTask, listSheetCoverageByTask } from "@/lib/db/repos/task-sheets"
import {
  artSecondsOfIsoUtc,
  averageSecondsOfDay,
  computeInitiativeTimeTotals,
  computeUserTimeValues,
  sheetWallSecondsOfDay,
  type InitiativeTimeTotals,
} from "@/lib/domain/initiative-times"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import { preloadRpcMatches } from "@/lib/services/seguimiento"

export type InitiativeTimesSource = "sheet" | "supabase"

export type InitiativeTimesRange = { desde: string; hasta: string }

export type InitiativeTimesUserRow = {
  /** Clave persistida: memberId (planilla) o username RPC (plataforma). */
  userKey: string
  displayName: string
  celula: string | null
  /** Ancla de planilla ("" en plataforma). */
  memberId: string
  /** Ancla de plataforma (null en planilla). */
  personId: string | null
  /** Promedio HH:MM del inicio de la primera tarea por día del rango. */
  startSeconds: number | null
  /** Promedio HH:MM de la entrega de la última tarea por día del rango. */
  endSeconds: number | null
  /** Días del rango con datos (bruto, bache o justificado). */
  days: number
  brutoSeconds: number
  bacheSeconds: number
  justSeconds: number
  pendienteSeconds: number
  netoSeconds: number
}

export type InitiativeTimesDayPoint = {
  /** YYYY-MM-DD (día ART). */
  date: string
  brutoSeconds: number
  bacheSeconds: number
  justSeconds: number
  pendienteSeconds: number
  netoSeconds: number
}

export type InitiativeTimesResult = {
  source: InitiativeTimesSource
  /** schema_id (plataforma) o `sheets:<taskId>` (planilla). */
  initiativeId: string
  range: InitiativeTimesRange
  users: InitiativeTimesUserRow[]
  totals: InitiativeTimeTotals
  /** Serie diaria del rango COMPLETO (días sin datos = 0), ya recortada por célula. */
  series: InitiativeTimesDayPoint[]
}

type DayAcc = { brutoSeconds: number; bacheSeconds: number; justSeconds: number }

type UserAcc = {
  byDate: Map<string, DayAcc>
  starts: number[]
  ends: number[]
}

type UserIdentity = {
  displayName: string
  celula: string | null
  memberId: string
  personId: string | null
}

function userAccFor(map: Map<string, UserAcc>, userKey: string): UserAcc {
  const existing = map.get(userKey)
  if (existing) return existing
  const created: UserAcc = { byDate: new Map(), starts: [], ends: [] }
  map.set(userKey, created)
  return created
}

function dayAccFor(user: UserAcc, date: string): DayAcc {
  const existing = user.byDate.get(date)
  if (existing) return existing
  const created: DayAcc = { brutoSeconds: 0, bacheSeconds: 0, justSeconds: 0 }
  user.byDate.set(date, created)
  return created
}

/** Recorte por célula del scope visible (sin célula ⇒ todas). */
export function filterRowsByCelula(
  rows: InitiativeTimesUserRow[],
  celula: string | null | undefined,
): InitiativeTimesUserRow[] {
  const wanted = celula?.trim()
  if (!wanted) return rows
  return rows.filter((row) => row.celula === wanted)
}

export function sortTimeRows(rows: InitiativeTimesUserRow[]): InitiativeTimesUserRow[] {
  return [...rows].sort(
    (a, b) => b.netoSeconds - a.netoSeconds || a.displayName.localeCompare(b.displayName, "es"),
  )
}

/**
 * Plegado final: filas por usuario + totales + serie diaria, todo consistente
 * (mismos clamps por usuario-día en las tres salidas). El `acc` ya viene
 * recortado por célula.
 */
function rollupTimes(input: {
  source: InitiativeTimesSource
  initiativeId: string
  range: InitiativeTimesRange
  acc: Map<string, UserAcc>
  identityOf: (userKey: string) => UserIdentity
}): InitiativeTimesResult {
  const { source, initiativeId, range, acc, identityOf } = input
  const dates = eachDateInRange(range.desde, range.hasta)
  const seriesAcc = new Map<string, InitiativeTimesDayPoint>()
  for (const date of dates) {
    seriesAcc.set(date, {
      date,
      brutoSeconds: 0,
      bacheSeconds: 0,
      justSeconds: 0,
      pendienteSeconds: 0,
      netoSeconds: 0,
    })
  }

  const users: InitiativeTimesUserRow[] = []
  for (const [userKey, user] of acc) {
    let brutoSeconds = 0
    let bacheSeconds = 0
    let justSeconds = 0
    let pendienteSeconds = 0
    let netoSeconds = 0
    for (const [date, day] of user.byDate) {
      const values = computeUserTimeValues(day)
      brutoSeconds += day.brutoSeconds
      bacheSeconds += day.bacheSeconds
      justSeconds += day.justSeconds
      pendienteSeconds += values.pendienteSeconds
      netoSeconds += values.netoSeconds
      const point = seriesAcc.get(date)
      if (point) {
        point.brutoSeconds += day.brutoSeconds
        point.bacheSeconds += day.bacheSeconds
        point.justSeconds += day.justSeconds
        point.pendienteSeconds += values.pendienteSeconds
        point.netoSeconds += values.netoSeconds
      }
    }
    const identity = identityOf(userKey)
    users.push({
      userKey,
      displayName: identity.displayName,
      celula: identity.celula,
      memberId: identity.memberId,
      personId: identity.personId,
      startSeconds: averageSecondsOfDay(user.starts),
      endSeconds: averageSecondsOfDay(user.ends),
      days: user.byDate.size,
      brutoSeconds,
      bacheSeconds,
      justSeconds,
      pendienteSeconds,
      netoSeconds,
    })
  }

  return {
    source,
    initiativeId,
    range,
    users: sortTimeRows(users),
    totals: computeInitiativeTimeTotals(users),
    series: dates.map((date) => seriesAcc.get(date)!),
  }
}

/**
 * Carga la vista de UNA fuente de la iniciativa seleccionada, acotada al rango
 * [desde, hasta] (días ART, inclusive). Devuelve null cuando falta el ancla
 * (`schemaId` en plataforma, `taskId` en planilla).
 */
export async function getInitiativeTimes(input: {
  source: InitiativeTimesSource
  taskId?: string | null
  schemaId?: string | null
  celula?: string | null
  range: InitiativeTimesRange
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
}): Promise<InitiativeTimesResult | null> {
  const members = input.roster ?? (await listMembersGlobalWithPerson())
  const { desde, hasta } = input.range
  const inRange = (date: string): boolean => date >= desde && date <= hasta
  const wantedCelula = input.celula?.trim() || null

  if (input.source === "supabase") {
    const schemaId = input.schemaId?.trim()
    if (!schemaId) return null

    const [daily, gapStats, justSums] = await Promise.all([
      listDeliveryDailyForSchema(schemaId),
      listInitiativeDailyGapStats(schemaId),
      sumActiveJustificationMinutes([`supabase:${schemaId}`], input.range),
    ])

    const dayRows = daily.filter((row) => inRange(row.art_date))
    const gapRows = gapStats.filter((row) => inRange(row.art_date))
    const usernames = [...new Set(dayRows.map((row) => row.rpc_username))]
    const matches: Map<string, RpcMatch> =
      usernames.length > 0
        ? await preloadRpcMatches(usernames.map((rpcUsername) => ({ rpcUsername, rpcFullName: null })))
        : new Map()

    // Nombre y célula de la persona: primer member por personId (misma
    // convención que `baches-metrics`).
    const personNameById = new Map<string, string>()
    const personCelulaById = new Map<string, string | null>()
    for (const member of members) {
      if (!member.personId || personNameById.has(member.personId)) continue
      personNameById.set(member.personId, member.displayName ?? member.name)
      personCelulaById.set(member.personId, member.celula ?? null)
    }

    const personIdOf = (userKey: string): string | null => {
      const match = matches.get(userKey.trim().toLowerCase())
      return match && match.status === "matched" ? match.personId : null
    }
    const identityOf = (userKey: string): UserIdentity => {
      const personId = personIdOf(userKey)
      return {
        displayName: (personId ? personNameById.get(personId) : undefined) ?? userKey,
        celula: personId ? personCelulaById.get(personId) ?? null : null,
        memberId: "",
        personId,
      }
    }

    // persona → username (primer username en orden del agregado) para anclar
    // los justificados (person_id) a la fila del usuario.
    const userKeyByPerson = new Map<string, string>()
    for (const username of usernames) {
      const personId = personIdOf(username)
      if (personId && !userKeyByPerson.has(personId)) userKeyByPerson.set(personId, username)
    }

    const acc = new Map<string, UserAcc>()
    for (const row of dayRows) {
      const user = userAccFor(acc, row.rpc_username)
      const day = dayAccFor(user, row.art_date)
      // Bruto VÁLIDO (104): excluye tareas dejadas abiertas que cruzan la
      // medianoche ART — el caso auditado de 17,5 h en UNA entrega.
      day.brutoSeconds += Number(row.sum_valid_duration)
      const start = artSecondsOfIsoUtc(row.first_start_at)
      if (start !== null) user.starts.push(start)
      const end = artSecondsOfIsoUtc(row.last_submitted_at)
      if (end !== null) user.ends.push(end)
    }
    for (const row of gapRows) {
      dayAccFor(userAccFor(acc, row.rpc_username), row.art_date).bacheSeconds += Number(row.bache_seconds)
    }
    for (const row of justSums) {
      if (!row.person_id) continue
      const userKey = userKeyByPerson.get(row.person_id)
      if (!userKey) continue
      dayAccFor(userAccFor(acc, userKey), row.day).justSeconds += row.minutes * 60
    }

    const scoped = new Map(
      [...acc].filter(([userKey]) => !wantedCelula || identityOf(userKey).celula === wantedCelula),
    )
    return rollupTimes({ source: "supabase", initiativeId: schemaId, range: input.range, acc: scoped, identityOf })
  }

  const taskId = input.taskId?.trim()
  if (!taskId) return null
  const initiativeId = sheetInitiativeKey(taskId)

  const [stats, coverage, justSums] = await Promise.all([
    listDoneStatsByTask(taskId),
    listSheetCoverageByTask(taskId),
    sumActiveJustificationMinutes([taskId], input.range),
  ])

  const memberById = new Map(members.map((member) => [member.id, member]))
  const identityOf = (userKey: string): UserIdentity => {
    const member = memberById.get(userKey)
    return {
      displayName: member?.displayName ?? member?.name ?? userKey,
      celula: member?.celula ?? null,
      memberId: userKey,
      personId: member?.personId ?? null,
    }
  }

  const acc = new Map<string, UserAcc>()
  for (const row of stats) {
    if (!inRange(row.date)) continue
    const day = dayAccFor(userAccFor(acc, row.member_id), row.date)
    if (row.avg_elapsed_seconds !== null && row.rows_with_elapsed > 0) {
      day.brutoSeconds += Math.round(row.avg_elapsed_seconds * row.rows_with_elapsed)
    }
    day.bacheSeconds += Number(row.total_gap_seconds ?? 0)
  }
  for (const row of coverage) {
    if (!inRange(row.date)) continue
    const user = userAccFor(acc, row.member_id)
    const start = sheetWallSecondsOfDay(row.coverage_start)
    if (start !== null) user.starts.push(start)
    const end = sheetWallSecondsOfDay(row.coverage_end)
    if (end !== null) user.ends.push(end)
  }
  for (const row of justSums) {
    const userKey = row.member_id.trim()
    if (!userKey) continue
    dayAccFor(userAccFor(acc, userKey), row.day).justSeconds += row.minutes * 60
  }

  const scoped = new Map(
    [...acc].filter(([userKey]) => !wantedCelula || identityOf(userKey).celula === wantedCelula),
  )
  return rollupTimes({ source: "sheet", initiativeId, range: input.range, acc: scoped, identityOf })
}
