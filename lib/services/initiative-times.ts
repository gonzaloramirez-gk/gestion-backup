/**
 * Vista de tiempos por iniciativa (/analytics, S2–S5): por usuario, el
 * histórico completo EN LA INICIATIVA seleccionada — bruto, bache,
 * justificado, neto y horario típico de inicio/fin — desde datos PERSISTIDOS
 * (0 agregación de crudos en render):
 *
 * - Bruto/Bache: `initiative_user_metrics` (084) por (iniciativa, usuario).
 * - Justificado: Σ minutos activos de `gap_justifications` por ancla
 *   (member_id en planilla, person_id en plataforma).
 * - Inicio/fin típicos (S5): promedio de la primera tarea y la última entrega
 *   por día EN LA INICIATIVA — plataforma desde `initiative_delivery_daily`
 *   (`first_start_at`/`last_submitted_at`, 077/103); planilla desde
 *   `task_daily_stats.coverage_start/coverage_end`.
 *
 * El filtro por célula recorta usuarios ANTES de los totales: la cascada del
 * hero describe exactamente lo que se ve. Este service solo orquesta lecturas
 * y resolución de identidad (roster + matches RPC, misma convención que
 * `baches-metrics`); el plegado vive en `lib/domain/initiative-times`.
 */
import { sumActiveJustificationMinutes } from "@/lib/db/repos/gap-justifications"
import { listInitiativeUserMetrics } from "@/lib/db/repos/initiative-metrics"
import { listDeliveryDailyForSchema } from "@/lib/db/repos/initiatives"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { type RpcMatch } from "@/lib/db/repos/rpc-links"
import { listSheetCoverageByTask } from "@/lib/db/repos/task-sheets"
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

export type InitiativeTimesUserRow = {
  /** Clave persistida: memberId (planilla) o username RPC (plataforma). */
  userKey: string
  displayName: string
  celula: string | null
  /** Ancla de planilla ("" en plataforma). */
  memberId: string
  /** Ancla de plataforma (null en planilla). */
  personId: string | null
  /** Promedio HH:MM del inicio de la primera tarea por día; null sin días. */
  startSeconds: number | null
  /** Promedio HH:MM de la entrega de la última tarea por día; null sin días. */
  endSeconds: number | null
  /** Días con inicio/fin registrado en la iniciativa (máx de ambos). */
  days: number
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
  users: InitiativeTimesUserRow[]
  totals: InitiativeTimeTotals
}

type StartEndAcc = { starts: number[]; ends: number[] }

function pushStartEnd(
  map: Map<string, StartEndAcc>,
  key: string,
  start: number | null,
  end: number | null,
): void {
  if (start === null && end === null) return
  const entry = map.get(key) ?? { starts: [], ends: [] }
  if (start !== null) entry.starts.push(start)
  if (end !== null) entry.ends.push(end)
  map.set(key, entry)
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
 * Carga la vista de UNA fuente de la iniciativa seleccionada. Devuelve null
 * cuando falta el ancla (`schemaId` en plataforma, `taskId` en planilla).
 */
export async function getInitiativeTimes(input: {
  source: InitiativeTimesSource
  taskId?: string | null
  schemaId?: string | null
  celula?: string | null
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>
}): Promise<InitiativeTimesResult | null> {
  const members = input.roster ?? (await listMembersGlobalWithPerson())

  let initiativeId: string
  let users: InitiativeTimesUserRow[]

  if (input.source === "supabase") {
    const schemaId = input.schemaId?.trim()
    if (!schemaId) return null
    initiativeId = schemaId

    const [metrics, daily, justSums] = await Promise.all([
      listInitiativeUserMetrics(schemaId),
      listDeliveryDailyForSchema(schemaId),
      sumActiveJustificationMinutes([`supabase:${schemaId}`]),
    ])

    const usernames = metrics.map((row) => row.userKey)
    const matches: Map<string, RpcMatch> =
      usernames.length > 0
        ? await preloadRpcMatches(usernames.map((rpcUsername) => ({ rpcUsername, rpcFullName: null })))
        : new Map()

    // Nombre y célula de la persona: primer member por personId (misma
    // convención que `buildSupabaseBaches` / `baches-metrics`).
    const personNameById = new Map<string, string>()
    const personCelulaById = new Map<string, string | null>()
    for (const member of members) {
      if (!member.personId || personNameById.has(member.personId)) continue
      personNameById.set(member.personId, member.displayName ?? member.name)
      personCelulaById.set(member.personId, member.celula ?? null)
    }

    const startEnd = new Map<string, StartEndAcc>()
    for (const row of daily) {
      pushStartEnd(
        startEnd,
        row.rpc_username,
        artSecondsOfIsoUtc(row.first_start_at),
        artSecondsOfIsoUtc(row.last_submitted_at),
      )
    }

    const justByPerson = new Map<string, number>()
    for (const row of justSums) {
      if (!row.person_id) continue
      justByPerson.set(row.person_id, (justByPerson.get(row.person_id) ?? 0) + row.minutes)
    }

    users = metrics.map((row) => {
      const match = matches.get(row.userKey.trim().toLowerCase())
      const personId = match && match.status === "matched" ? match.personId : null
      const justSeconds = (personId ? justByPerson.get(personId) ?? 0 : 0) * 60
      const values = computeUserTimeValues({
        brutoSeconds: row.sumTaskSeconds,
        bacheSeconds: row.bacheSeconds,
        justSeconds,
      })
      const range = startEnd.get(row.userKey)
      return {
        userKey: row.userKey,
        displayName: (personId ? personNameById.get(personId) : undefined) ?? row.userKey,
        celula: personId ? personCelulaById.get(personId) ?? null : null,
        memberId: "",
        personId,
        startSeconds: averageSecondsOfDay(range?.starts ?? []),
        endSeconds: averageSecondsOfDay(range?.ends ?? []),
        days: Math.max(range?.starts.length ?? 0, range?.ends.length ?? 0),
        brutoSeconds: Math.max(0, row.sumTaskSeconds),
        bacheSeconds: Math.max(0, row.bacheSeconds),
        justSeconds,
        pendienteSeconds: values.pendienteSeconds,
        netoSeconds: values.netoSeconds,
      }
    })
  } else {
    const taskId = input.taskId?.trim()
    if (!taskId) return null
    initiativeId = sheetInitiativeKey(taskId)

    const [metrics, coverage, justSums] = await Promise.all([
      listInitiativeUserMetrics(initiativeId),
      listSheetCoverageByTask(taskId),
      sumActiveJustificationMinutes([taskId]),
    ])

    const memberById = new Map(members.map((member) => [member.id, member]))

    const startEnd = new Map<string, StartEndAcc>()
    for (const row of coverage) {
      pushStartEnd(
        startEnd,
        row.member_id,
        sheetWallSecondsOfDay(row.coverage_start),
        sheetWallSecondsOfDay(row.coverage_end),
      )
    }

    const justByMember = new Map<string, number>()
    for (const row of justSums) {
      const key = row.member_id.trim()
      if (!key) continue
      justByMember.set(key, (justByMember.get(key) ?? 0) + row.minutes)
    }

    users = metrics.map((row) => {
      const member = memberById.get(row.userKey)
      const justSeconds = (justByMember.get(row.userKey) ?? 0) * 60
      const values = computeUserTimeValues({
        brutoSeconds: row.sumTaskSeconds,
        bacheSeconds: row.bacheSeconds,
        justSeconds,
      })
      const range = startEnd.get(row.userKey)
      return {
        userKey: row.userKey,
        displayName: member?.displayName ?? member?.name ?? row.userKey,
        celula: member?.celula ?? null,
        memberId: row.userKey,
        personId: member?.personId ?? null,
        startSeconds: averageSecondsOfDay(range?.starts ?? []),
        endSeconds: averageSecondsOfDay(range?.ends ?? []),
        days: Math.max(range?.starts.length ?? 0, range?.ends.length ?? 0),
        brutoSeconds: Math.max(0, row.sumTaskSeconds),
        bacheSeconds: Math.max(0, row.bacheSeconds),
        justSeconds,
        pendienteSeconds: values.pendienteSeconds,
        netoSeconds: values.netoSeconds,
      }
    })
  }

  const filtered = sortTimeRows(filterRowsByCelula(users, input.celula))
  return {
    source: input.source,
    initiativeId,
    users: filtered,
    totals: computeInitiativeTimeTotals(filtered),
  }
}
