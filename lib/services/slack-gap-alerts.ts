/**
 * Tracker de ausencias viva con aviso por Slack — baches > 25 min que se
 * MANTIENEN, con re-aviso cada +5 min acumulados (spec del usuario):
 *
 *   1er aviso :  "X tiene un bache de 25 minutos en T"
 *   re-avisos :  "X sigue ausente con un total de 30 minutos en T"
 *                "X sigue ausente con un total de N en T"…
 *
 * A diferencia de los detectores de gaps cerrados (computeSheetGaps /
 * detectSupabaseLongGaps, que necesitan la tarea SIGUIENTE para medir el
 * hueco), acá la ausencia está EN CURSO: última actividad (max entre Sheets
 * y Supabase del día) vs. ahora. Corre en el worker en cada tick (5 min,
 * exactamente el paso de re-aviso), SOLO en ventana laboral. El corte es
 * la reanudación de actividad (cualquier fuente) o el fin de la jornada
 * (el worker deja de tick-ear).
 *
 * Reglas heredadas de los detectores existentes:
 * - Almuerzo (13–14 + gracia) y reuniones de Calendar NO son ausencia
 *   (effectiveGapSeconds con busy index).
 * - Solo personas con actividad HOY (sin actividad no hay episodio: puede
 *   ser día libre / vacaciones — de eso no avisa este tracker).
 * - Destinatarios: supervisores de la(s) célula(s) de la persona, resueltos
 *   por users.slack_email (cargado en /profile). Emails compartidos
 *   (instancias de test) dedupean por Slack user id. El PM NO recibe DMs.
 * - Estado en slack_absence_alerts (una fila por persona/día): el
 *   episode_start cambia cuando la persona vuelve → episodio nuevo arranca
 *   de cero. Fire-and-forget: un fallo jamás rompe el tick.
 */
import { notificationsEnabled } from "@/lib/services/notifications"
import { sendSlackGapAlert } from "@/lib/services/slack-notifications"
import { preloadRpcMatches } from "@/lib/services/seguimiento"
import {
  buildBusyIndex,
  effectiveGapSeconds,
  isoToDaySeconds,
  secondsOfDay,
} from "@/lib/services/task-sheets"
import { getTaskById } from "@/lib/db/repos/tasks"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members"
import { listSheetRowsByMembersAndDate } from "@/lib/db/repos/task-sheets"
import { listDeliveriesByDate } from "@/lib/db/repos/initiatives"
import { listSupervisorsByCelula } from "@/lib/db/repos/users"
import {
  deleteAbsenceAlert,
  deleteAbsenceAlertsBefore,
  getAbsenceAlert,
  upsertAbsenceAlert,
  type SlackAbsenceAlert,
} from "@/lib/db/repos/slack-absence-alerts"
import { isWorkTime, toArgDate, toArgTime } from "@/lib/domain/date"
import {
  ABSENCE_SLACK_MIN_SECONDS,
  buildAbsenceFollowupMessage,
  buildFirstAbsenceMessage,
  quantizeAbsenceSeconds,
  shouldAlertAbsence,
} from "@/lib/domain/baches"

/** Segundos del día → "HH:MM:SS" (complemento de secondsOfDay). */
function daySecondsToHMS(seconds: number): string {
  const clamped = Math.max(0, Math.floor(seconds))
  const h = Math.floor(clamped / 3600) % 24
  const m = Math.floor((clamped % 3600) / 60)
  const s = clamped % 60
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`
}

/** Última actividad de una persona hoy + qué estaba haciendo. */
type LastActivity = {
  endSec: number
  /** Título de la tarea (sheets) o iniciativa (supabase) en la que quedó. */
  taskId: string | null
  label: string | null
}

/**
 * Detecta ausencias en curso (> 25 min efectivos) y manda los DMs de Slack
 * que correspondan (primero o re-aviso). Devuelve la cantidad de MENSAJES
 * enviados. Nunca lanza.
 */
export async function detectOngoingAbsences(now: Date = new Date()): Promise<number> {
  try {
    if (!notificationsEnabled()) return 0
    if (!isWorkTime(now)) return 0
    const token = process.env.SLACK_BOT_TOKEN?.trim()
    if (!token) return 0

    const artDate = toArgDate(now.toISOString())
    const nowSec = isoToDaySeconds(now.toISOString())
    if (!Number.isFinite(nowSec)) return 0

    const roster = await listMembersGlobalWithPerson()
    if (roster.length === 0) return 0

    // Actividad de HOY de ambas fuentes en paralelo (una query por fuente).
    const memberIds = roster.map((member) => member.id)
    const [sheetRows, deliveries] = await Promise.all([
      listSheetRowsByMembersAndDate(memberIds, artDate),
      listDeliveriesByDate(artDate),
    ])

    // member → person (una persona puede tener varias filas de roster).
    const memberToPerson = new Map<string, string | null>()
    const personInfo = new Map<string, { name: string; celulas: Set<string>; memberIds: string[] }>()
    for (const member of roster) {
      memberToPerson.set(member.id, member.personId)
      if (!member.personId) continue
      let info = personInfo.get(member.personId)
      if (!info) {
        info = { name: member.displayName ?? member.name, celulas: new Set(), memberIds: [] }
        personInfo.set(member.personId, info)
      }
      if (member.celula) info.celulas.add(member.celula)
      info.memberIds.push(member.id)
    }

    // Última actividad por persona (max de ambas fuentes).
    const lastByPerson = new Map<string, LastActivity>()
    const consider = (personId: string, endSec: number, taskId: string | null, label: string | null): void => {
      const current = lastByPerson.get(personId)
      if (!current || endSec > current.endSec) lastByPerson.set(personId, { endSec, taskId, label })
    }
    for (const row of sheetRows) {
      if (!row.timestampEnd) continue
      const personId = memberToPerson.get(row.memberId)
      if (!personId) continue
      consider(personId, secondsOfDay(row.timestampEnd), row.taskId, null)
    }
    // Matches RPC UNA vez (misma vía que los detectores de seguimiento):
    // usernames distintos de las entregas del día → personId.
    const uniqueUsernames = new Map<string, { rpcUsername: string; rpcFullName: string | null }>()
    for (const delivery of deliveries) {
      const key = delivery.rpc_username.trim().toLowerCase()
      if (!uniqueUsernames.has(key)) {
        uniqueUsernames.set(key, { rpcUsername: delivery.rpc_username, rpcFullName: delivery.rpc_full_name })
      }
    }
    const matches = await preloadRpcMatches([...uniqueUsernames.values()])
    for (const delivery of deliveries) {
      // endSec del intervalo de la entrega: submitted_at + duration (ms → seg
      // del día ART). Una entrega "en curso" (end en el futuro) da ausencia 0.
      const startMs = Date.parse(delivery.submitted_at)
      if (!Number.isFinite(startMs)) continue
      const endMs = startMs + Math.max(0, delivery.duration_seconds ?? 0) * 1000
      let endSec = isoToDaySeconds(new Date(endMs).toISOString())
      if (!Number.isFinite(endSec)) continue
      endSec = Math.min(Math.max(endSec, 0), 86400)
      const match = matches.get(delivery.rpc_username.trim().toLowerCase())
      if (!match || match.status !== "matched") continue
      consider(match.personId, endSec, null, delivery.initiative_name ?? "la plataforma")
    }

    if (lastByPerson.size === 0) {
      await deleteAbsenceAlertsBefore(artDate)
      return 0
    }

    // Títulos de las tareas sheets involucradas (para el label del episodio).
    const sheetTaskIds = [...new Set([...lastByPerson.values()].map((a) => a.taskId).filter((id): id is string => Boolean(id)))]
    const titles = new Map<string, string>()
    await Promise.all(
      sheetTaskIds.map(async (taskId) => {
        const task = await getTaskById(taskId)
        if (task) titles.set(taskId, task.title)
      }),
    )

    // Reuniones de Calendar por miembro (un tramo en reunión NO es ausencia).
    const busyByMemberDate = await buildBusyIndex(memberIds.map((id) => ({ memberId: id, date: artDate })))

    await deleteAbsenceAlertsBefore(artDate)

    let sent = 0
    for (const [personId, activity] of lastByPerson) {
      const info = personInfo.get(personId)
      if (!info || info.celulas.size === 0) continue

      const fromStr = `${artDate} ${daySecondsToHMS(activity.endSec)}`
      const toStr = `${artDate} ${daySecondsToHMS(nowSec)}`
      // Busy union de todas las filas de roster de la persona.
      const busy = info.memberIds.flatMap((memberId) => busyByMemberDate.get(`${memberId}|${artDate}`) ?? [])
      const absence = effectiveGapSeconds(fromStr, toStr, busy)
      if (!Number.isFinite(absence) || absence < ABSENCE_SLACK_MIN_SECONDS) {
        // Activa (o ausencia bajo el piso): si había un episodio, cerrarlo.
        await deleteAbsenceAlert(personId, artDate)
        continue
      }

      const state = await getAbsenceAlert(personId, artDate)
      const taskLabel = activity.taskId ? (titles.get(activity.taskId) ?? activity.label ?? "la tarea") : (activity.label ?? "la tarea")
      // La persona volvió y volvió a ausentarse: episodio nuevo desde cero.
      const episodeStart = state?.episodeStart === fromStr ? state : null
      const lastAlerted = episodeStart?.lastAlertedSeconds ?? 0
      if (!shouldAlertAbsence(absence, lastAlerted)) continue

      // Supervisores de la(s) célula(s) con email de Slack configurado.
      const supervisorsPerCelula = await Promise.all([...info.celulas].map((celula) => listSupervisorsByCelula(celula)))
      const emails = supervisorsPerCelula
        .flat()
        .map((supervisor) => supervisor.slackEmail)
        .filter((email): email is string => Boolean(email && email.trim()))
      if (emails.length === 0) continue

      const text = lastAlerted === 0
        ? buildFirstAbsenceMessage(info.name, absence, taskLabel)
        : buildAbsenceFollowupMessage(info.name, absence, taskLabel)
      await sendSlackGapAlert(token, emails, text)
      sent += 1

      const alert: SlackAbsenceAlert = {
        personId,
        artDate,
        displayName: info.name,
        celulas: [...info.celulas],
        episodeStart: fromStr,
        taskLabel,
        lastAlertedSeconds: quantizeAbsenceSeconds(absence),
        alertCount: (episodeStart?.alertCount ?? 0) + 1,
      }
      await upsertAbsenceAlert(alert)
    }
    return sent
  } catch (error) {
    console.warn("[slack-gap-alerts] detectOngoingAbsences failed (fire-and-forget):", error)
    return 0
  }
}
