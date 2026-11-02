/**
 * Vista de tiempos (/analytics, S2–S9 y vistas por usuario/célula):
 * orquestación de lecturas PERSISTIDAS (0 agregación de crudos al render).
 *
 * - Por iniciativa y rango (`getInitiativeTimes`): bruto VÁLIDO, bache,
 *   justificado, neto y horario típico por usuario; serie diaria; desglose
 *   horario (% de trabajo por hora) del total, por usuario y por célula.
 * - Por usuario y rango (`getUserTimes`): el mismo detalle pero discriminado
 *   por INICIATIVA — para quien trabaja en más de una.
 *
 * Fuentes: plataforma en agregados diarios (077/084/104/105) y horario (105);
 * planilla en `task_daily_stats` (bruto = `avg_elapsed × rows`, bache =
 * `total_gap_seconds`, `coverage_*` para horarios). Justificados por día y
 * ancla (`gap_justifications`, rango en SQL). El recorte por célula se aplica
 * ANTES de totales, serie y desglose horario; los plegados puros viven en
 * `lib/domain/initiative-times`.
 */
import { eachDateInRange } from "@/lib/domain/date"
import { listGapExcessBucketsByRange, type GapExcessBucket } from "@/lib/db/repos/gap-excess-buckets-switch"
import {
  sumActiveJustificationMinutes,
  sumActiveJustificationMinutesByAnchor,
} from "@/lib/db/repos/gap-justifications-switch"
import {
  listDeliveryDailyByRange,
  listDeliveryDailyForSchema,
  listInitiativeDailyGapStats,
  listInitiativeDailyGapStatsByRange,
} from "@/lib/db/repos/initiatives-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { type RpcMatch } from "@/lib/db/repos/rpc-links"
import {
  listDoneStatsByMemberRange,
  listDoneStatsByTask,
  listSheetCoverageByMemberRange,
  listSheetCoverageByTask,
} from "@/lib/db/repos/task-sheets-switch"
import { listUserDayTimeByScope, listUserDayTimeForUser, listUserDayTimePairsInRange } from "@/lib/db/repos/user-day-time-switch"
import {
  artSecondsOfIsoUtc,
  averageSecondsOfDay,
  computeInitiativeTimeTotals,
  computeUserTimeValues,
  overlapIntervalSeconds,
  sheetWallSecondsOfDay,
  unionIntervalSeconds,
  type InitiativeTimeTotals,
  type SecondsInterval,
} from "@/lib/domain/initiative-times"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import { parseDayIntervals, rowEffectiveSeconds, rowNetSeconds } from "@/lib/domain/user-day-time"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { getAllTasks } from "@/lib/services/tasks"

export type InitiativeTimesSource = "sheet" | "supabase"

export type InitiativeTimesRange = { desde: string; hasta: string }

export type InitiativeTimesUserRow = {
  /** Clave persistida: memberId (planilla) o username RPC (plataforma). */
  userKey: string
  displayName: string
  /** people.picture (Google) — null = iniciales. */
  picture: string | null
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
  /** Unión cruda: incluye el almuerzo y los breaks que caen dentro. */
  brutoSeconds: number
  /** Base del neto: bruto sin almuerzo/breaks (migración 114). */
  netBaseSeconds: number
  /** Almuerzo + breaks incluidos en `brutoSeconds` (bruto − base neta). */
  pausasSeconds: number
  bacheSeconds: number
  /** Exceso bruto del rango (buckets 082 post-tope). */
  excesoSeconds: number
  /** Desglose del exceso por período (mañana/tarde), solo > 0. */
  excesoByPeriod: Array<{ period: "morning" | "afternoon"; seconds: number }>
  justSeconds: number
  pendienteSeconds: number
  netoSeconds: number
}

export type InitiativeTimesDayPoint = {
  /** YYYY-MM-DD (día ART). */
  date: string
  brutoSeconds: number
  pausasSeconds: number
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

/** Una iniciativa dentro de la vista por usuario (`getUserTimes`). */
export type UserTimesInitiativeRow = {
  /** schema_id (plataforma) o taskId crudo (planilla). */
  initiativeId: string
  name: string
  source: InitiativeTimesSource
  startSeconds: number | null
  endSeconds: number | null
  days: number
  brutoSeconds: number
  /** Segundos de esta iniciativa pisados por OTRA el mismo día (unión real). */
  solapadoSeconds: number
  bacheSeconds: number
  /** Exceso bruto del rango (buckets 082 post-tope). */
  excesoSeconds: number
  /** Desglose del exceso por período (mañana/tarde), solo > 0. */
  excesoByPeriod: Array<{ period: "morning" | "afternoon"; seconds: number }>
  justSeconds: number
  pendienteSeconds: number
  netoSeconds: number
}

export type UserTimesResult = {
  /** memberId elegido. */
  memberId: string
  displayName: string
  celula: string | null
  personId: string | null
  range: InitiativeTimesRange
  /** Iniciativas del usuario en el rango, ordenadas por neto desc. */
  rows: UserTimesInitiativeRow[]
  /** Totales del rango: `brutoSeconds` es el EFECTIVO (unión, sin pisarse). */
  totals: InitiativeTimeTotals
  /** Suma de los brutos POR INICIATIVA (antes de descontar el solapado). */
  brutoSumSeconds: number
  /** `brutoSumSeconds − totals.brutoSeconds` (tiempo compartido entre iniciativas). */
  overlapSeconds: number
  series: InitiativeTimesDayPoint[]
}

/**
 * Alcance con actividad REAL en el rango (selector inteligente de /analytics):
 * qué planillas y qué iniciativas de plataforma tuvieron trabajo, y qué
 * members trabajaron — recortado por célula cuando viene. Fuente: el agregado
 * persistido `initiative_user_time_days` (106), cero escaneo de crudos.
 */
export type AnalyticsActivityScope = {
  sheetTaskIds: Set<string>
  schemaIds: Set<string>
  memberIds: Set<string>
}

export async function getAnalyticsActivityScope(input: {
  range: InitiativeTimesRange
  celula?: string | null
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
}): Promise<AnalyticsActivityScope> {
  const members = input.roster ?? (await listMembersGlobalWithPerson())
  const wantedCelula = input.celula?.trim() || null
  const scope: AnalyticsActivityScope = {
    sheetTaskIds: new Set(),
    schemaIds: new Set(),
    memberIds: new Set(),
  }
  const pairs = await listUserDayTimePairsInRange(input.range.desde, input.range.hasta)
  if (pairs.length === 0) return scope

  const memberById = new Map(members.map((member) => [member.id, member]))

  // Plataforma: username → personId (matches RPC) → célula y member del roster
  // (misma convención "primer member por personId" del resto de la vista).
  const supabaseUsernames = [...new Set(pairs.filter((pair) => pair.source === "supabase").map((pair) => pair.user_key))]
  const celulaOfUsername = new Map<string, string | null>()
  const memberOfUsername = new Map<string, string>()
  if (supabaseUsernames.length > 0) {
    const matches = await preloadRpcMatches(
      supabaseUsernames.map((rpcUsername) => ({ rpcUsername, rpcFullName: null })),
    )
    const personCelula = new Map<string, string | null>()
    const personMemberId = new Map<string, string>()
    for (const member of members) {
      if (!member.personId || personCelula.has(member.personId)) continue
      personCelula.set(member.personId, member.celula ?? null)
      personMemberId.set(member.personId, member.id)
    }
    for (const username of supabaseUsernames) {
      const match = matches.get(username.trim().toLowerCase())
      const personId = match && match.status === "matched" ? match.personId : null
      celulaOfUsername.set(username, personId ? personCelula.get(personId) ?? null : null)
      if (personId) {
        const memberId = personMemberId.get(personId)
        if (memberId) memberOfUsername.set(username, memberId)
      }
    }
  }

  for (const pair of pairs) {
    if (pair.source === "sheet") {
      const member = memberById.get(pair.user_key)
      if (wantedCelula && (member?.celula ?? null) !== wantedCelula) continue
      scope.sheetTaskIds.add(pair.scope_id)
      if (member) scope.memberIds.add(member.id)
      continue
    }
    if (wantedCelula && (celulaOfUsername.get(pair.user_key) ?? null) !== wantedCelula) continue
    scope.schemaIds.add(pair.scope_id)
    const memberId = memberOfUsername.get(pair.user_key)
    if (memberId) scope.memberIds.add(memberId)
  }

  return scope
}

type DayAcc = {
  /** Unión cruda (con pausas). */
  brutoSeconds: number
  /** Base neta; null = sin dato 114 → se usa `brutoSeconds`. */
  netBaseSeconds: number | null
  bacheSeconds: number
  justSeconds: number
}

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
  /** people.picture (Google) — null = iniciales. */
  picture: string | null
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
  const created: DayAcc = { brutoSeconds: 0, netBaseSeconds: null, bacheSeconds: 0, justSeconds: 0 }
  user.byDate.set(date, created)
  return created
}

/** Desglose visible del exceso (mañana → tarde, solo > 0). */
function periodBreakdown(
  byPeriod: Map<"morning" | "afternoon", number> | undefined,
): Array<{ period: "morning" | "afternoon"; seconds: number }> {
  if (!byPeriod) return []
  const out: Array<{ period: "morning" | "afternoon"; seconds: number }> = []
  for (const period of ["morning", "afternoon"] as const) {
    const seconds = byPeriod.get(period) ?? 0
    if (seconds > 0) out.push({ period, seconds })
  }
  return out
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
 * (mismos clamps por usuario-día). El `acc` ya viene recortado por célula.
 */
function rollupTimes(input: {
  source: InitiativeTimesSource
  initiativeId: string
  range: InitiativeTimesRange
  acc: Map<string, UserAcc>
  identityOf: (userKey: string) => UserIdentity
  /** Justificado de VENTANAS por `userKey\0date`, segundos (clamp del bache). */
  justWindowByUserDay: Map<string, number>
  /** Exceso PENDIENTE por `userKey\0date`, ya neteado por bucket. */
  excesoPendienteByUserDay: Map<string, number>
  /** Exceso bruto por usuario (total + desglose por período). */
  excesoByUser: Map<string, { total: number; byPeriod: Map<"morning" | "afternoon", number> }>
}): InitiativeTimesResult {
  const { source, initiativeId, range, acc, identityOf, justWindowByUserDay, excesoPendienteByUserDay, excesoByUser } = input
  const dates = eachDateInRange(range.desde, range.hasta)
  const seriesAcc = new Map<string, InitiativeTimesDayPoint>()
  for (const date of dates) {
    seriesAcc.set(date, {
      date,
      brutoSeconds: 0,
      pausasSeconds: 0,
      bacheSeconds: 0,
      justSeconds: 0,
      pendienteSeconds: 0,
      netoSeconds: 0,
    })
  }

  const users: InitiativeTimesUserRow[] = []
  for (const [userKey, user] of acc) {
    let brutoSeconds = 0
    let netBaseSeconds = 0
    let pausasSeconds = 0
    let bacheSeconds = 0
    let justSeconds = 0
    let pendienteSeconds = 0
    let netoSeconds = 0
    for (const [date, day] of user.byDate) {
      // Base del neto: el neto persistido (sin almuerzo/breaks). Sin dato 114
      // (fila vieja) cae al bruto histórico — el lector ya deriva desde
      // intervals_json cuando puede, esto es el último fallback.
      const netBase = day.netBaseSeconds ?? day.brutoSeconds
      const values = computeUserTimeValues({
        brutoSeconds: day.brutoSeconds,
        netBaseSeconds: netBase,
        bacheSeconds: day.bacheSeconds,
        justSeconds: justWindowByUserDay.get(`${userKey}\u0000${date}`) ?? 0,
        excesoPendienteSeconds: excesoPendienteByUserDay.get(`${userKey}\u0000${date}`) ?? 0,
      })
      const pausas = Math.max(0, day.brutoSeconds - netBase)
      brutoSeconds += day.brutoSeconds
      netBaseSeconds += netBase
      pausasSeconds += pausas
      bacheSeconds += day.bacheSeconds
      justSeconds += day.justSeconds
      pendienteSeconds += values.pendienteSeconds
      netoSeconds += values.netoSeconds
      const point = seriesAcc.get(date)
      if (point) {
        point.brutoSeconds += day.brutoSeconds
        point.pausasSeconds += pausas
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
      picture: identity.picture,
      celula: identity.celula,
      memberId: identity.memberId,
      personId: identity.personId,
      startSeconds: averageSecondsOfDay(user.starts),
      endSeconds: averageSecondsOfDay(user.ends),
      days: user.byDate.size,
      brutoSeconds,
      netBaseSeconds,
      pausasSeconds,
      bacheSeconds,
      excesoSeconds: excesoByUser.get(userKey)?.total ?? 0,
      excesoByPeriod: periodBreakdown(excesoByUser.get(userKey)?.byPeriod),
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

    const [daily, gapStats, justSums, excessBuckets] = await Promise.all([
      listDeliveryDailyForSchema(schemaId),
      listInitiativeDailyGapStats(schemaId),
      sumActiveJustificationMinutes([`supabase:${schemaId}`], input.range),
      listGapExcessBucketsByRange(desde, hasta, [`supabase:${schemaId}`]),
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
    const personPictureById = new Map<string, string>()
    for (const member of members) {
      if (!member.personId || personNameById.has(member.personId)) continue
      personNameById.set(member.personId, member.displayName ?? member.name)
      personCelulaById.set(member.personId, member.celula ?? null)
      if (member.picture) personPictureById.set(member.personId, member.picture)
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
        picture: personId ? personPictureById.get(personId) ?? null : null,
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
    const justWindowByUserDay = new Map<string, number>()
    const justExcessByUserDayPeriod = new Map<string, number>()
    for (const row of justSums) {
      if (!row.person_id) continue
      const userKey = userKeyByPerson.get(row.person_id)
      if (!userKey) continue
      const seconds = row.minutes * 60
      dayAccFor(userAccFor(acc, userKey), row.day).justSeconds += seconds
      if (row.anchor_kind === "excess") {
        if (row.excess_period) {
          const key = `${userKey}\u0000${row.day}\u0000${row.excess_period}`
          justExcessByUserDayPeriod.set(key, (justExcessByUserDayPeriod.get(key) ?? 0) + seconds)
        }
      } else {
        const key = `${userKey}\u0000${row.day}`
        justWindowByUserDay.set(key, (justWindowByUserDay.get(key) ?? 0) + seconds)
      }
    }

    // Exceso por período (082, post-tope): el pendiente descuenta el
    // justificado de exceso CAPEADO a los segundos del bucket (misma regla del
    // overview de baches). El conjunto bache + exceso es el "bache diario".
    const excesoByUser = new Map<string, { total: number; byPeriod: Map<"morning" | "afternoon", number> }>()
    const excesoPendienteByUserDay = new Map<string, number>()
    for (const bucket of excessBuckets) {
      const personId = bucket.scopeKey.startsWith("person:") ? bucket.scopeKey.slice("person:".length) : null
      const userKey = personId ? userKeyByPerson.get(personId) : null
      if (!userKey || bucket.excessSeconds <= 0) continue
      const justExcess =
        justExcessByUserDayPeriod.get(`${userKey}\u0000${bucket.bucketDate}\u0000${bucket.period}`) ?? 0
      const pendiente = Math.max(0, bucket.excessSeconds - Math.min(bucket.excessSeconds, justExcess))
      const entry = excesoByUser.get(userKey) ?? {
        total: 0,
        byPeriod: new Map<"morning" | "afternoon", number>(),
      }
      entry.total += bucket.excessSeconds
      entry.byPeriod.set(bucket.period, (entry.byPeriod.get(bucket.period) ?? 0) + bucket.excessSeconds)
      excesoByUser.set(userKey, entry)
      const pendKey = `${userKey}\u0000${bucket.bucketDate}`
      excesoPendienteByUserDay.set(pendKey, (excesoPendienteByUserDay.get(pendKey) ?? 0) + pendiente)
    }

    // Unión real por (usuario, día) desde el AGREGADO persistido (106) — mismo
    // criterio que la vista por usuario (M6 2026-10-09: 7 h 18 sumadas vs
    // 4 h 56 efectivas), sin escanear crudos al render. Los días sin fila
    // conservan la suma de los agregados.
    const unionRows = await listUserDayTimeByScope(desde, hasta, schemaId)
    for (const row of unionRows) {
      const day = acc.get(row.user_key)?.byDate.get(row.art_date)
      if (!day) continue
      day.brutoSeconds = Number(row.effective_union_seconds ?? row.union_seconds)
      // Neto efectivo (116) sin doble conteo entre iniciativas; fila vieja o
      // planilla caen al neto crudo.
      day.netBaseSeconds = rowEffectiveSeconds(row)
    }

    const scoped = new Map(
      [...acc].filter(([userKey]) => !wantedCelula || identityOf(userKey).celula === wantedCelula),
    )

    return rollupTimes({
      source: "supabase",
      initiativeId: schemaId,
      range: input.range,
      acc: scoped,
      identityOf,
      justWindowByUserDay,
      excesoPendienteByUserDay,
      excesoByUser,
    })
  }

  const taskId = input.taskId?.trim()
  if (!taskId) return null
  const initiativeId = sheetInitiativeKey(taskId)

  const [stats, coverage, justSums, excessBuckets] = await Promise.all([
    listDoneStatsByTask(taskId),
    listSheetCoverageByTask(taskId),
    sumActiveJustificationMinutes([taskId], input.range),
    listGapExcessBucketsByRange(desde, hasta, [taskId]),
  ])

  const memberById = new Map(members.map((member) => [member.id, member]))
  const identityOf = (userKey: string): UserIdentity => {
    const member = memberById.get(userKey)
    return {
      displayName: member?.displayName ?? member?.name ?? userKey,
      celula: member?.celula ?? null,
      picture: member?.picture ?? null,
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
  const justWindowByUserDay = new Map<string, number>()
  const justExcessByUserDayPeriod = new Map<string, number>()
  for (const row of justSums) {
    const userKey = row.member_id.trim()
    if (!userKey) continue
    const seconds = row.minutes * 60
    dayAccFor(userAccFor(acc, userKey), row.day).justSeconds += seconds
    if (row.anchor_kind === "excess") {
      if (row.excess_period) {
        const key = `${userKey}\u0000${row.day}\u0000${row.excess_period}`
        justExcessByUserDayPeriod.set(key, (justExcessByUserDayPeriod.get(key) ?? 0) + seconds)
      }
    } else {
      const key = `${userKey}\u0000${row.day}`
      justWindowByUserDay.set(key, (justWindowByUserDay.get(key) ?? 0) + seconds)
    }
  }

  // Exceso por período (082) de planilla: el pendiente netea por bucket el
  // justificado de exceso (misma regla del overview de baches).
  const excesoByUser = new Map<string, { total: number; byPeriod: Map<"morning" | "afternoon", number> }>()
  const excesoPendienteByUserDay = new Map<string, number>()
  for (const bucket of excessBuckets) {
    const userKey = bucket.scopeKey.startsWith("member:")
      ? bucket.scopeKey.slice("member:".length)
      : null
    if (!userKey || bucket.excessSeconds <= 0) continue
    const justExcess =
      justExcessByUserDayPeriod.get(`${userKey}\u0000${bucket.bucketDate}\u0000${bucket.period}`) ?? 0
    const pendiente = Math.max(0, bucket.excessSeconds - Math.min(bucket.excessSeconds, justExcess))
    const entry = excesoByUser.get(userKey) ?? {
      total: 0,
      byPeriod: new Map<"morning" | "afternoon", number>(),
    }
    entry.total += bucket.excessSeconds
    entry.byPeriod.set(bucket.period, (entry.byPeriod.get(bucket.period) ?? 0) + bucket.excessSeconds)
    excesoByUser.set(userKey, entry)
    const pendKey = `${userKey}\u0000${bucket.bucketDate}`
    excesoPendienteByUserDay.set(pendKey, (excesoPendienteByUserDay.get(pendKey) ?? 0) + pendiente)
  }

  // Unión real por (miembro, día) desde el AGREGADO persistido (106) — el
  // writer único de planilla lo mantiene; sin escanear filas al render.
  const unionRows = await listUserDayTimeByScope(desde, hasta, taskId)
  for (const row of unionRows) {
    const day = acc.get(row.user_key)?.byDate.get(row.art_date)
    if (!day) continue
    day.brutoSeconds = Number(row.union_seconds)
    // Neto persistido (114) o derivado de intervals_json si la fila es vieja.
    day.netBaseSeconds = rowNetSeconds(row)
  }

  const scoped = new Map(
    [...acc].filter(([userKey]) => !wantedCelula || identityOf(userKey).celula === wantedCelula),
  )

  return rollupTimes({
    source: "sheet",
    initiativeId,
    range: input.range,
    acc: scoped,
    identityOf,
    justWindowByUserDay,
    excesoPendienteByUserDay,
    excesoByUser,
  })
}

/**
 * Vista POR USUARIO (discrimina por iniciativa): el member elegido, su
 * división de tiempos entre TODAS las iniciativas donde trabajó en el rango
 * (plataforma vía matches RPC del personId; planilla por `member_id`), más
 * totales y serie diaria combinada. Devuelve null si el member no existe.
 */
export async function getUserTimes(input: {
  memberId: string
  range: InitiativeTimesRange
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
}): Promise<UserTimesResult | null> {
  const members = input.roster ?? (await listMembersGlobalWithPerson())
  const member = members.find((entry) => entry.id === input.memberId)
  if (!member) return null
  const { desde, hasta } = input.range
  const personId = member.personId ?? null

  interface InitAcc {
    name: string
    byDate: Map<string, DayAcc>
    starts: number[]
    ends: number[]
  }
  const accs = new Map<string, InitAcc>()
  const accFor = (initiativeId: string, name: string): InitAcc => {
    const existing = accs.get(initiativeId)
    if (existing) return existing
    const created: InitAcc = { name, byDate: new Map(), starts: [], ends: [] }
    accs.set(initiativeId, created)
    return created
  }
  const dayOf = (acc: InitAcc, date: string): DayAcc => {
    const existing = acc.byDate.get(date)
    if (existing) return existing
    const created: DayAcc = { brutoSeconds: 0, netBaseSeconds: null, bacheSeconds: 0, justSeconds: 0 }
    acc.byDate.set(date, created)
    return created
  }

  // Justificados del usuario: anclas person (plataforma) y member (planilla).
  const justRows = await sumActiveJustificationMinutesByAnchor({
    desde,
    hasta,
    personId,
    memberId: input.memberId,
  })

  // Intervalos crudos por (iniciativa, día) — insumo de la UNIÓN de tiempos:
  // el bruto efectivo del usuario no puede pisar minutos de dos iniciativas.
  const intervalsByInitDay = new Map<string, Map<string, SecondsInterval[]>>()
  const addInterval = (initiativeId: string, date: string, interval: SecondsInterval): void => {
    const perDay = intervalsByInitDay.get(initiativeId) ?? new Map<string, SecondsInterval[]>()
    const list = perDay.get(date) ?? []
    list.push(interval)
    perDay.set(date, list)
    intervalsByInitDay.set(initiativeId, perDay)
  }

  // Exceso (082) y justificado SPLIT (ventanas vs exceso) del usuario: base
  // del neto canónico (bache + exceso, misma matemática de /members/baches).
  const excessBucketsAll = await listGapExcessBucketsByRange(desde, hasta)
  const justWindowByInitDay = new Map<string, number>()
  const justExcessByInitDayPeriod = new Map<string, number>()
  const excesoByInit = new Map<string, { total: number; byPeriod: Map<"morning" | "afternoon", number> }>()
  const excesoPendienteByInitDay = new Map<string, number>()
  const applyBucket = (initiativeId: string, bucket: GapExcessBucket): void => {
    if (bucket.excessSeconds <= 0) return
    const justExcess =
      justExcessByInitDayPeriod.get(`${initiativeId}\u0000${bucket.bucketDate}\u0000${bucket.period}`) ?? 0
    const pendiente = Math.max(0, bucket.excessSeconds - Math.min(bucket.excessSeconds, justExcess))
    const entry = excesoByInit.get(initiativeId) ?? {
      total: 0,
      byPeriod: new Map<"morning" | "afternoon", number>(),
    }
    entry.total += bucket.excessSeconds
    entry.byPeriod.set(bucket.period, (entry.byPeriod.get(bucket.period) ?? 0) + bucket.excessSeconds)
    excesoByInit.set(initiativeId, entry)
    const pendKey = `${initiativeId}\u0000${bucket.bucketDate}`
    excesoPendienteByInitDay.set(pendKey, (excesoPendienteByInitDay.get(pendKey) ?? 0) + pendiente)
  }

  // --- Plataforma (por personId vía matches RPC) ---
  if (personId) {
    const allDaily = await listDeliveryDailyByRange(desde, hasta)
    const usernames = [...new Set(allDaily.map((row) => row.rpc_username))]
    const matches: Map<string, RpcMatch> =
      usernames.length > 0
        ? await preloadRpcMatches(usernames.map((rpcUsername) => ({ rpcUsername, rpcFullName: null })))
        : new Map()
    const userUsernames = new Set(
      usernames.filter((username) => {
        const match = matches.get(username.trim().toLowerCase())
        return match && match.status === "matched" && match.personId === personId
      }),
    )
    if (userUsernames.size > 0) {
      const userDaily = allDaily.filter((row) => userUsernames.has(row.rpc_username))
      const gapRows = (await listInitiativeDailyGapStatsByRange(desde, hasta)).filter((row) =>
        userUsernames.has(row.rpc_username),
      )
      for (const row of userDaily) {
        const acc = accFor(row.schema_id, row.initiative_name ?? row.schema_id)
        const day = dayOf(acc, row.art_date)
        day.brutoSeconds += Number(row.sum_valid_duration)
        const start = artSecondsOfIsoUtc(row.first_start_at)
        if (start !== null) acc.starts.push(start)
        const end = artSecondsOfIsoUtc(row.last_submitted_at)
        if (end !== null) acc.ends.push(end)
      }
      for (const row of gapRows) {
        dayOf(accFor(row.schema_id, row.schema_id), row.art_date).bacheSeconds += Number(row.bache_seconds)
      }
      for (const row of justRows) {
        if (!row.task_id.startsWith("supabase:")) continue
        const schemaId = row.task_id.slice("supabase:".length)
        const acc = accFor(schemaId, schemaId)
        const seconds = row.minutes * 60
        dayOf(acc, row.day).justSeconds += seconds
        if (row.anchor_kind === "excess") {
          if (row.excess_period) {
            const key = `${schemaId}\u0000${row.day}\u0000${row.excess_period}`
            justExcessByInitDayPeriod.set(key, (justExcessByInitDayPeriod.get(key) ?? 0) + seconds)
          }
        } else {
          const key = `${schemaId}\u0000${row.day}`
          justWindowByInitDay.set(key, (justWindowByInitDay.get(key) ?? 0) + seconds)
        }
      }
      for (const bucket of excessBucketsAll) {
        if (!bucket.scopeKey.startsWith("person:")) continue
        if (bucket.scopeKey.slice("person:".length) !== personId) continue
        if (!bucket.taskId.startsWith("supabase:")) continue
        applyBucket(bucket.taskId.slice("supabase:".length), bucket)
      }

      // Uniones persistidas del usuario (106): los tramos fusionados del día
      // alimentan la unión/solapado SIN escanear crudos.
      const unionRows = await listUserDayTimeForUser(desde, hasta, "supabase", [...userUsernames])
      for (const row of unionRows) {
        for (const interval of parseDayIntervals(row.intervals_json)) {
          addInterval(row.scope_id, row.art_date, interval)
        }
      }
    }
  }

  // --- Planilla (por member_id) ---
  const [doneStats, coverage, tasks] = await Promise.all([
    listDoneStatsByMemberRange(input.memberId, desde, hasta),
    listSheetCoverageByMemberRange(input.memberId, desde, hasta),
    getAllTasks(),
  ])
  const titleById = new Map(tasks.map((task) => [task.id, task.title]))
  for (const row of doneStats) {
    const acc = accFor(row.task_id, titleById.get(row.task_id) ?? row.task_id)
    const day = dayOf(acc, row.date)
    if (row.avg_elapsed_seconds !== null && row.rows_with_elapsed > 0) {
      day.brutoSeconds += Math.round(row.avg_elapsed_seconds * row.rows_with_elapsed)
    }
    day.bacheSeconds += Number(row.total_gap_seconds ?? 0)
  }
  for (const row of coverage) {
    const acc = accFor(row.task_id, titleById.get(row.task_id) ?? row.task_id)
    const start = sheetWallSecondsOfDay(row.coverage_start)
    if (start !== null) acc.starts.push(start)
    const end = sheetWallSecondsOfDay(row.coverage_end)
    if (end !== null) acc.ends.push(end)
  }
  for (const row of justRows) {
    if (row.task_id.startsWith("supabase:")) continue
    const acc = accFor(row.task_id, titleById.get(row.task_id) ?? row.task_id)
    const seconds = row.minutes * 60
    dayOf(acc, row.day).justSeconds += seconds
    if (row.anchor_kind === "excess") {
      if (row.excess_period) {
        const key = `${row.task_id}\u0000${row.day}\u0000${row.excess_period}`
        justExcessByInitDayPeriod.set(key, (justExcessByInitDayPeriod.get(key) ?? 0) + seconds)
      }
    } else {
      const key = `${row.task_id}\u0000${row.day}`
      justWindowByInitDay.set(key, (justWindowByInitDay.get(key) ?? 0) + seconds)
    }
  }
  for (const bucket of excessBucketsAll) {
    if (!bucket.scopeKey.startsWith("member:")) continue
    if (bucket.scopeKey.slice("member:".length) !== input.memberId) continue
    if (bucket.taskId.startsWith("supabase:")) continue
    applyBucket(bucket.taskId, bucket)
  }

  // Uniones persistidas de planilla del miembro (106): los tramos fusionados
  // del agregado alimentan la unión/solapado — nada de crudos al render.
  const sheetUnionRows = await listUserDayTimeForUser(desde, hasta, "sheet", [input.memberId])
  for (const row of sheetUnionRows) {
    for (const interval of parseDayIntervals(row.intervals_json)) {
      addInterval(row.scope_id, row.art_date, interval)
    }
  }

  // `initiative_name` del agregado puede faltar si la iniciativa no está
  // catalogada: el fallback es el schemaId (queda claro que es plataforma).
  const dates = eachDateInRange(desde, hasta)
  const seriesAcc = new Map<string, InitiativeTimesDayPoint>()
  for (const date of dates) {
    seriesAcc.set(date, {
      date,
      brutoSeconds: 0,
      pausasSeconds: 0,
      bacheSeconds: 0,
      justSeconds: 0,
      pendienteSeconds: 0,
      netoSeconds: 0,
    })
  }

  // --- Unión de tiempos ("que no se pisen") ---
  // Por (iniciativa, día) el bruto de la fila pasa a ser la UNIÓN de sus
  // intervalos propios; el día y el total del usuario usan la unión de TODAS
  // las iniciativas (los minutos compartidos cuentan UNA vez). Los días sin
  // intervalos crudos conservan la suma de los agregados.
  const intervalsByDate = new Map<string, SecondsInterval[]>()
  for (const perDay of intervalsByInitDay.values()) {
    for (const [date, list] of perDay) {
      const existing = intervalsByDate.get(date)
      if (existing) existing.push(...list)
      else intervalsByDate.set(date, [...list])
    }
  }
  for (const [initiativeId, perDay] of intervalsByInitDay) {
    const acc = accs.get(initiativeId)
    if (!acc) continue
    for (const [date, list] of perDay) {
      const day = acc.byDate.get(date)
      if (!day) continue
      day.brutoSeconds = unionIntervalSeconds(list)
    }
  }
  const unionSecondsByDate = new Map<string, number>()
  for (const [date, list] of intervalsByDate) unionSecondsByDate.set(date, unionIntervalSeconds(list))
  const solapadoByInit = new Map<string, number>()
  for (const [initiativeId, perDay] of intervalsByInitDay) {
    let solapado = 0
    for (const [date, list] of perDay) {
      let others: SecondsInterval[] = []
      for (const [otherId, otherPerDay] of intervalsByInitDay) {
        if (otherId === initiativeId) continue
        const otherList = otherPerDay.get(date)
        if (otherList && otherList.length > 0) others = others.concat(otherList)
      }
      if (others.length > 0) solapado += overlapIntervalSeconds(list, others)
    }
    solapadoByInit.set(initiativeId, solapado)
  }

  const rows: UserTimesInitiativeRow[] = []
  const timeRows: Array<{
    brutoSeconds: number
    bacheSeconds: number
    justSeconds: number
    excesoSeconds: number
    excesoPendienteSeconds: number
  }> = []
  for (const [initiativeId, acc] of accs) {
    let brutoSeconds = 0
    let bacheSeconds = 0
    let justSeconds = 0
    let pendienteSeconds = 0
    let netoSeconds = 0
    let excesoPendienteTotal = 0
    for (const [date, day] of acc.byDate) {
      const excesoPendiente = excesoPendienteByInitDay.get(`${initiativeId}\u0000${date}`) ?? 0
      excesoPendienteTotal += excesoPendiente
      const values = computeUserTimeValues({
        brutoSeconds: day.brutoSeconds,
        bacheSeconds: day.bacheSeconds,
        justSeconds: justWindowByInitDay.get(`${initiativeId}\u0000${date}`) ?? 0,
        excesoPendienteSeconds: excesoPendiente,
      })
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
    const source: InitiativeTimesSource = initiativeId.startsWith("supabase:")
      ? "supabase"
      : titleById.has(initiativeId)
        ? "sheet"
        : "supabase"
    rows.push({
      initiativeId,
      name: acc.name,
      source,
      startSeconds: averageSecondsOfDay(acc.starts),
      endSeconds: averageSecondsOfDay(acc.ends),
      days: acc.byDate.size,
      brutoSeconds,
      solapadoSeconds: solapadoByInit.get(initiativeId) ?? 0,
      bacheSeconds,
      excesoSeconds: excesoByInit.get(initiativeId)?.total ?? 0,
      excesoByPeriod: periodBreakdown(excesoByInit.get(initiativeId)?.byPeriod),
      justSeconds,
      pendienteSeconds,
      netoSeconds,
    })
    timeRows.push({
      brutoSeconds,
      bacheSeconds,
      justSeconds,
      excesoSeconds: excesoByInit.get(initiativeId)?.total ?? 0,
      excesoPendienteSeconds: excesoPendienteTotal,
    })
  }

  rows.sort((a, b) => b.netoSeconds - a.netoSeconds || a.name.localeCompare(b.name, "es"))

  let brutoSumSeconds = 0
  for (const row of rows) brutoSumSeconds += row.brutoSeconds
  const totalsBase = computeInitiativeTimeTotals(timeRows)
  let unionTotalSeconds = 0
  for (const date of dates) {
    const dayUnion = unionSecondsByDate.get(date)
    if (dayUnion !== undefined) {
      unionTotalSeconds += dayUnion
      continue
    }
    let fallback = 0
    for (const acc of accs.values()) fallback += acc.byDate.get(date)?.brutoSeconds ?? 0
    unionTotalSeconds += fallback
  }
  const totals: InitiativeTimeTotals = {
    brutoSeconds: unionTotalSeconds,
    // La vista por usuario todavía no separa pausas (sigue con intervalos
    // crudos): 0 explícito, no un valor inventado.
    pausasSeconds: 0,
    bacheSeconds: totalsBase.bacheSeconds,
    justSeconds: totalsBase.justSeconds,
    excesoSeconds: totalsBase.excesoSeconds,
    pendienteSeconds: totalsBase.pendienteSeconds,
    netoSeconds: Math.max(0, unionTotalSeconds - totalsBase.pendienteSeconds),
  }

  return {
    memberId: input.memberId,
    displayName: member.displayName ?? member.name,
    celula: member.celula ?? null,
    personId,
    range: input.range,
    rows,
    totals,
    brutoSumSeconds,
    overlapSeconds: Math.max(0, brutoSumSeconds - unionTotalSeconds),
    series: dates.map((date) => seriesAcc.get(date)!),
  }
}
