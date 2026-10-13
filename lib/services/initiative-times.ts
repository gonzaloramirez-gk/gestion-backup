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
import {
  sumActiveJustificationMinutes,
  sumActiveJustificationMinutesByAnchor,
} from "@/lib/db/repos/gap-justifications"
import {
  listDeliveryActorUsernames,
  listDeliveriesByRangeAndSchema,
  listDeliveriesByRangeForUsernames,
  listDeliveryDailyByRange,
  listDeliveryDailyForSchema,
  listDeliveryHourlyByRange,
  listInitiativeDailyGapStats,
  listInitiativeDailyGapStatsByRange,
} from "@/lib/db/repos/initiatives"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { type RpcMatch } from "@/lib/db/repos/rpc-links"
import {
  listDoneStatsByMemberRange,
  listDoneStatsByTask,
  listSheetCoverageByMemberRange,
  listSheetCoverageByTask,
  listSheetRowIntervalsByMemberRange,
  listSheetRowIntervalsByTaskRange,
} from "@/lib/db/repos/task-sheets"
import { deliveryMsOf } from "@/lib/domain/delivery-daily"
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
import {
  dedupeDeliveries,
  normalizeDeliveryUsername,
  parseSheetTimestampMs,
  sheetInitiativeKey,
  toInterval,
} from "@/lib/domain/seguimiento"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { getAllTasks } from "@/lib/services/tasks"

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

/**
 * Desglose horario (segundos por hora ART del INICIO, 24 índices) — insumo del
 * comparativo "% de trabajo por hora". Ya recortado por célula.
 */
export type InitiativeHourlyBreakdown = {
  /** Segundos por hora del total visible (iniciativa / usuario). */
  total: number[]
  /** Segundos por hora por usuario (`userKey`). */
  byUser: Record<string, number[]>
  /** Segundos por hora por célula (usuarios sin célula se omiten). */
  byCelula: Record<string, number[]>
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
  hourly: InitiativeHourlyBreakdown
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

function zeroHours(): number[] {
  return new Array<number>(24).fill(0)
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
 * Plegado final: filas por usuario + totales + serie diaria + desglose horario,
 * todo consistente (mismos clamps por usuario-día). El `acc` y el
 * `hourlyByUser` ya vienen recortados por célula.
 */
function rollupTimes(input: {
  source: InitiativeTimesSource
  initiativeId: string
  range: InitiativeTimesRange
  acc: Map<string, UserAcc>
  hourlyByUser: Map<string, number[]>
  identityOf: (userKey: string) => UserIdentity
}): InitiativeTimesResult {
  const { source, initiativeId, range, acc, hourlyByUser, identityOf } = input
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

  const hourlyTotal = zeroHours()
  const hourlyByCelula: Record<string, number[]> = {}
  const hourlyByUserOut: Record<string, number[]> = {}
  for (const [userKey, hours] of hourlyByUser) {
    hourlyByUserOut[userKey] = hours
    for (let hour = 0; hour < 24; hour += 1) hourlyTotal[hour] += hours[hour] ?? 0
    const celula = identityOf(userKey).celula
    if (!celula) continue
    const celulaHours = hourlyByCelula[celula] ?? zeroHours()
    for (let hour = 0; hour < 24; hour += 1) celulaHours[hour] += hours[hour] ?? 0
    hourlyByCelula[celula] = celulaHours
  }

  return {
    source,
    initiativeId,
    range,
    users: sortTimeRows(users),
    totals: computeInitiativeTimeTotals(users),
    series: dates.map((date) => seriesAcc.get(date)!),
    hourly: { total: hourlyTotal, byUser: hourlyByUserOut, byCelula: hourlyByCelula },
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

    const [daily, gapStats, justSums, hourlyRows] = await Promise.all([
      listDeliveryDailyForSchema(schemaId),
      listInitiativeDailyGapStats(schemaId),
      sumActiveJustificationMinutes([`supabase:${schemaId}`], input.range),
      listDeliveryHourlyByRange(desde, hasta, schemaId),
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

    // Unión real por (usuario, día) — MISMO criterio que la vista por usuario
    // (el bruto no puede pisar minutos): M6 2026-10-09 sumaba 7 h 18 (Σ
    // duraciones) y su unión son 4 h 56. Los días sin crudos conservan la
    // suma de los agregados.
    const rawDeliveries = await listDeliveriesByRangeAndSchema(desde, hasta, schemaId)
    const byUserDay = new Map<string, typeof rawDeliveries>()
    for (const row of rawDeliveries) {
      const key = `${row.rpc_username}\u0000${row.art_date}`
      const group = byUserDay.get(key)
      if (group) group.push(row)
      else byUserDay.set(key, [row])
    }
    for (const group of byUserDay.values()) {
      const userKey = group[0].rpc_username
      const date = group[0].art_date
      const day = acc.get(userKey)?.byDate.get(date)
      if (!day) continue
      const ordered = [...group].sort((a, b) => deliveryMsOf(a.submitted_at) - deliveryMsOf(b.submitted_at))
      const intervals: SecondsInterval[] = []
      for (const winner of dedupeDeliveries(ordered)) {
        const interval = toInterval(winner.submitted_at, winner.duration_seconds)
        if (interval !== null) intervals.push(interval)
      }
      day.brutoSeconds = unionIntervalSeconds(intervals)
    }

    const scoped = new Map(
      [...acc].filter(([userKey]) => !wantedCelula || identityOf(userKey).celula === wantedCelula),
    )
    const scopedKeys = new Set(scoped.keys())
    const hourlyByUser = new Map<string, number[]>()
    for (const row of hourlyRows) {
      if (!scopedKeys.has(row.rpc_username)) continue
      const hours = hourlyByUser.get(row.rpc_username) ?? zeroHours()
      hours[row.hour] = (hours[row.hour] ?? 0) + Number(row.seconds)
      hourlyByUser.set(row.rpc_username, hours)
    }

    return rollupTimes({
      source: "supabase",
      initiativeId: schemaId,
      range: input.range,
      acc: scoped,
      hourlyByUser,
      identityOf,
    })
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
  const hourlyByUser = new Map<string, number[]>()
  // Hora de la primera fila (coverage_start) por (miembro, fecha) para atribuir
  // el bruto del día a su hora — misma convención de atribución por INICIO.
  const coverageHourByKey = new Map<string, number>()
  for (const row of coverage) {
    if (!inRange(row.date)) continue
    const seconds = sheetWallSecondsOfDay(row.coverage_start)
    if (seconds === null) continue
    coverageHourByKey.set(`${row.member_id}\u0000${row.date}`, Math.min(23, Math.floor(seconds / 3600)))
  }
  for (const row of stats) {
    if (!inRange(row.date)) continue
    const day = dayAccFor(userAccFor(acc, row.member_id), row.date)
    let dayBruto = 0
    if (row.avg_elapsed_seconds !== null && row.rows_with_elapsed > 0) {
      dayBruto = Math.round(row.avg_elapsed_seconds * row.rows_with_elapsed)
    }
    day.brutoSeconds += dayBruto
    day.bacheSeconds += Number(row.total_gap_seconds ?? 0)
    const hour = coverageHourByKey.get(`${row.member_id}\u0000${row.date}`)
    if (hour !== undefined && dayBruto > 0) {
      const hours = hourlyByUser.get(row.member_id) ?? zeroHours()
      hours[hour] += dayBruto
      hourlyByUser.set(row.member_id, hours)
    }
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

  // Unión real por (miembro, día) de los tramos de la planilla (mismo criterio
  // que la vista por usuario): las filas solapadas cuentan UNA vez.
  const taskIntervals = await listSheetRowIntervalsByTaskRange(taskId, desde, hasta)
  const intervalsByMemberDay = new Map<string, SecondsInterval[]>()
  for (const row of taskIntervals) {
    const startMs = parseSheetTimestampMs(row.timestamp_start)
    if (startMs === null) continue
    const endFromStamp = parseSheetTimestampMs(row.timestamp_end)
    const endMs =
      endFromStamp !== null && endFromStamp > startMs
        ? endFromStamp
        : row.elapsed_seconds !== null && row.elapsed_seconds > 0
          ? startMs + row.elapsed_seconds * 1000
          : null
    if (endMs === null) continue
    const key = `${row.member_id}\u0000${row.date}`
    const list = intervalsByMemberDay.get(key) ?? []
    list.push({ startMs, endMs })
    intervalsByMemberDay.set(key, list)
  }
  for (const [key, list] of intervalsByMemberDay) {
    const [memberId, date] = key.split("\u0000")
    const day = acc.get(memberId)?.byDate.get(date)
    if (!day) continue
    day.brutoSeconds = unionIntervalSeconds(list)
  }

  const scoped = new Map(
    [...acc].filter(([userKey]) => !wantedCelula || identityOf(userKey).celula === wantedCelula),
  )
  const scopedKeys = new Set(scoped.keys())
  const scopedHourly = new Map([...hourlyByUser].filter(([userKey]) => scopedKeys.has(userKey)))

  return rollupTimes({
    source: "sheet",
    initiativeId,
    range: input.range,
    acc: scoped,
    hourlyByUser: scopedHourly,
    identityOf,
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
    const created: DayAcc = { brutoSeconds: 0, bacheSeconds: 0, justSeconds: 0 }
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
        dayOf(acc, row.day).justSeconds += row.minutes * 60
      }

      // Intervalos crudos: el agregado guarda la clave normalizada, así que
      // primero se resuelven las variantes RAW del rango (actores) y después
      // las entregas van por la index (rpc_username, art_date) → ganadoras por
      // tarea → spans válidos por (schema, día).
      const actorRows = await listDeliveryActorUsernames(desde, hasta)
      const rawNames = actorRows
        .filter((actor) => userUsernames.has(normalizeDeliveryUsername(actor.rpcUsername)))
        .map((actor) => actor.rpcUsername)
      const rawDeliveries = await listDeliveriesByRangeForUsernames(desde, hasta, rawNames)
      const bySchemaDay = new Map<string, typeof rawDeliveries>()
      for (const row of rawDeliveries) {
        const key = `${row.schema_id}\u0000${row.art_date}`
        const group = bySchemaDay.get(key)
        if (group) group.push(row)
        else bySchemaDay.set(key, [row])
      }
      for (const group of bySchemaDay.values()) {
        const ordered = [...group].sort((a, b) => deliveryMsOf(a.submitted_at) - deliveryMsOf(b.submitted_at))
        for (const winner of dedupeDeliveries(ordered)) {
          const interval = toInterval(winner.submitted_at, winner.duration_seconds)
          if (interval === null) continue
          addInterval(winner.schema_id, winner.art_date, interval)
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
    dayOf(acc, row.day).justSeconds += row.minutes * 60
  }

  // Intervalos crudos de planilla: cada fila con timestamp es un tramo de
  // trabajo (end = timestamp_end ?? start + elapsed) que entra a la unión.
  const sheetRows = await listSheetRowIntervalsByMemberRange(input.memberId, desde, hasta)
  for (const row of sheetRows) {
    const startMs = parseSheetTimestampMs(row.timestamp_start)
    if (startMs === null) continue
    const endFromStamp = parseSheetTimestampMs(row.timestamp_end)
    const endMs =
      endFromStamp !== null && endFromStamp > startMs
        ? endFromStamp
        : row.elapsed_seconds !== null && row.elapsed_seconds > 0
          ? startMs + row.elapsed_seconds * 1000
          : null
    if (endMs === null) continue
    addInterval(row.task_id, row.date, { startMs, endMs })
  }

  // `initiative_name` del agregado puede faltar si la iniciativa no está
  // catalogada: el fallback es el schemaId (queda claro que es plataforma).
  const dates = eachDateInRange(desde, hasta)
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
  const timeRows: Array<{ brutoSeconds: number; bacheSeconds: number; justSeconds: number }> = []
  for (const [initiativeId, acc] of accs) {
    let brutoSeconds = 0
    let bacheSeconds = 0
    let justSeconds = 0
    let pendienteSeconds = 0
    let netoSeconds = 0
    for (const [date, day] of acc.byDate) {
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
      justSeconds,
      pendienteSeconds,
      netoSeconds,
    })
    timeRows.push({ brutoSeconds, bacheSeconds, justSeconds })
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
    bacheSeconds: totalsBase.bacheSeconds,
    justSeconds: totalsBase.justSeconds,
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
