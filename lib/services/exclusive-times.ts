/**
 * Servicio del contrato de TIEMPOS EXCLUSIVOS (IRM Matcheador) —
 * `GET /api/analytics/daily` (ver `odd/tasks/tiempos-exclusivos.md` y
 * `docs/api-analytics-daily.md`).
 *
 * Lee SOLO agregados persistidos (una pasada por fuente, cero escaneo de
 * crudos):
 * - 106 `initiative_user_time_days` (tramos fusionados por día/iniciativa/usuario),
 * - 084 `initiative_daily_gap_stats` + `task_daily_stats` (bache por usuario/día/iniciativa),
 * - justificados activos por ancla (ventana/exceso) y buckets de exceso (082),
 * - roster + matches RPC para identidad canónica.
 *
 * Identidad canónica: plataforma resuelve por match RPC → `person:<personId>`
 * (consolida aliases); planilla por `member_id` → persona si la tiene. Cuentas
 * sin match quedan como `user:<username>` con motivo `identidad_sin_resolver`.
 *
 * IMPORTANTE (alcance de filtros): la atribución exclusiva se calcula SIEMPRE
 * sobre la línea de tiempo COMPLETA del usuario/día (todas sus iniciativas);
 * los filtros solo recortan qué filas/usuarios se devuelven. Un solape ambiguo
 * no puede "desaparecer" porque un filtro esconda a la otra iniciativa.
 */
import { createHash } from "node:crypto"

import { todayISO } from "@/lib/domain/date"
import {
  attributeExclusiveSegments,
  computeExcessRow,
  computeExclusiveDiscounts,
  mergeDaySegments,
  summarizeExclusiveUserDay,
  exclusiveQualityState,
  EXCLUSIVE_VERSION_CALCULO,
  EXCLUSIVE_VERSION_CONTRATO,
  EXCLUSIVE_ZONA_HORARIA,
  MOTIVO_IDENTIDAD_SIN_RESOLVER,
  type DaySegment,
  type ExclusiveEstadoCalidad,
  type ExclusivePeriod,
} from "@/lib/domain/exclusive-times"
import { parseDayIntervals, rowNetIntervalsJson } from "@/lib/domain/user-day-time"
import { listGapExcessBucketsByRange } from "@/lib/db/repos/gap-excess-buckets-switch"
import { sumActiveJustificationMinutesInRange } from "@/lib/db/repos/gap-justifications-switch"
import { listInitiativeDailyGapStatsByRange } from "@/lib/db/repos/initiatives-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { listDoneStatsInRange } from "@/lib/db/repos/task-sheets-switch"
import { listUserDayTimeInRange } from "@/lib/db/repos/user-day-time-switch"
import { preloadRpcMatches } from "@/lib/services/seguimiento"

export type ExclusiveDailyFilters = {
  /** memberId del roster. */
  usuario: string | null
  celula: string | null
  iniciativa: { source: "supabase" | "sheet"; id: string } | null
}

export type ExclusiveDailyRow = {
  fecha: string
  personId: string | null
  memberId: string | null
  usuarioKey: string
  celula: string | null
  /** Formato del contrato: `plataforma:<schema_id>` | `planilla:<taskId>`. */
  iniciativaId: string
  /** El id crudo de origen (schema_id | taskId). */
  iniciativaOrigenId: string
  fuente: "plataforma" | "planilla"
  /** Unión de los tramos REGISTRADOS de esa iniciativa (sin doble conteo interno). */
  registradoSegundos: number
  /** Segundos ATRIBUIDOS EN EXCLUSIVA a esa iniciativa. */
  atribuidoSegundos: number
  tiempoConfirmadoSegundos: number
  /** v1 no estima NUNCA (contrato: "No fabricar precisión retrospectiva"). */
  tiempoEstimadoSegundos: number
  bacheSegundos: number
  excesoSegundos: number
  justificadoSegundos: number
  pendienteCalculadoSegundos: number
  pendienteAplicadoSegundos: number
  /** Diagnóstico: pendiente que no entra por el tope del tiempo atribuido. */
  excesoNoAplicadoSegundos: number
  netoSegundos: number
  estadoCalidad: ExclusiveEstadoCalidad
  motivosCalidad: string[]
}

export type ExclusiveDailyUserDay = {
  fecha: string
  personId: string | null
  memberId: string | null
  usuarioKey: string
  celula: string | null
  tiempoAtribuidoSegundos: number
  tiempoSinAtribuirSegundos: number
  pendienteCalculadoSegundos: number
  pendienteAplicadoSegundos: number
  netoSegundos: number
  estadoCalidad: ExclusiveEstadoCalidad
  motivosCalidad: string[]
}

export type ExclusiveDailyResult = {
  versionContrato: string
  versionCalculo: string
  zonaHoraria: string
  rango: { desde: string; hasta: string }
  snapshotId: string
  calculadoEn: string
  /** Watermark real: máximo `computed_at` de los agregados leídos (null sin datos). */
  datosHasta: string | null
  /** `parcial` mientras el rango incluya hoy (el día sigue en curso). */
  estadoActualizacion: "completo" | "parcial"
  filas: ExclusiveDailyRow[]
  usuariosDia: ExclusiveDailyUserDay[]
}

type CanonicalInfo = {
  personId: string | null
  memberId: string | null
  celula: string | null
  firstUsername: string | null
  firstMemberId: string | null
  identidadSinResolver: boolean
}

const PERIODS: ExclusivePeriod[] = ["morning", "afternoon"]

/** `plataforma:<schema>` | `planilla:<task>`. */
function initiativeKey(source: "sheet" | "supabase", scopeId: string): string {
  return source === "supabase" ? `plataforma:${scopeId}` : `planilla:${scopeId}`
}

/** Clave interna compuesta para los mapas del día. */
function dayKey(userKey: string, date: string, initiativeId: string): string {
  return `${userKey}\u0000${date}\u0000${initiativeId}`
}

export async function getExclusiveDailyTimes(input: {
  range: { desde: string; hasta: string }
  filters?: Partial<ExclusiveDailyFilters>
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
}): Promise<ExclusiveDailyResult> {
  const { desde, hasta } = input.range
  const filters: ExclusiveDailyFilters = {
    usuario: input.filters?.usuario?.trim() || null,
    celula: input.filters?.celula?.trim() || null,
    iniciativa: input.filters?.iniciativa ?? null,
  }

  const [userDayRows, platformGapRows, sheetStats, justRows, bucketRows, members] = await Promise.all([
    listUserDayTimeInRange(desde, hasta),
    listInitiativeDailyGapStatsByRange(desde, hasta),
    listDoneStatsInRange(desde, hasta),
    sumActiveJustificationMinutesInRange(desde, hasta),
    listGapExcessBucketsByRange(desde, hasta),
    input.roster ?? listMembersGlobalWithPerson(),
  ])

  // --- Identidad canónica -------------------------------------------------
  const memberById = new Map(members.map((member) => [member.id, member]))
  const memberByPersonId = new Map<string, (typeof members)[number]>()
  for (const member of members) {
    if (!member.personId || memberByPersonId.has(member.personId)) continue
    memberByPersonId.set(member.personId, member)
  }

  const platformUsernames = [...new Set(userDayRows.filter((row) => row.source === "supabase").map((row) => row.user_key))]
  const matches =
    platformUsernames.length > 0
      ? await preloadRpcMatches(platformUsernames.map((rpcUsername) => ({ rpcUsername, rpcFullName: null })))
      : new Map()

  const personIdOfUsername = (username: string): string | null => {
    const match = matches.get(username.trim().toLowerCase())
    return match && match.status === "matched" ? match.personId : null
  }

  const canonicalKeyByUsername = new Map<string, string>()
  const canonicalKeyByMemberId = new Map<string, string>()
  const canonicalInfo = new Map<string, CanonicalInfo>()
  const infoFor = (key: string): CanonicalInfo => {
    const existing = canonicalInfo.get(key)
    if (existing) return existing
    const created: CanonicalInfo = {
      personId: null,
      memberId: null,
      celula: null,
      firstUsername: null,
      firstMemberId: null,
      identidadSinResolver: false,
    }
    canonicalInfo.set(key, created)
    return created
  }

  for (const username of platformUsernames) {
    const personId = personIdOfUsername(username)
    const key = personId ? `person:${personId}` : `user:${username}`
    canonicalKeyByUsername.set(username, key)
    const info = infoFor(key)
    if (personId) {
      info.personId = personId
      const member = memberByPersonId.get(personId)
      if (member) {
        info.memberId = member.id
        info.celula = member.celula ?? null
      }
    } else {
      info.identidadSinResolver = true
    }
    if (!info.firstUsername) info.firstUsername = username
  }
  for (const row of userDayRows) {
    if (row.source !== "sheet") continue
    const memberId = row.user_key
    if (canonicalKeyByMemberId.has(memberId)) continue
    const member = memberById.get(memberId)
    const personId = member?.personId ?? null
    const key = personId ? `person:${personId}` : `member:${memberId}`
    canonicalKeyByMemberId.set(memberId, key)
    const info = infoFor(key)
    if (personId) info.personId = personId
    info.memberId = memberId
    if (!info.firstMemberId) info.firstMemberId = memberId
    if (member?.celula) info.celula = member.celula
  }

  // --- Tramos por (usuario canónico, día, iniciativa) ---------------------
  const segmentsByUserDay = new Map<string, Map<string, Map<string, DaySegment[]>>>()
  for (const row of userDayRows) {
    const key =
      row.source === "supabase" ? canonicalKeyByUsername.get(row.user_key) : canonicalKeyByMemberId.get(row.user_key)
    if (!key) continue
    const initiative = initiativeKey(row.source, row.scope_id)
    const perDay = segmentsByUserDay.get(key) ?? new Map<string, Map<string, DaySegment[]>>()
    const perInitiative = perDay.get(row.art_date) ?? new Map<string, DaySegment[]>()
    const segments = perInitiative.get(initiative) ?? []
    // Tramos NETOS (migración 114): el tiempo exclusivo tampoco debe contar
    // almuerzo/breaks. `net_intervals_json` cae a `intervals_json` en filas viejas.
    for (const interval of parseDayIntervals(rowNetIntervalsJson(row))) {
      segments.push({ start: interval.startMs / 1000, end: interval.endMs / 1000 })
    }
    perInitiative.set(initiative, segments)
    perDay.set(row.art_date, perInitiative)
    segmentsByUserDay.set(key, perDay)
  }

  // --- Bache por (usuario, día, iniciativa) -------------------------------
  const bacheByRow = new Map<string, number>()
  for (const gap of platformGapRows) {
    const key = canonicalKeyByUsername.get(gap.rpc_username)
    if (!key) continue
    const mapKey = dayKey(key, gap.art_date, initiativeKey("supabase", gap.schema_id))
    bacheByRow.set(mapKey, (bacheByRow.get(mapKey) ?? 0) + Number(gap.bache_seconds ?? 0))
  }
  for (const stat of sheetStats) {
    const key = canonicalKeyByMemberId.get(stat.member_id) ?? `member:${stat.member_id}`
    const mapKey = dayKey(key, stat.date, initiativeKey("sheet", stat.task_id))
    bacheByRow.set(mapKey, (bacheByRow.get(mapKey) ?? 0) + Number(stat.total_gap_seconds ?? 0))
  }

  // --- Justificados por ancla (ventanas vs exceso) ------------------------
  const justWindowByRow = new Map<string, number>()
  const justExcessPeriodByRow = new Map<string, number>()
  const justExcessTotalByRow = new Map<string, number>()
  for (const just of justRows) {
    const initiative = just.task_id.startsWith("supabase:")
      ? initiativeKey("supabase", just.task_id.slice("supabase:".length))
      : initiativeKey("sheet", just.task_id)
    const memberId = just.member_id?.trim()
    const key = just.person_id
      ? `person:${just.person_id}`
      : memberId
        ? canonicalKeyByMemberId.get(memberId) ?? `member:${memberId}`
        : null
    if (!key) continue
    const seconds = Number(just.minutes ?? 0) * 60
    const mapKey = dayKey(key, just.day, initiative)
    if (just.anchor_kind === "excess") {
      justExcessTotalByRow.set(mapKey, (justExcessTotalByRow.get(mapKey) ?? 0) + seconds)
      if (just.excess_period) {
        const periodKey = `${mapKey}\u0000${just.excess_period}`
        justExcessPeriodByRow.set(periodKey, (justExcessPeriodByRow.get(periodKey) ?? 0) + seconds)
      }
    } else {
      justWindowByRow.set(mapKey, (justWindowByRow.get(mapKey) ?? 0) + seconds)
    }
  }

  // --- Exceso por períodos (buckets 082) ----------------------------------
  const bucketsByRow = new Map<string, Array<{ period: ExclusivePeriod; excessSeconds: number }>>()
  for (const bucket of bucketRows) {
    const scopeKey = bucket.scopeKey
    const key = scopeKey.startsWith("person:")
      ? `person:${scopeKey.slice("person:".length)}`
      : scopeKey.startsWith("member:")
        ? canonicalKeyByMemberId.get(scopeKey.slice("member:".length)) ?? scopeKey
        : null
    if (!key) continue
    if (bucket.period !== "morning" && bucket.period !== "afternoon") continue
    const initiative = bucket.taskId.startsWith("supabase:")
      ? initiativeKey("supabase", bucket.taskId.slice("supabase:".length))
      : initiativeKey("sheet", bucket.taskId)
    const mapKey = dayKey(key, bucket.bucketDate, initiative)
    const list = bucketsByRow.get(mapKey) ?? []
    list.push({ period: bucket.period, excessSeconds: Number(bucket.excessSeconds ?? 0) })
    bucketsByRow.set(mapKey, list)
  }

  // --- Armado: atribución exclusiva por usuario/día + filas ---------------
  const filas: ExclusiveDailyRow[] = []
  const usuariosDia: ExclusiveDailyUserDay[] = []

  for (const [key, perDay] of segmentsByUserDay) {
    const info = canonicalInfo.get(key) ?? {
      personId: null,
      memberId: null,
      celula: null,
      firstUsername: null,
      firstMemberId: null,
      identidadSinResolver: true,
    }
    const usuarioKey = info.firstUsername ?? info.firstMemberId ?? key
    const muestraUsuario = !filters.usuario || info.memberId === filters.usuario
    const muestraCelula = !filters.celula || info.celula === filters.celula

    for (const [date, perInitiative] of perDay) {
      // Atribución sobre la línea de tiempo COMPLETA del día (todas las iniciativas).
      const attribution = attributeExclusiveSegments(
        [...perInitiative.entries()].map(([initiativeId, segments]) => ({ initiativeId, segments })),
      )

      const rowsOfDay: ExclusiveDailyRow[] = []
      for (const [initiativeId, rawSegments] of perInitiative) {
        const merged = mergeDaySegments(rawSegments)
        const registradoSegundos = merged.reduce((sum, segment) => sum + (segment.end - segment.start), 0)
        const atribuidoSegundos = attribution.attributedByInitiative.get(initiativeId) ?? 0
        const mapKey = dayKey(key, date, initiativeId)

        const bacheSegundos = Math.round(bacheByRow.get(mapKey) ?? 0)
        const justWindowSeconds = justWindowByRow.get(mapKey) ?? 0
        const justificadoSegundos = Math.round(justWindowSeconds + (justExcessTotalByRow.get(mapKey) ?? 0))
        const justExcessByPeriod = new Map<ExclusivePeriod, number>()
        for (const period of PERIODS) {
          const value = justExcessPeriodByRow.get(`${mapKey}\u0000${period}`) ?? 0
          if (value > 0) justExcessByPeriod.set(period, value)
        }
        const excess = computeExcessRow({
          buckets: bucketsByRow.get(mapKey) ?? [],
          justExcessByPeriod,
        })
        // Segundos ENTEROS en la salida (invariante del contrato): los agregados
        // guardan REAL (duraciones crudas con decimales) y el contrato exige
        // duraciones finitas, no negativas e enteras.
        const excesoSegundos = Math.round(excess.excesoBrutoSeconds)
        const discounts = computeExclusiveDiscounts({
          attributedSeconds: atribuidoSegundos,
          bacheSeconds: bacheSegundos,
          justWindowSeconds,
          pendienteExcesoSeconds: Math.round(excess.pendienteExcesoSeconds),
        })
        const motivosCalidad = info.identidadSinResolver ? [MOTIVO_IDENTIDAD_SIN_RESOLVER] : []

        rowsOfDay.push({
          fecha: date,
          personId: info.personId,
          memberId: info.memberId,
          usuarioKey,
          celula: info.celula,
          iniciativaId: initiativeId,
          iniciativaOrigenId: initiativeId.startsWith("plataforma:")
            ? initiativeId.slice("plataforma:".length)
            : initiativeId.slice("planilla:".length),
          fuente: initiativeId.startsWith("plataforma:") ? "plataforma" : "planilla",
          registradoSegundos,
          atribuidoSegundos,
          tiempoConfirmadoSegundos: atribuidoSegundos,
          tiempoEstimadoSegundos: 0,
          bacheSegundos,
          excesoSegundos,
          justificadoSegundos,
          pendienteCalculadoSegundos: discounts.pendienteCalculadoSeconds,
          pendienteAplicadoSegundos: discounts.pendienteAplicadoSeconds,
          excesoNoAplicadoSegundos: discounts.excesoNoAplicadoSeconds,
          netoSegundos: discounts.netoSegundos,
          estadoCalidad: exclusiveQualityState(motivosCalidad),
          motivosCalidad,
        })
      }

      const summary = summarizeExclusiveUserDay({
        rows: rowsOfDay.map((row) => ({
          atribuidoSeconds: row.atribuidoSegundos,
          pendienteCalculadoSeconds: row.pendienteCalculadoSegundos,
          pendienteAplicadoSeconds: row.pendienteAplicadoSegundos,
          netoSegundos: row.netoSegundos,
        })),
        sinAtribuirSeconds: attribution.sinAtribuirSeconds,
        identidadSinResolver: info.identidadSinResolver,
      })

      if (muestraUsuario && muestraCelula) {
        for (const row of rowsOfDay) {
          if (filters.iniciativa && row.iniciativaId !== filterInitiativeId(filters.iniciativa)) continue
          filas.push(row)
        }
        if (!filters.iniciativa) {
          usuariosDia.push({
            fecha: date,
            personId: info.personId,
            memberId: info.memberId,
            usuarioKey,
            celula: info.celula,
            tiempoAtribuidoSegundos: summary.tiempoAtribuidoSegundos,
            tiempoSinAtribuirSegundos: summary.tiempoSinAtribuirSegundos,
            pendienteCalculadoSegundos: summary.pendienteCalculadoSegundos,
            pendienteAplicadoSegundos: summary.pendienteAplicadoSegundos,
            netoSegundos: summary.netoSegundos,
            estadoCalidad: summary.estadoCalidad,
            motivosCalidad: summary.motivosCalidad,
          })
        }
      }
    }
  }

  filas.sort(
    (a, b) =>
      a.fecha.localeCompare(b.fecha) ||
      a.usuarioKey.localeCompare(b.usuarioKey, "es") ||
      a.fuente.localeCompare(b.fuente) ||
      a.iniciativaId.localeCompare(b.iniciativaId),
  )
  usuariosDia.sort(
    (a, b) => a.fecha.localeCompare(b.fecha) || a.usuarioKey.localeCompare(b.usuarioKey, "es"),
  )

  // Watermark = max `computed_at`. The comparison is done on the ISO INSTANT,
  // not on the raw text: libsql keeps whatever the writer stored (microseconds,
  // `+00:00`) while Postgres returns the timestamptz echo (milliseconds, `Z`),
  // and raw-text comparison of two different shapes also picks the wrong max.
  // Canonicalizing here keeps `datosHasta` - and the snapshot hash built from
  // it - identical across drivers.
  const toIsoInstant = (value: string): string => {
    const ms = Date.parse(value)
    return Number.isFinite(ms) ? new Date(ms).toISOString() : value
  }
  const watermark = userDayRows.reduce((max, row) => {
    const current = toIsoInstant(row.computed_at)
    return current > max ? current : max
  }, "")
  const datosHasta = watermark || null
  const calculadoEn = new Date().toISOString()

  return {
    versionContrato: EXCLUSIVE_VERSION_CONTRATO,
    versionCalculo: EXCLUSIVE_VERSION_CALCULO,
    zonaHoraria: EXCLUSIVE_ZONA_HORARIA,
    rango: { desde, hasta },
    snapshotId: snapshotIdOf({ desde, hasta, datosHasta, filters, filas: filas.length, usuariosDia: usuariosDia.length }),
    calculadoEn,
    datosHasta,
    estadoActualizacion: hasta >= todayISO() ? "parcial" : "completo",
    filas,
    usuariosDia,
  }
}

function filterInitiativeId(iniciativa: { source: "supabase" | "sheet"; id: string }): string {
  return initiativeKey(iniciativa.source, iniciativa.id)
}

/** Hash determinístico del snapshot (mismo insumo ⇒ mismo id, sin paginación). */
function snapshotIdOf(input: {
  desde: string
  hasta: string
  datosHasta: string | null
  filters: ExclusiveDailyFilters
  filas: number
  usuariosDia: number
}): string {
  const raw = [
    EXCLUSIVE_VERSION_CALCULO,
    input.desde,
    input.hasta,
    input.datosHasta ?? "-",
    input.filters.usuario ?? "-",
    input.filters.celula ?? "-",
    input.filters.iniciativa ? `${input.filters.iniciativa.source}:${input.filters.iniciativa.id}` : "-",
    String(input.filas),
    String(input.usuariosDia),
  ].join("|")
  return createHash("sha256").update(raw).digest("hex").slice(0, 16)
}
