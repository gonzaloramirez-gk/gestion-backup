/**
 * Alerta de bache ACUMULADO del día (2026-10-30).
 *
 * Reutiliza EXACTAMENTE el conteo que el supervisor ve en
 * `/members/baches?periodo=personalizado&desde=<hoy>&hasta=<hoy>`:
 * `loadBachesOverview` (mismo motor que el overview, la timeline, el diálogo y
 * el dashboard PM) con el rango de UN día y TODAS las iniciativas. El número
 * que dispara es `person.netSeconds` — la misma columna "Min. inactivos" de la
 * vista (bache + exceso pendientes, con justificados y switches ya descontados).
 *
 * Cuando una persona llega a `ACCUMULATED_BACHE_MIN_SECONDS` (40 min) se avisa
 * in-app (`bache-accumulated`) al supervisor de su célula + la PM, y por Slack
 * DM al supervisor. Es una sola alerta por persona/día (`bache-acc:<person>:<date>`),
 * así que las re-corridas del worker no re-notifican.
 *
 * Vive fuera de `lib/services/seguimiento.ts` a propósito: `baches-overview`
 * importa de `seguimiento`, y meter el detector allá crearía un ciclo.
 */
import { ACCUMULATED_BACHE_MIN_SECONDS, buildAccumulatedBacheMessage } from "@/lib/domain/baches"
import { todayISO } from "@/lib/domain/date"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { listSupervisorsByCelula } from "@/lib/db/repos/users-switch"
import { loadBachesOverview, type BachePersonEntry } from "@/lib/services/baches-overview"
import {
  cellSupervisorTargets,
  notificationsEnabled,
  notify,
  type NotificationTarget,
} from "@/lib/services/notifications"
import { sendSlackDm } from "@/lib/services/slack-notifications"

export type AccumulatedBacheBucket = { initiative: string; seconds: number }

/**
 * Desglose por iniciativa/tarea del neto de la persona, mayor primero. Es la
 * MISMA agrupación que muestra el overview (`person.tasks` → `taskTitle`).
 */
export function accumulatedBacheBreakdown(
  person: Pick<BachePersonEntry, "tasks">,
): AccumulatedBacheBucket[] {
  return person.tasks
    .filter((task) => task.netSeconds > 0)
    .map((task) => ({ initiative: task.taskTitle, seconds: task.netSeconds }))
    .sort((a, b) => b.seconds - a.seconds || a.initiative.localeCompare(b.initiative, "es"))
}

/**
 * Corre el overview de HOY (todas las células) y notifica a los supervisores de
 * las personas que acumularon ≥ 40 min de inactividad. Best-effort: nunca lanza.
 * Devuelve cuántas alertas NUEVAS se materializaron.
 */
export async function detectAccumulatedBache(artDate: string = todayISO()): Promise<number> {
  try {
    if (!notificationsEnabled()) return 0
    if (artDate !== todayISO()) return 0

    const groups = await loadBachesOverview(artDate, artDate, null)
    // Roster UNA vez: los emails de Slack salen de las MISMAS células que el
    // routing in-app (una persona puede estar en varias), no solo del grupo
    // donde cayó la fila.
    const roster = await listMembersGlobalWithPerson()
    const supervisorsByCell = new Map<string, Awaited<ReturnType<typeof listSupervisorsByCelula>>>()
    const supervisorsOf = async (celula: string) => {
      const cached = supervisorsByCell.get(celula)
      if (cached) return cached
      const loaded = await listSupervisorsByCelula(celula)
      supervisorsByCell.set(celula, loaded)
      return loaded
    }
    const slackEmailsFor = async (personId: string | null, fallbackCelula: string | null): Promise<string[]> => {
      const cells = new Set<string>()
      if (personId) {
        for (const member of roster) {
          if (member.personId === personId && member.celula) cells.add(member.celula)
        }
      }
      if (cells.size === 0 && fallbackCelula) cells.add(fallbackCelula)
      const emails = new Set<string>()
      for (const celula of cells) {
        for (const supervisor of await supervisorsOf(celula)) {
          // Cinturón y tirantes: el query ya filtra role='supervisor', pero el
          // invariante del canal email se deja explícito acá — SOLO supervisores
          // con email cargado; la PM recibe in-app, nunca mail.
          if (supervisor.role !== "supervisor") continue
          const email = supervisor.slackEmail?.trim()
          if (email) emails.add(email)
        }
      }
      return [...emails]
    }

    let scanned = 0
    let candidates = 0
    let notified = 0
    for (const group of groups) {
      for (const person of group.persons) {
        scanned += 1
        if (person.netSeconds < ACCUMULATED_BACHE_MIN_SECONDS) continue
        candidates += 1

        const personId = person.key.startsWith("member:") ? null : person.key
        let targets = personId ? await cellSupervisorTargets(personId) : null
        if (!targets) {
          const supervisors = group.celula ? await supervisorsOf(group.celula) : []
          if (supervisors.length === 0) continue
          const fallback: NotificationTarget[] = supervisors.map((supervisor) => ({
            userId: supervisor.id,
          }))
          fallback.push({ role: "pm" })
          targets = fallback
        }

        const byInitiative = accumulatedBacheBreakdown(person)
        const created = await notify({
          type: "bache-accumulated",
          severity: "warning",
          uniqueKey: `bache-acc:${person.key}:${artDate}`,
          metadata: {
            memberName: person.displayName,
            celula: group.celula,
            date: artDate,
            seconds: person.netSeconds,
            thresholdSeconds: ACCUMULATED_BACHE_MIN_SECONDS,
            byInitiative,
          },
          targets,
        })
        if (created === 0) continue
        notified += 1

        const token = process.env.SLACK_BOT_TOKEN?.trim()
        const emails = await slackEmailsFor(personId, group.celula)
        if (token && emails.length > 0) {
          await sendSlackDm(
            token,
            emails,
            buildAccumulatedBacheMessage(person.displayName, person.netSeconds, byInitiative),
          )
        }
      }
    }
    console.log(
      `[bache-acc] fecha=${artDate} grupos=${groups.length} personas=${scanned} candidatos=${candidates} notificados=${notified}`,
    )
    return notified
  } catch (error) {
    console.error("[bache-acc] ERROR:", error instanceof Error ? error.message : error)
    return 0
  }
}
