/**
 * Bot de Slack de captchas — aviso edge-triggered de pendientes y ranking top
 * 10 de workers. Corre dentro del sync-worker (VPS), best-effort: ningún fallo
 * rompe el tick.
 *
 * Datos:
 *  - pendientes: `turker/status` ({ pending, active }) con las MISMAS cookies
 *    diarias del sync de ranking (captcha_sync_state).
 *  - ranking: `turker/completed` ya sincronizado en captcha_tasks; se reusa el
 *    mismo pipeline de agregación que /captchas (workers, sin supervisores ni
 *    "Sin célula").
 */
import {
  getCaptchaSyncState,
} from "@/lib/db/repos/captcha-sync-switch"
import { getCaptchaEmailLinksMap } from "@/lib/db/repos/captcha-links-switch"
import { listCaptchaTasksByDate } from "@/lib/db/repos/captcha-tasks-switch"
import { listMembersGlobalWithPerson } from "@/lib/db/repos/members-switch"
import { listGuardiasPreloadedUsers } from "@/lib/db/repos/users-switch"
import {
  aggregateCaptchaUserDay,
  captchaSupervisorSets,
  joinCaptchaWithRoster,
  rankCaptchaCompletedPlusBanned,
  splitCaptchaSupervisors,
} from "@/lib/domain/captcha"
import {
  artHHMM,
  buildPendingVars,
  buildRankingVars,
  isPendingPollWindow,
  pickTemplateIndex,
  rankingCutFor,
  renderTemplate,
  shouldAlert,
  type CaptchaBotRankingCut,
  type CaptchaBotVars,
} from "@/lib/domain/captcha-slack-bot"
import { toArgDate } from "@/lib/domain/date"
import { runCaptchaTick } from "@/lib/services/captcha-sync"
import { isHoliday } from "@/lib/services/holidays"
import {
  claimCaptchaBotRankingSlot,
  finalizeCaptchaBotMessage,
  getCaptchaBotConfig,
  lastCaptchaBotMessage,
  listCaptchaBotMessages,
  listCaptchaBotTemplates,
  recordCaptchaBotPending,
  recordCaptchaBotRankingManual,
  setCaptchaBotPendingAbove,
  type CaptchaBotKind,
  type CaptchaBotTemplate,
} from "@/lib/db/repos/captcha-slack-bot-switch"

const SLACK_API_BASE = "https://slack.com/api"
export const CAPTCHA_STATUS_URL = "https://tasks.joinvillecontrol.com/api/turker/status"

/** Corte → tipo de plantilla. El sábado (corte único) usa las de cierre. */
const KIND_BY_CUT: Record<CaptchaBotRankingCut, CaptchaBotKind> = {
  temporal: "ranking_temporal",
  cierre: "ranking_cierre",
  saturday: "ranking_cierre",
}

/** Mismo UA que el sync de completed (el proveedor solo sirve el JSON a mobile). */
const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1"

export type TurkerStatus = { pending: number; active: unknown }

/** Header de cookies del día (mismo formato que lib/services/captcha-sync.ts). */
async function cookieHeaderFor(artDate: string): Promise<string> {
  const state = await getCaptchaSyncState(artDate)
  const cookie0 = state?.session_cookie_0?.trim() ?? ""
  const cookie1 = state?.session_cookie_1?.trim() ?? ""
  return [
    cookie0 ? `AWSELBAuthSessionCookie-0=${cookie0}` : null,
    cookie1 ? `AWSELBAuthSessionCookie-1=${cookie1}` : null,
  ]
    .filter((part): part is string => part !== null)
    .join("; ")
}

/**
 * Lee el estado operativo del proveedor. Null ante cualquier fallo (red,
 * status no-ok, JSON inválido) — el caller simplemente no hace nada.
 */
export async function fetchTurkerStatus(
  cookieHeader: string,
  fetchImpl: typeof fetch = fetch,
): Promise<TurkerStatus | null> {
  if (!cookieHeader) return null
  try {
    const response = await fetchImpl(CAPTCHA_STATUS_URL, {
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "*/*",
        referer: "https://tasks.joinvillecontrol.com/",
        "user-agent": IPHONE_UA,
        cookie: cookieHeader,
      },
    })
    if (!response.ok) return null
    const payload = (await response.json()) as { pending?: unknown; active?: unknown }
    const pending = Number(payload?.pending)
    if (!Number.isFinite(pending)) return null
    return { pending, active: payload?.active ?? null }
  } catch {
    return null
  }
}

/**
 * Top 10 de workers por completed + baneos del día ART. Reusa el pipeline de
 * /captchas: agrega, joinea con el roster y saca a los supervisores y a los no
 * matcheables ("Sin célula"). Global (sin filtro de célula).
 */
export async function buildCaptchaRanking(
  artDate: string,
): Promise<Array<{ displayName: string; completed: number }>> {
  const rows = await listCaptchaTasksByDate(artDate)
  const stats = aggregateCaptchaUserDay(
    rows.map((row) => ({
      id: row.id,
      phone_id: row.phone_id,
      host: row.host,
      provider: row.provider,
      completion_reason: row.completion_reason,
      completed_by: row.completed_by,
      created_at: row.created_at ?? 0,
      claimed_at: row.claimed_at,
      completed_at: row.completed_at,
    })),
  )
  if (stats.length === 0) return []
  const manualLinks = await getCaptchaEmailLinksMap(stats.map((entry) => entry.email))
  const members = await listMembersGlobalWithPerson()
  const roster = members.map((member) => ({
    email: member.email,
    personId: member.personId,
    displayName: member.displayName ?? member.name,
    picture: member.picture ?? null,
    celula: member.celula,
  }))
  const { ranked, unmapped } = joinCaptchaWithRoster(stats, roster, manualLinks)

  const preloadedSupervisors = await listGuardiasPreloadedUsers()
  const { personIds: supervisorPersonIds, emails: supervisorEmails } = captchaSupervisorSets(preloadedSupervisors)
  const split = splitCaptchaSupervisors(ranked, unmapped, supervisorPersonIds, supervisorEmails)
  return rankCaptchaCompletedPlusBanned(split.workers, null).map((row) => ({
    displayName: row.displayName,
    completed: row.completed + row.banned,
  }))
}

/** Elige plantilla (evitando la última usada) y renderiza las variables. */
function renderFromBank(
  templates: CaptchaBotTemplate[],
  lastTemplateId: string | null,
  vars: CaptchaBotVars,
): { text: string; templateId: string | null } | null {
  if (templates.length === 0) return null
  const lastIndex = lastTemplateId ? templates.findIndex((tpl) => tpl.id === lastTemplateId) : -1
  const index = pickTemplateIndex(templates.length, lastIndex === -1 ? null : lastIndex)
  const template = templates[index]
  if (!template) return null
  return { text: renderTemplate(template.body, vars), templateId: template.id }
}

/** Postea un mensaje al canal configurado. Lanza si Slack rechaza. */
export async function postCaptchaMessage(channelId: string, text: string): Promise<void> {
  const token = process.env.SLACK_BOT_TOKEN?.trim()
  if (!token) throw new Error("Falta SLACK_BOT_TOKEN")
  const channel = channelId.trim()
  if (!channel) throw new Error("Falta el canal")
  if (!text.trim()) throw new Error("Texto vacío")
  const response = await fetch(`${SLACK_API_BASE}/chat.postMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ channel, text, mrkdwn: true }),
  })
  const payload = (await response.json()) as { ok: boolean; error?: string }
  if (!payload.ok) throw new Error(`Slack rechazó la publicación: ${payload.error ?? "ok:false"}`)
}

/**
 * Aviso de pendientes. Sólo corre en ventana (feriados incluidos: el
 * encolamiento no se detiene), con canal y cookies vigentes. Edge-triggered:
 * avisa al cruzar >umbral y siempre persiste el nuevo estado. Best-effort:
 * nunca lanza.
 */
export async function runCaptchaPendingCheck(now: Date): Promise<void> {
  try {
    const config = await getCaptchaBotConfig()
    if (!config.enabled || !config.channelId) return
    // Ventana del aviso (lun-vie 09:15–17:35, sáb 09:00–13:00, franja bloqueada
    // 13:00–14:00 lun-vie): fuera de ahí no se consulta ni se avisa.
    if (!isPendingPollWindow(now)) return
    const artDate = toArgDate(now.toISOString())
    const cookie = await cookieHeaderFor(artDate)
    if (!cookie) return
    const status = await fetchTurkerStatus(cookie)
    if (!status) return

    const { alert, nextAbove } = shouldAlert(status.pending, config.pendingThreshold, config.pendingAbove)
    // Re-chequeo al momento del post: si el fetch se estiró y la ventana ya
    // cerró (ej. arrancó 17:35:50 y terminó 17:36:10), no se postea.
    if (alert && isPendingPollWindow(new Date())) {
      const text = renderFromBank(
        await listCaptchaBotTemplates("pending"),
        (await lastCaptchaBotMessage("pending"))?.templateId ?? null,
        buildPendingVars({
          fecha: artDate,
          hora: artHHMM(now),
          pendientes: status.pending,
          umbral: config.pendingThreshold,
        }),
      )
      try {
        if (text) {
          await postCaptchaMessage(config.channelId, text.text)
          await recordCaptchaBotPending({
            text: text.text,
            templateId: text.templateId,
            channelId: config.channelId,
            status: "ok",
            error: null,
          })
        }
      } catch (error) {
        console.warn(`[captcha-bot] aviso de pendientes falló:`, error instanceof Error ? error.message : error)
      }
    }
    // POLÍTICA (at-least-once): primero se publica y recién después se marca
    // `pending_above`. No es un descuido. Si el proceso muere en la ventana
    // entre el 200 de Slack y este update, el aviso se DUPLICA en la corrida
    // siguiente; la ventana queda acotada exactamente a esa muerte inmediata.
    // El orden inverso (marcar antes de publicar) perdería el cruce y no lo
    // recuperaría solo: el edge quedaría marcado sin avisar hasta que la cola
    // vuelva a bajar y cruzar el umbral, que para un backlog puede ser horas.
    // Para una alerta operativa, una alerta perdida es peor que una repetida.
    await setCaptchaBotPendingAbove(nextAbove)
  } catch (error) {
    console.warn(`[captcha-bot] pending check error:`, error instanceof Error ? error.message : error)
  }
}

/**
 * Lease del slot de ranking. `created_at` es la única marca de tiempo que la
 * tabla ya tiene, así que es el timestamp del reclamo. Diez minutos superan
 * cualquier corrida viva (el presupuesto del job es ~90 s), así que un slot
 * `pending` más viejo que esto pertenece a una corrida muerta.
 */
const RANKING_SLOT_LEASE_MS = 10 * 60 * 1000

/**
 * U3a-3 — reclama el slot del ranking, recuperando un reclamo muerto.
 *
 * `claimCaptchaBotRankingSlot` reserva el slot en `pending` ANTES de publicar y
 * su `ON CONFLICT DO NOTHING` da por tomado cualquier `pending` previo. Un corte
 * entre reservar y publicar (o entre publicar y finalizar) dejaba el slot
 * trabado para siempre y el ranking del corte se perdía en silencio. Acá un
 * `pending` más viejo que el lease se retoma; uno fresco se respeta (corrida en
 * vuelo, o ya publicada pero todavía sin finalizar).
 */
async function claimRankingSlotOrRecoverStale(
  slot: string,
  kind: CaptchaBotKind,
  now: Date,
): Promise<boolean> {
  if (await claimCaptchaBotRankingSlot(slot, kind)) return true
  // Ya existe: sólo se recupera un reclamo viejo que nunca finalizó.
  const recent = await listCaptchaBotMessages(200)
  const row = recent.find((message) => message.slot === slot)
  if (!row || row.status !== "pending") return false
  const claimedAt = Date.parse(row.createdAt)
  if (!Number.isFinite(claimedAt)) return false
  return now.getTime() - claimedAt >= RANKING_SLOT_LEASE_MS
}

/**
 * Posteo de ranking si toca un corte. Fuerza un tick fresco antes de armar la
 * tabla y dedupea por slot persistido (restart-safe). Best-effort: nunca lanza.
 */
export async function runCaptchaRankingPostIfDue(now: Date): Promise<void> {
  try {
    const config = await getCaptchaBotConfig()
    // `enabled` es el maestro; `rankingEnabled` apaga solo los cortes de
    // ranking y deja vivo el aviso de pendientes.
    if (!config.enabled || !config.rankingEnabled || !config.channelId) return
    const artDate = toArgDate(now.toISOString())
    if (await isHoliday(artDate)) return
    const cut = rankingCutFor(now, {
      weekdayTemporal: config.weekdayTemporal,
      weekdayCierre: config.weekdayCierre,
      saturdayCut: config.saturdayCut,
    })
    if (!cut) return

    const kind = KIND_BY_CUT[cut]
    const slot = `${artDate}|ranking|${cut}`
    if (!(await claimRankingSlotOrRecoverStale(slot, kind, now))) return

    try {
      await runCaptchaTick(now)
      const rows = await buildCaptchaRanking(artDate)
      const rendered = renderFromBank(
        await listCaptchaBotTemplates(kind),
        (await lastCaptchaBotMessage(kind))?.templateId ?? null,
        buildRankingVars({ fecha: artDate, hora: artHHMM(now), rows }),
      )
      if (!rendered) {
        await finalizeCaptchaBotMessage(slot, {
          status: "error",
          text: "",
          templateId: null,
          channelId: config.channelId,
          error: "Sin plantillas de ranking",
        })
        return
      }
      await postCaptchaMessage(config.channelId, rendered.text)
      await finalizeCaptchaBotMessage(slot, {
        status: "ok",
        text: rendered.text,
        templateId: rendered.templateId,
        channelId: config.channelId,
        error: null,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await finalizeCaptchaBotMessage(slot, {
        status: "error",
        text: "",
        templateId: null,
        channelId: config.channelId,
        error: message,
      }).catch(() => undefined)
      console.warn(`[captcha-bot] ranking ${cut} falló:`, message)
    }
  } catch (error) {
    console.warn(`[captcha-bot] ranking check error:`, error instanceof Error ? error.message : error)
  }
}

/**
 * Envío MANUAL del ranking (botón de la tab Bot). Ignora horario, feriado y
 * kill-switch porque es una acción explícita del supervisor/PM; solo exige
 * canal configurado. Fuerza un tick fresco y no compite con la dedupe de los
 * cortes (slot propio). Devuelve el texto enviado para feedback inmediato.
 */
export async function sendCaptchaRankingNow(
  now: Date,
  cut: "temporal" | "cierre" = "cierre",
): Promise<{ ok: true; text: string } | { ok: false; error: string }> {
  const config = await getCaptchaBotConfig()
  const channelId = config.channelId?.trim()
  if (!channelId) return { ok: false, error: "Configurá el ID del canal primero" }
  const kind = cut === "temporal" ? KIND_BY_CUT.temporal : KIND_BY_CUT.cierre
  try {
    await runCaptchaTick(now)
    const artDate = toArgDate(now.toISOString())
    const rows = await buildCaptchaRanking(artDate)
    const rendered = renderFromBank(
      await listCaptchaBotTemplates(kind),
      (await lastCaptchaBotMessage(kind))?.templateId ?? null,
      buildRankingVars({ fecha: artDate, hora: artHHMM(now), rows }),
    )
    if (!rendered) {
      return { ok: false, error: `No hay plantillas cargadas para el corte ${cut === "temporal" ? "temporal" : "de cierre"}` }
    }
    try {
      await postCaptchaMessage(channelId, rendered.text)
      await recordCaptchaBotRankingManual({
        kind,
        text: rendered.text,
        templateId: rendered.templateId,
        channelId,
        status: "ok",
        error: null,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      await recordCaptchaBotRankingManual({
        kind,
        text: rendered.text,
        templateId: rendered.templateId,
        channelId,
        status: "error",
        error: message,
      }).catch(() => undefined)
      return { ok: false, error: message }
    }
    return { ok: true, text: rendered.text }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "No se pudo enviar el ranking" }
  }
}

/** Tipo de corte (re-export para el worker). */
export type { CaptchaBotRankingCut }
