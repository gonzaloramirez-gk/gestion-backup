/**
 * Escaneo de encuestas de disponibilidad — "guardias de finde" (migration 058).
 *
 * El SYNC AUTOMÁTICO corre de MIÉRCOLES a VIERNES, 2 veces por día
 * (~09:30 y ~16:30 ART); el ÚLTIMO es el viernes ~10:30 ART (corte final
 * antes de la reunión de las 11:00) y después no hay más sync automático
 * (el re-escaneo manual con force siempre está disponible). Cada sync
 * automático refresca las reacciones (force) para
 * que la última decisión sobrescriba (last-write-wins). El worker recorre
 * los canales de weekend_channels y busca, en
 * el history desde el MIÉRCOLES (00:00 ART), el mensaje más reciente cuyo
 * texto incluya ≥3 de los 4 círculos del legend:
 *   :large_green_circle:  → both      (Sábado y Domingo)
 *   :large_orange_circle: → sunday    (Domingo solamente)
 *   :large_yellow_circle: → saturday  (Sábado solamente)
 *   :red_circle:          → none      (Ningún día)
 * La plantilla anterior usaba :large_red_circle: para "ninguno" — se sigue
 * aceptando como alias histórico (el texto lo contiene como subcadena de
 * "red_circle" y la reacción se mapea igual).
 * Por cada usuario que reaccionó guarda su elección (varias elecciones
 * distintas → la de mayor prioridad both > saturday > sunday > none y
 * conflict = 1) resuelta a persona: users.info(email) → people.google_email,
 * si no, vínculo manual slack_person_links, si no, person_id NULL.
 * El círculo rojo puro (solo none, sin otro día) NO se persiste ni se
 * muestra: no trabaja y no interesa. Rojo + día se resuelve por prioridad
 * (vale el día) con conflict = 1 y se muestra con Revisar.
 *
 * Plantilla oficial: buildWeekendPollText(sab, dom) genera el mensaje con
 * fechas/horario parametrizados. Se puede publicar con postWeekendPollAction
 * o pegarlo manual en Slack — el scan detecta el más reciente por canal.
 *
 * Best-effort total: un canal que falla se loguea y NO corta los demás; el
 * scan NUNCA lanza. Idempotente por (channel_id, message_ts) — re-scan
 * reemplaza las reacciones del mismo poll; con force=false los polls ya
 * guardados se saltean (0 llamadas extra a Slack).
 *
 * Este scan es LECTURA de datos (alimenta /guardias, Fase B): NO se gatea
 * por el kill-switch de notificaciones, solo por la ventana horaria.
 */
import { addDays, toArgDate, toArgHour, toArgMinute, toArgWeekday } from "@/lib/domain/date"
import { getPersonByEmail, getPersonById } from "@/lib/db/repos/people"
import { getSlackPersonLink } from "@/lib/db/repos/slack-person-links"
import {
  getWeekendPoll,
  listWeekendChannels,
  replaceWeekendPollReactions,
  upsertWeekendPoll,
} from "@/lib/db/repos/weekend"
import type { WeekendDayChoice } from "@/lib/db/schema"

const SLACK_API_BASE = "https://slack.com/api"

/** Los 4 emojis del legend de la encuesta (plantilla actual). */
export const WEEKEND_POLL_EMOJIS = [
  "large_green_circle",
  "large_orange_circle",
  "large_yellow_circle",
  "red_circle",
] as const

/** Alias histórico: la plantilla anterior usaba :large_red_circle:. */
const LEGACY_RED_CIRCLE = "large_red_circle"

/** Emoji → elección (green=ambos, orange=solo domingo, yellow=solo sábado, red=ninguno). */
const CHOICE_BY_EMOJI: Record<string, WeekendDayChoice> = {
  large_green_circle: "both",
  large_orange_circle: "sunday",
  large_yellow_circle: "saturday",
  red_circle: "none",
  [LEGACY_RED_CIRCLE]: "none",
}

/** Prioridad al elegir entre varias reacciones del mismo usuario. */
const CHOICE_PRIORITY: WeekendDayChoice[] = ["both", "saturday", "sunday", "none"]

/**
 * Ventana del sync AUTOMÁTICO (ART): miércoles y jueves 09:00–09:59 y
 * 16:00–16:59 (~09:30 y ~16:30); viernes 09:00–09:59 (temprano) y el CORTE
 * FINAL en la banda 10:30–10:39 (el worker tickea cada 5 min y el slot
 * día|turno dedupe, así que corre una sola vez en esa banda). Después de
 * 10:39 no hay más sync automático; el re-escaneo manual (force=true) sigue
 * disponible. La reunión de decisión es a las 11:00, de ahí el corte.
 */
export function isWeekendScanWindow(now: Date): boolean {
  // toArgWeekday: 0 = lunes … 2 = miércoles, 3 = jueves, 4 = viernes.
  const weekday = toArgWeekday(now)
  const hour = toArgHour(now)
  if (weekday === 2 || weekday === 3) return hour === 9 || hour === 16
  if (weekday === 4) {
    if (hour === 9) return true
    const minute = toArgMinute(now)
    return hour === 10 && minute >= 30 && minute < 40
  }
  return false
}

/** Cantidad de emojis del legend presentes en el texto (por nombre). */
export function countLegendEmojis(text: string): number {
  let count = 0
  for (const emoji of WEEKEND_POLL_EMOJIS) {
    if (text.includes(emoji)) count++
  }
  return count
}

/** La encuesta: texto con ≥3 de los 4 círculos (el legend está pegado en el texto). */
export function isWeekendPollMessage(text: string): boolean {
  return countLegendEmojis(text) >= 3
}

// ---------------------------------------------------------------------------
// Parseo best-effort de fechas ("sábado 05", "sábado 5 de septiembre", "12/09")
// ---------------------------------------------------------------------------

const MONTHS_ES: Record<string, number> = {
  enero: 1,
  febrero: 2,
  marzo: 3,
  abril: 4,
  mayo: 5,
  junio: 6,
  julio: 7,
  agosto: 8,
  septiembre: 9,
  setiembre: 9,
  octubre: 10,
  noviembre: 11,
  diciembre: 12,
}

export type ParsedWeekendDates = {
  saturdayDate: string | null
  sundayDate: string | null
}

function stripAccents(text: string): string {
  return text.normalize("NFD").replace(/[\u0300-\u036f]/g, "")
}

function pad2(n: number): string {
  return String(n).padStart(2, "0")
}

function toISO(year: number, month: number, day: number): string {
  return `${year}-${pad2(month)}-${pad2(day)}`
}

function daysInMonth(year: number, month: number): number {
  return new Date(year, month, 0).getDate()
}

/**
 * Resuelve un (day, month?, year?) a ISO usando referenceDate (la fecha del
 * scan, ART) para mes/año faltantes. Sin mes: se asume el mes de reference;
 * si el candidato queda en el PASADO se corre un mes (la encuesta apunta al
 * finde que viene). Sanity anti-basura: el ISO resultante DEBE caer en el
 * día de la semana que dice el texto (sábado/domingo) — si no, null (la
 * fecha queda editable después).
 */
function resolveParsedDate(
  day: number,
  month: number | null,
  year: number | null,
  referenceDate: string,
  requiredWeekday: number,
): string | null {
  const [refYear, refMonth] = referenceDate.split("-").map(Number)
  if (!refYear || !refMonth || day < 1 || day > 31) return null

  let y = year ?? refYear
  if (y < 100) y += 2000
  const m = month ?? refMonth

  let iso = toISO(y, m, Math.min(day, daysInMonth(y, m)))
  if (!month && iso < referenceDate) {
    // Mes siguiente (encuesta para el finde del mes que viene).
    const next = m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 }
    iso = toISO(next.y, next.m, Math.min(day, daysInMonth(next.y, next.m)))
  }

  const [iy, im, id] = iso.split("-").map(Number)
  return new Date(iy, im - 1, id).getDay() === requiredWeekday ? iso : null
}

/** Patrones de fecha pegados a la palabra, en orden de precisión. */
function parseDateWindow(
  window: string,
  referenceDate: string,
  requiredWeekday: number,
): string | null {
  // "sábado 5 de septiembre", "sábado 5 de septiembre de 2026"
  const monthName = window.match(/^\s*(?:a|:|,|-)?\s*(\d{1,2})\s*(?:de\s*)?([a-z]{3,})(?:\s+(?:de\s+)?(\d{4}))?/)
  if (monthName) {
    const month = MONTHS_ES[monthName[2]]
    if (month) {
      return resolveParsedDate(
        Number(monthName[1]),
        month,
        monthName[3] ? Number(monthName[3]) : null,
        referenceDate,
        requiredWeekday,
      )
    }
  }

  // "sábado 05/09", "sábado 5-9-2026"
  const numeric = window.match(/^\s*(?:a|:|,|-)?\s*(\d{1,2})\s*[\/\-]\s*(\d{1,2})(?:\s*[\/\-]\s*(\d{2,4}))?/)
  if (numeric) {
    return resolveParsedDate(
      Number(numeric[1]),
      Number(numeric[2]),
      numeric[3] ? Number(numeric[3]) : null,
      referenceDate,
      requiredWeekday,
    )
  }

  // "sábado 05" (solo día)
  const dayOnly = window.match(/^\s*(?:a|:|,|-)?\s*(\d{1,2})\b/)
  if (dayOnly) {
    return resolveParsedDate(Number(dayOnly[1]), null, null, referenceDate, requiredWeekday)
  }

  return null
}

/**
 * Busca una fecha después de CADA aparición de la palabra clave y devuelve
 * el primer parseo válido: en la encuesta real las fechas aparecen pegadas
 * a la primera mención ("Sábado 12 y Domingo 13") y el legend las repite
 * sin número después.
 */
function findDateAfterKeyword(
  normalized: string,
  keyword: "sabado" | "domingo",
  referenceDate: string,
  requiredWeekday: number,
): string | null {
  let from = 0
  for (;;) {
    const idx = normalized.indexOf(keyword, from)
    if (idx < 0) return null
    const window = normalized.slice(idx + keyword.length, idx + keyword.length + 30)
    const parsed = parseDateWindow(window, referenceDate, requiredWeekday)
    if (parsed) return parsed
    from = idx + 1
  }
}

/**
 * Fechas del finde según el texto de la encuesta. Best-effort: devuelve
 * null por lado cuando no puede resolverlo con certeza (la PM lo edita
 * después). referenceDate = fecha del scan en ISO ART (resuelve mes/año).
 */
export function parseWeekendDates(text: string, referenceDate: string): ParsedWeekendDates {
  const normalized = stripAccents(text.toLowerCase())
  return {
    saturdayDate: findDateAfterKeyword(normalized, "sabado", referenceDate, 6),
    sundayDate: findDateAfterKeyword(normalized, "domingo", referenceDate, 0),
  }
}

// ---------------------------------------------------------------------------
// Plantilla oficial de la encuesta + publicación
// ---------------------------------------------------------------------------

/** Horario por defecto de la guardia (editable al publicar). */
export const WEEKEND_POLL_DEFAULT_HOURS = "9 a 13hs"

const MONTHS_ES_CAPITALIZED = [
  "",
  "Enero",
  "Febrero",
  "Marzo",
  "Abril",
  "Mayo",
  "Junio",
  "Julio",
  "Agosto",
  "Septiembre",
  "Octubre",
  "Noviembre",
  "Diciembre",
]

function parseIsoDayMonth(iso: string): { day: number; month: number } | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso.trim())
  if (!match) return null
  const month = Number(match[2])
  const day = Number(match[3])
  if (!Number.isInteger(day) || !Number.isInteger(month) || month < 1 || month > 12 || day < 1 || day > 31) {
    return null
  }
  return { day, month }
}

/**
 * Texto oficial de la encuesta de guardias de fin de semana.
 * Fechas y horario parametrizados; el resto es el cuerpo fijo (Mercado Libre
 * con SPE Monitor/M6/1688, Shopee, Proxy/Temu y horas extraordinarias LCT).
 * El legend usa los 4 emojis exactos que lee el scan (≥1 reacción cuenta,
 * varias elecciones marcan conflicto). Español neutro.
 */
export function buildWeekendPollText(
  saturdayISO: string,
  sundayISO: string,
  opts?: { hours?: string },
): string {
  const hours = opts?.hours?.trim() || WEEKEND_POLL_DEFAULT_HOURS
  const sab = parseIsoDayMonth(saturdayISO)
  const dom = parseIsoDayMonth(sundayISO)
  let dateLine: string
  if (sab && dom) {
    if (sab.month === dom.month) {
      dateLine = `Este sábado ${sab.day} y domingo ${dom.day} de ${MONTHS_ES_CAPITALIZED[dom.month]} necesitamos cubrir guardias de ${hours}.`
    } else {
      dateLine = `Este sábado ${sab.day} de ${MONTHS_ES_CAPITALIZED[sab.month]} y domingo ${dom.day} de ${MONTHS_ES_CAPITALIZED[dom.month]} necesitamos cubrir guardias de ${hours}.`
    }
  } else {
    dateLine = `Este fin de semana (${saturdayISO} / ${sundayISO}) necesitamos cubrir guardias de ${hours}.`
  }
  return [
    "<!channel> Les dejo la encuesta de disponibilidad para las guardias del fin de semana.",
    dateLine,
    "",
    "La guardia consiste en el monitoreo de Mercado Libre (SPE Monitor, M6 y planilla 1688), Shopee y Proxy/Temu.",
    `Horario: ${hours} ambos días.`,
    "Las horas se reconocen como horas extraordinarias según LCT 20.744.",
    "",
    "Por favor reaccionen a este mensaje según su disponibilidad:",
    ":large_green_circle: Sábado y Domingo",
    ":large_orange_circle: Domingo solamente",
    ":large_yellow_circle: Sábado solamente",
    ":red_circle: Ningún día disponible",
  ].join("\n")
}

/**
 * Publica la plantilla en un canal (chat.postMessage). Devuelve el ts del
 * mensaje para re-escanearlo. Lanza con mensaje en español neutro; la action
 * lo convierte en { ok:false, error }.
 */
export async function postWeekendPollToSlack(channelId: string, text: string): Promise<string> {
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
  const payload = (await response.json()) as { ok: boolean; error?: string; ts?: string }
  if (!payload.ok) throw new Error(`Slack rechazó la publicación: ${payload.error ?? "ok:false"}`)
  if (!payload.ts) throw new Error("Slack no devolvió el identificador del mensaje")
  return payload.ts
}

// ---------------------------------------------------------------------------
// Scan
// ---------------------------------------------------------------------------

export type WeekendScanSummary = {
  /** Canales configurados en weekend_channels. */
  channels: number
  /** Canales procesados sin error (con o sin encuesta). */
  ok: number
  /** Canales que fallaron (history/reacciones/BD) — el worker reintenta. */
  failed: number
  pollsFound: number
  reactionsStored: number
}

export type WeekendScanOptions = {
  /** Re-escaneo manual: reemplaza reacciones y corre siempre (sin ventana). */
  force?: boolean
  /** Reloj inyectable (tests). Default: ahora. */
  now?: Date
}

type SlackPayload = { ok: boolean; error?: string }

async function slackGet<T extends SlackPayload>(
  token: string,
  method: string,
  params: Record<string, string>,
): Promise<T> {
  const url = `${SLACK_API_BASE}/${method}?${new URLSearchParams(params).toString()}`
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  return (await response.json()) as T
}

/** users.info de Slack — devuelve el email del perfil o null (log + seguir). */
async function fetchSlackEmail(token: string, slackUserId: string): Promise<string | null> {
  const payload = await slackGet<{
    ok: boolean
    error?: string
    user?: { profile?: { email?: string } }
  }>(token, "users.info", { user: slackUserId })
  if (!payload.ok) {
    console.warn(`[weekend-poll] users.info falló para ${slackUserId}: ${payload.error ?? "ok:false"}`)
    return null
  }
  return payload.user?.profile?.email ?? null
}

/**
 * Aliases permanentes de email de Slack → person.id (clave en minúsculas,
 * extensible con más casos especiales).
 * Casos especiales: Slack U09UYPF8ULB siempre informa
 * matcheador2@grupokelsoft.com pero es fabricio.sanabria, y el Slack de
 * Elias Espinola informa matcheador1@grupokelsoft.com pero es
 * elias.espinola (person.id = normalizePersonName("Elias Espinola"), misma
 * convención que fabricio.sanabria; el vínculo manual en slack_person_links
 * ya está cargado; el alias cubre el rescan con o sin vínculo).
 */
const EMAIL_ALIASES: Record<string, string> = {
  "matcheador1@grupokelsoft.com": "elias.espinola",
  "matcheador2@grupokelsoft.com": "fabricio.sanabria",
}

/**
 * Identidad de un usuario de Slack: vínculo manual slack_person_links (manda
 * si existe) → alias permanente de email → people.google_email; si no,
 * NULL. Los fetch a users.info se cachean por scan (un usuario aparece en
 * varios canales).
 */
async function resolvePersonId(
  token: string,
  slackUserId: string,
  cache: Map<string, string | null>,
): Promise<string | null> {
  const cached = cache.get(slackUserId)
  if (cached !== undefined) return cached

  let personId: string | null = null
  // El vínculo manual manda si existe (precedence sobre alias y email).
  const manual = await getSlackPersonLink(slackUserId)
  if (manual) {
    cache.set(slackUserId, manual.personId)
    return manual.personId
  }
  try {
    const email = await fetchSlackEmail(token, slackUserId)
    if (email) {
      // Alias permanente antes del lookup genérico por email.
      const aliased = EMAIL_ALIASES[email.toLowerCase()]
      if (aliased) {
        const byId = await getPersonById(aliased)
        if (byId) personId = byId.id
        else {
          const byEmail = await getPersonByEmail(aliased)
          if (byEmail) personId = byEmail.id
        }
      }
      if (!personId) {
        const person = await getPersonByEmail(email)
        if (person) personId = person.id
      }
    }
  } catch (error) {
    // users.info caído NO corta la cadena: queda NULL y se guarda igual.
    console.warn(`[weekend-poll] users.info error para ${slackUserId}:`, error instanceof Error ? error.message : error)
  }
  cache.set(slackUserId, personId)
  return personId
}

/** Viernes − 2 días = miércoles de la misma semana (ART). */
function lastWednesdayEpochSeconds(todayArt: string): number {
  const [year, month, day] = addDays(todayArt, -2).split("-").map(Number)
  // Argentina es UTC-3 todo el año (sin DST): 00:00 ART == 03:00 UTC.
  return Math.floor(Date.UTC(year, month - 1, day, 3, 0, 0) / 1000)
}

/**
 * Escanea los canales de weekend_channels y guarda polls + reacciones
 * categorizadas. NUNCA lanza: cada canal corre en su propio try/catch y los
 * errores quedan en el summary (failed) para que el worker reintente.
 *
 * El sync AUTOMÁTICO (force=false) solo corre dentro de isWeekendScanWindow;
 * fuera de ventana vuelve vacío sin llamadas a Slack. El re-escaneo MANUAL
 * (force=true) siempre corre y reemplaza todas las reacciones del poll
 * (delete + insert en replaceWeekendPollReactions): la última decisión de
 * cada usuario sobrescribe, nunca se acumula.
 */
export async function scanWeekendPolls(
  options: WeekendScanOptions = {},
): Promise<WeekendScanSummary> {
  const summary: WeekendScanSummary = { channels: 0, ok: 0, failed: 0, pollsFound: 0, reactionsStored: 0 }
  const token = process.env.SLACK_BOT_TOKEN
  if (!token) {
    console.warn("[weekend-poll] skip (sin SLACK_BOT_TOKEN)")
    return summary
  }

  const now = options.now ?? new Date()
  // Fuera de ventana no hay sync automático: salida vacía sin llamadas a
  // Slack. El re-escaneo manual (force) siempre corre.
  if (!options.force && !isWeekendScanWindow(now)) {
    return summary
  }

  let channels
  try {
    channels = await listWeekendChannels()
  } catch (error) {
    console.error("[weekend-poll] no se pudieron listar weekend_channels:", error instanceof Error ? error.message : error)
    return summary
  }
  if (channels.length === 0) return summary

  const todayArt = toArgDate(now.toISOString())
  const oldest = String(lastWednesdayEpochSeconds(todayArt))
  const identityCache = new Map<string, string | null>()

  for (const channel of channels) {
    summary.channels++
    try {
      const history = await slackGet<{
        ok: boolean
        error?: string
        messages?: Array<{ ts: string; text: string }>
      }>(token, "conversations.history", { channel: channel.channelId, oldest, limit: "200" })
      if (!history.ok || !history.messages) {
        console.warn(
          `[weekend-poll] conversations.history falló (${channel.celula} ${channel.channelId}): ${history.error ?? "ok:false"}`,
        )
        summary.failed++
        continue
      }

      // El mensaje de la encuesta: el MÁS RECIENTE de los que traen el legend.
      const matches = history.messages.filter(
        (m) => typeof m.text === "string" && isWeekendPollMessage(m.text),
      )
      if (matches.length === 0) {
        summary.ok++
        continue
      }
      const message = matches.reduce((best, m) => (Number(m.ts) > Number(best.ts) ? m : best))

      // Idempotencia: el poll ya está guardado → saltear (salvo force).
      if (!options.force) {
        const existing = await getWeekendPoll(channel.channelId, message.ts)
        if (existing) {
          summary.ok++
          continue
        }
      }

      const dates = parseWeekendDates(message.text, todayArt)

      const reactionsPayload = await slackGet<{
        ok: boolean
        error?: string
        message?: { reactions?: Array<{ name: string; users?: string[] }> }
      }>(token, "reactions.get", { channel: channel.channelId, timestamp: message.ts })
      if (!reactionsPayload.ok || !reactionsPayload.message) {
        console.warn(
          `[weekend-poll] reactions.get falló (${channel.celula} ${channel.channelId}): ${reactionsPayload.error ?? "ok:false"}`,
        )
        summary.failed++
        continue
      }

      // Reacciones → elección por usuario (una sola por usuario).
      const choicesByUser = new Map<string, Set<WeekendDayChoice>>()
      for (const reaction of reactionsPayload.message.reactions ?? []) {
        const choice = CHOICE_BY_EMOJI[reaction.name]
        if (!choice) continue
        for (const slackUserId of reaction.users ?? []) {
          const set = choicesByUser.get(slackUserId) ?? new Set<WeekendDayChoice>()
          set.add(choice)
          choicesByUser.set(slackUserId, set)
        }
      }

      const rows = [...choicesByUser.keys()].sort()
      const reactionInputs = []
      for (const slackUserId of rows) {
        const choices = choicesByUser.get(slackUserId)!
        // Varias elecciones distintas → la de mayor prioridad + conflict=1.
        // Rojo solo (none puro) no se persiste: no trabaja y no interesa.
        // Rojo + día vale el día por prioridad y queda con conflict = 1.
        const dayChoice = CHOICE_PRIORITY.find((choice) => choices.has(choice))!
        if (dayChoice === "none") continue
        reactionInputs.push({
          slackUserId,
          personId: await resolvePersonId(token, slackUserId, identityCache),
          dayChoice,
          conflict: choices.size > 1 ? 1 : 0,
        })
      }

      const pollId = await upsertWeekendPoll({
        channelId: channel.channelId,
        messageTs: message.ts,
        saturdayDate: dates.saturdayDate,
        sundayDate: dates.sundayDate,
        rawText: message.text,
      })
      summary.reactionsStored += await replaceWeekendPollReactions(pollId, reactionInputs)
      summary.pollsFound++
      summary.ok++
    } catch (error) {
      // Fallo del canal (red, Slack, BD): se loguea y se siguen los demás.
      console.error(
        `[weekend-poll] canal ${channel.celula} (${channel.channelId}) falló:`,
        error instanceof Error ? error.message : error,
      )
      summary.failed++
    }
  }

  return summary
}
