/**
 * Promedios por iniciativa/usuario para las vistas de supervisión de baches
 * (rework-baches Fase 7, capability `initiative-user-metrics`, M4).
 *
 * Lee las filas PERSISTIDAS de `initiative_user_metrics` (084) — 0 agregación
 * sobre filas históricas en render (M1.3) — y las resuelve al shape de la
 * vista: por iniciativa, con el nombre del usuario y el ancla del drill-down
 * que consume `BachePersonDialog` (memberId en planilla, personId en
 * plataforma). Una iniciativa sin métricas persistidas se omite sin romper
 * (M3.3): el render degrada a "sin promedios", nunca a error.
 */
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import { isSupabaseTaskId } from "@/lib/db/repos/gap-justifications-switch"
import { listInitiativeUserMetricsByInitiatives } from "@/lib/db/repos/initiative-metrics-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { type RpcMatch } from "@/lib/db/repos/rpc-links-switch"
import { sheetInitiativeKey } from "@/lib/domain/seguimiento"
import type { BacheCelulaGroup } from "@/lib/services/baches-overview"

// Re-export del agregado puro a nivel iniciativa (vive en dominio client-safe
// para que la vista lo importe sin arrastrar este servicio al bundle).
export { formatInitiativeTaskSummary, initiativeTaskTotals } from "@/lib/domain/initiative-totals"

export type BacheInitiativeMetricUser = {
  /** Clave persistida: memberId (planilla) o rpc_username (plataforma). */
  userKey: string
  displayName: string
  tasksDone: number
  avgTaskSeconds: number
  bacheSeconds: number
  avgBacheSeconds: number
  /** Ancla del drill-down de planilla ("" en plataforma). */
  memberId: string
  /** Ancla del drill-down de plataforma (null en planilla). */
  personId: string | null
}

export type BacheInitiativeMetricGroup = {
  /** Clave de la vista: taskId crudo (planilla) o `supabase:<schema>`. */
  taskId: string
  taskTitle: string
  source: "sheet" | "supabase"
  users: BacheInitiativeMetricUser[]
}

/** taskId de la vista → clave de iniciativa persistida (084). */
export function initiativeKeyOfTask(taskId: string): string {
  return isSupabaseTaskId(taskId) ? taskId.slice("supabase:".length) : sheetInitiativeKey(taskId)
}

/**
 * taskId de métricas de la iniciativa ACTIVA de /seguimiento (supervisor + PM):
 * `supabase:<schemaId>` cuando hay schema (plataforma o planilla mergeada — la
 * entrada de planilla que capturó el schema Supabase del mismo nombre), si no el
 * id de tarea de la planilla. "" sin iniciativa activa. No recorre el catálogo:
 * la vista pide SOLO el activo (0 queries de más).
 */
export function initiativeMetricsTaskId(input: {
  schemaId: string | null
  taskId: string | null
}): string {
  if (input.schemaId) return `supabase:${input.schemaId}`
  return input.taskId ?? ""
}

/**
 * Tareas- iniciativa presentes en el overview de baches (dedupe por taskId):
 * la vista de promedios solo muestra lo que la supervisión ya está viendo.
 */
export function collectInitiativeTasks(
  groups: ReadonlyArray<BacheCelulaGroup>,
): Array<{ taskId: string; taskTitle: string }> {
  const byTask = new Map<string, { taskId: string; taskTitle: string }>()
  for (const group of groups) {
    for (const person of group.persons) {
      for (const task of person.tasks) {
        if (!byTask.has(task.taskId)) byTask.set(task.taskId, { taskId: task.taskId, taskTitle: task.taskTitle })
      }
    }
  }
  return [...byTask.values()]
}

/**
 * Carga y resuelve los promedios de las iniciativas `tasks` (taskId + título de
 * la vista). 1 query de métricas + 1 de roster (o el `roster` que el caller ya
 * cargó — /seguimiento lo reusa, 0 queries extra); las de plataforma resuelven
 * `rpc_username` → personId con `preloadRpcMatches` (mismo matcher que el
 * overview). Devuelve solo las iniciativas con filas persistidas (M3.3).
 */
export async function getBachesInitiativeMetrics(
  tasks: ReadonlyArray<{ taskId: string; taskTitle: string }>,
  roster?: Awaited<ReturnType<typeof listMembersGlobalWithPerson>>,
): Promise<BacheInitiativeMetricGroup[]> {
  const byTask = new Map<string, { taskId: string; taskTitle: string }>()
  for (const task of tasks) if (!byTask.has(task.taskId)) byTask.set(task.taskId, task)
  const unique = [...byTask.values()]
  if (unique.length === 0) return []

  const initiativeIds = unique.map((task) => initiativeKeyOfTask(task.taskId))
  const rows = await listInitiativeUserMetricsByInitiatives(initiativeIds)
  if (rows.length === 0) return []

  // Roster global: nombre + personId del member (planilla) y displayName de la
  // persona (plataforma). Mismo criterio "primer member por personId" que
  // `buildSupabaseBaches`. El caller puede pasar el suyo (misma fuente) para no
  // repetir la query en el mismo request.
  const members = roster ?? (await listMembersGlobalWithPerson())
  const memberById = new Map(members.map((member) => [member.id, member]))
  const personNameById = new Map<string, string>()
  for (const member of members) {
    if (!member.personId || personNameById.has(member.personId)) continue
    personNameById.set(member.personId, member.displayName ?? member.name)
  }

  const supabaseUsernames = [...new Set(rows.filter((row) => row.source === "supabase").map((row) => row.userKey))]
  const matches: Map<string, RpcMatch> =
    supabaseUsernames.length > 0
      ? await preloadRpcMatches(supabaseUsernames.map((rpcUsername) => ({ rpcUsername, rpcFullName: null })))
      : new Map()

  const rowsByInitiative = new Map<string, typeof rows>()
  for (const row of rows) {
    const list = rowsByInitiative.get(row.initiativeId)
    if (list) list.push(row)
    else rowsByInitiative.set(row.initiativeId, [row])
  }

  const groups: BacheInitiativeMetricGroup[] = []
  for (const task of unique) {
    const initiativeId = initiativeKeyOfTask(task.taskId)
    const initiativeRows = rowsByInitiative.get(initiativeId)
    if (!initiativeRows || initiativeRows.length === 0) continue
    const source: "sheet" | "supabase" = isSupabaseTaskId(task.taskId) ? "supabase" : "sheet"
    const users = initiativeRows.map((row): BacheInitiativeMetricUser => {
      const base = {
        userKey: row.userKey,
        tasksDone: row.tasksDone,
        avgTaskSeconds: row.avgTaskSeconds,
        bacheSeconds: row.bacheSeconds,
        avgBacheSeconds: row.avgBacheSeconds,
      }
      if (source === "supabase") {
        const match = matches.get(row.userKey.trim().toLowerCase())
        const personId = match && match.status === "matched" ? match.personId : null
        return {
          ...base,
          displayName: (personId ? personNameById.get(personId) : undefined) ?? row.userKey,
          memberId: "",
          personId,
        }
      }
      const member = memberById.get(row.userKey)
      return {
        ...base,
        displayName: member?.displayName ?? member?.name ?? row.userKey,
        memberId: row.userKey,
        personId: member?.personId ?? null,
      }
    })
    groups.push({
      taskId: task.taskId,
      taskTitle: task.taskTitle,
      source,
      users: users.sort((a, b) => b.tasksDone - a.tasksDone || a.displayName.localeCompare(b.displayName)),
    })
  }
  return groups
}
