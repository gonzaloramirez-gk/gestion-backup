/**
 * Escaneo de encuestas de disponibilidad — "guardias de finde" (migration 058).
 *
 * El SYNC AUTOMÁTICO corre MARTES y MIÉRCOLES (09:xx y 16:xx ART) y JUEVES
 * (09:xx y 10:xx ART); la decisión de guardias es los JUEVES y el ÚLTIMO tick
 * automático es el jueves 10:00 ART (el worker tickea cada 5 min y el slot
 * día|hora dedupe, así que corre una sola vez por banda). Después de la hora
 * 10 del jueves ya no hay más sync automático: el re-escaneo manual con
 * force=true sigue disponible siempre. Cada sync automático refresca las
 * reacciones (force) para que la última decisión sobrescriba (last-write-wins).
 *
 * El scan lee SOLO el canal general único (weekendGeneralChannelId(), default
 * WEEKEND_GENERAL_CHANNEL_ID, sobreescribible con la env
 * SLACK_WEEKEND_CHANNEL_ID) y busca, en el history de los últimos 14 días, el
 * mensaje más reciente cuyo texto incluya ≥3 de los 4 círculos del legend:
 *   :large_green_circle:  → both      (Sábado y Domingo)
 *   :large_orange_circle: → sunday    (Domingo solamente)
 *   :large_yellow_circle: → saturday  (Sábado solamente)
 *   :red_circle:          → none      (Ningún día)
 * La plantilla anterior usaba :large_red_circle: para "ninguno" — se sigue
 * aceptando como alias histórico (el texto lo contiene como subcadena de
 * "red_circle" y la reacción se mapea igual).
 *
 * El bot DEBE ser miembro de ese canal (channels:history + reactions:read +
 * users:read.email) para que conversations.history y reactions.get funcionen.
 *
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
 * o pegarlo manual en Slack — el scan detecta el más reciente del canal.
 *
 * Best-effort total: el scan NUNCA lanza; cualquier fallo (red/Slack/BD)
 * queda en el summary como failed para que el worker reintente. Idempotente
 * por (channel_id, message_ts) — re-scan reemplaza las reacciones del mismo
 * poll; con force=false el poll ya guardado se saltea (0 llamadas extra a
 * Slack).
 *
 * Este scan es LECTURA de datos (alimenta /guardias, Fase B): NO se gatea
 * por el kill-switch de notificaciones, solo por la ventana horaria.
 */
import { addDays, toArgDate, toArgHour, toArgWeekday } from "@/lib/domain/date"
import { getPersonByEmail, getPersonById } from "@/lib/db/repos/people-switch"
import { getSlackPersonLink } from "@/lib/db/repos/slack-person-links-switch"
import {
  getWeekendPoll,
  replaceWeekendPollReactions,
  upsertWeekendPoll,
} from "@/lib/db/repos/weekend-switch"
import { AVAILABILITY_DAYS, type AvailabilityDay } from "@/lib/domain/weekend-availability"
import type { WeekendDayChoice } from "@/lib/db/schema"

const SLACK_API_BASE = "https://slack.com/api"

/**
 * Canal general único de la encuesta de guardias de finde (producción).
 * Reemplaza el viejo mapa célula → canal: ahora hay un solo canal para todas
 * las células y el scan lo lee completo.
 */
export const WEEKEND_GENERAL_CHANNEL_ID = "C02M096A9B5"

/**
 * Canal que escanea el worker. Por defecto el general de producción; se puede
 * sobreescribir con la env SLACK_WEEKEND_CHANNEL_ID (staging/pruebas) sin
 * tocar código. El bot tiene que ser miembro del canal resultante.
 */
export function weekendGeneralChannelId(): string {
  return process.env.SLACK_WEEKEND_CHANNEL_ID?.trim() || WEEKEND_GENERAL_CHANNEL_ID
}

/** Emojis del legend de la encuesta (plantilla actual + multi-día). */
export const WEEKEND_POLL_EMOJIS = [
  "large_green_circle",
  "large_orange_circle",
  "large_yellow_circle",
  "large_blue_circle",
  "white_circle",
  "red_circle",
] as const

/** Alias histórico: la plantilla anterior usaba :large_red_circle:. */
const LEGACY_RED_CIRCLE = "large_red_circle"

/**
 * Emoji → elección. Plantilla vieja: green=ambos, orange=domingo,
 * yellow=sábado, red=ninguno. Plantilla multi-día (2026-11-04): blue=lunes,
 * white=martes (la precisión real viaja en `available_days`).
 */
const CHOICE_BY_EMOJI: Record<string, WeekendDayChoice> = {
  large_green_circle: "both",
  large_orange_circle: "sunday",
  large_yellow_circle: "saturday",
  large_blue_circle: "monday",
  white_circle: "tuesday",
  red_circle: "none",
  [LEGACY_RED_CIRCLE]: "none",
}

/** Prioridad al elegir entre varias reacciones del mismo usuario. */
const CHOICE_PRIORITY: WeekendDayChoice[] = ["both", "saturday", "sunday", "friday", "monday", "tuesday", "none"]

/**
 * Ventana del sync AUTOMÁTICO (ART). La decisión de guardias es los JUEVES:
 *   - martes y miércoles: banda de 09:00 y de 16:00.
 *   - jueves: banda de 09:00 y de 10:00 (el último tick de actualización es
 *     el jueves 10:00 ART).
 * Cualquier otro día/hora → false. El re-escaneo manual (force=true) siempre
 * corre, incluso fuera de ventana.
 */
export function isWeekendScanWindow(now: Date): boolean {
  // toArgWeekday: 0 = lunes, 1 = martes, 2 = miércoles, 3 = jueves, 4 = viernes.
  const weekday = toArgWeekday(now)
  const hour = toArgHour(now)
  if (weekday === 1 || weekday === 2) return hour === 9 || hour === 16
  if (weekday === 3) return hour === 9 || hour === 10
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
  /** Fecha del feriado pegado nombrado en el texto (viernes o lunes), o null. */
  extraDate: string | null
  /** Qué feriado pegado se nombró (para la ventana estirada). */
  extraDay: "friday" | "monday" | null
  /**
   * Lista COMPLETA de fechas de la encuesta, en orden (migración 119): sábado,
   * domingo y los días extra nombrados (viernes / lunes / martes). Vacía si no
   * se pudo parsear ninguna.
   */
  days: string[]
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
  keyword: "sabado" | "domingo" | "viernes" | "lunes" | "martes",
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
 * También reconoce el feriado pegado nombrado en la leyenda (viernes/lunes):
 * `extraDate` + `extraDay` alimentan la ventana estirada y la 3ª fecha del
 * poll.
 */
export function parseWeekendDates(text: string, referenceDate: string): ParsedWeekendDates {
  const normalized = stripAccents(text.toLowerCase())
  const fridayDate = findDateAfterKeyword(normalized, "viernes", referenceDate, 5)
  const mondayDate = findDateAfterKeyword(normalized, "lunes", referenceDate, 1)
  const tuesdayDate = findDateAfterKeyword(normalized, "martes", referenceDate, 2)
  const saturdayDate = findDateAfterKeyword(normalized, "sabado", referenceDate, 6)
  const sundayDate = findDateAfterKeyword(normalized, "domingo", referenceDate, 0)
  // Lista completa (multi-día 2026-11-04): cronológica, sin repetir y solo con
  // fechas contiguas al finde (vie/sáb/dom/lun/mar).
  const days = [fridayDate, saturdayDate, sundayDate, mondayDate, tuesdayDate]
    .filter((date): date is string => date !== null)
    .filter((date, index, all) => all.indexOf(date) === index)
    .sort()
  return {
    saturdayDate,
    sundayDate,
    // Con ambos feriados nombrados gana el lunes (extensión de la ventana).
    extraDate: mondayDate ?? fridayDate ?? null,
    extraDay: mondayDate ? "monday" : fridayDate ? "friday" : null,
    days,
  }
}

/**
 * Fechas de la ventana a partir de un poll GUARDADO. `days_json` (migración 119)
 * manda; si falta —poll escaneado por un worker viejo— se deriva del TEXTO, que
 * siempre se guarda, quedándose solo con los días contiguos al finde del poll.
 * Sin nada parseable cae a `extraDate` (compat 093).
 */
export function pollWindowDates(poll: {
  days?: ReadonlyArray<string> | null
  saturdayDate: string | null
  sundayDate: string | null
  extraDate?: string | null
  rawText: string
  scannedAt: string
}): string[] | string | null {
  if (poll.days && poll.days.length > 0) return [...poll.days]
  const isoReference = (poll.scannedAt ?? "").slice(0, 10)
  const reference = /^\d{4}-\d{2}-\d{2}$/.test(isoReference) ? isoReference : toArgDate(new Date().toISOString())
  const parsed = parseWeekendDates(poll.rawText ?? "", reference)
  const sat = poll.saturdayDate
  const sun = poll.sundayDate
  const contiguous = parsed.days.filter(
    (date) => (!sat || date >= addDays(sat, -1)) && (!sun || date <= addDays(sun, 2)),
  )
  if (contiguous.length > 2) return contiguous
  return poll.extraDate ?? null
}

/** Read the legend itself, not the surrounding prose or fixed emoji colors. */export function parseWeekendLegend(text: string): Record<string, AvailabilityDay[]> {
  const result: Record<string, AvailabilityDay[]> = {}
  const normalized = stripAccents(text.toLowerCase())
  const names: Record<AvailabilityDay, string> = {
    friday: "viernes",
    saturday: "sabado",
    sunday: "domingo",
    monday: "lunes",
    tuesday: "martes",
  }
  for (const match of normalized.matchAll(
    /:(large_green_circle|large_orange_circle|large_yellow_circle|large_blue_circle|white_circle|red_circle):([^:\n]*)/g,
  )) {
    const days = AVAILABILITY_DAYS.filter(day => new RegExp(`\\b${names[day]}\\b`).test(match[2]))
    if (days.length) result[match[1]] = days
  }
  return result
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

/** Frase de días para la fecha: "sábado 12 y domingo 13 de Septiembre". */
function buildDaysPhrase(
  days: Array<{ wd: string; day: number; month: number }>,
): string {
  const sameMonth = days.every((day) => day.month === days[0].month)
  if (sameMonth) {
    const head = days.slice(0, -1).map((day) => `${day.wd} ${day.day}`)
    const last = days[days.length - 1]
    const list = days.length === 1 ? head[0] : `${head.join(", ")} y ${last.wd} ${last.day}`
    return `${list} de ${MONTHS_ES_CAPITALIZED[days[0].month]}`
  }
  return days.map((day) => `${day.wd} ${day.day} de ${MONTHS_ES_CAPITALIZED[day.month]}`).join(", ")
}

/** Leyenda del poll según los días reales de la ventana (siempre los 4 emojis). */
function buildLegend(extraDay: "friday" | "monday" | null): string[] {
  if (extraDay === "friday") {
    return [
      ":large_green_circle: Viernes, Sábado y Domingo",
      ":large_orange_circle: Domingo solamente",
      ":large_yellow_circle: Viernes y Sábado",
      ":red_circle: Ningún día disponible",
    ]
  }
  if (extraDay === "monday") {
    return [
      ":large_green_circle: Sábado, Domingo y Lunes",
      ":large_orange_circle: Domingo y Lunes",
      ":large_yellow_circle: Sábado solamente",
      ":red_circle: Ningún día disponible",
    ]
  }
  return [
    ":large_green_circle: Sábado y Domingo",
    ":large_orange_circle: Domingo solamente",
    ":large_yellow_circle: Sábado solamente",
    ":red_circle: Ningún día disponible",
  ]
}

/**
 * Texto oficial de la encuesta de guardias de fin de semana.
 * Fechas y horario parametrizados; el resto es el cuerpo fijo (Mercado Libre
 * con SPE Monitor/M6/1688, Shopee, Proxy/Temu y horas extraordinarias LCT).
 * El legend usa los 4 emojis exactos que lee el scan (≥1 reacción cuenta,
 * varias elecciones marcan conflicto). Español neutro.
 *
 * `extraDay` (ventana por feriado, T2/T3): cuando el viernes o el lunes pegado
 * al finde es feriado, la dateLine y la leyenda reflejan los días reales
 * (Vie/Sáb/Dom o Sáb/Dom/Lun) manteniendo los 4 emojis del legend para que el
 * scan siga detectando la encuesta (≥3).
 */
export function buildWeekendPollText(
  saturdayISO: string,
  sundayISO: string,
  opts?: { hours?: string; extraDay?: "friday" | "monday" | null },
): string {
  const hours = opts?.hours?.trim() || WEEKEND_POLL_DEFAULT_HOURS
  const extraDay = opts?.extraDay ?? null
  const sab = parseIsoDayMonth(saturdayISO)
  const dom = parseIsoDayMonth(sundayISO)
  const fri = extraDay === "friday" ? parseIsoDayMonth(addDays(saturdayISO, -1)) : null
  const mon = extraDay === "monday" ? parseIsoDayMonth(addDays(sundayISO, 1)) : null
  let dateLine: string
  if (extraDay === "friday" && fri && sab && dom) {
    dateLine = `Este ${buildDaysPhrase([
      { wd: "viernes", day: fri.day, month: fri.month },
      { wd: "sábado", day: sab.day, month: sab.month },
      { wd: "domingo", day: dom.day, month: dom.month },
    ])} necesitamos cubrir guardias de ${hours}.`
  } else if (extraDay === "monday" && mon && sab && dom) {
    dateLine = `Este ${buildDaysPhrase([
      { wd: "sábado", day: sab.day, month: sab.month },
      { wd: "domingo", day: dom.day, month: dom.month },
      { wd: "lunes", day: mon.day, month: mon.month },
    ])} necesitamos cubrir guardias de ${hours}.`
  } else if (sab && dom) {
    if (sab.month === dom.month) {
      dateLine = `Este sábado ${sab.day} y domingo ${dom.day} de ${MONTHS_ES_CAPITALIZED[dom.month]} necesitamos cubrir guardias de ${hours}.`
    } else {
      dateLine = `Este sábado ${sab.day} de ${MONTHS_ES_CAPITALIZED[sab.month]} y domingo ${dom.day} de ${MONTHS_ES_CAPITALIZED[dom.month]} necesitamos cubrir guardias de ${hours}.`
    }
  } else {
    dateLine = `Este fin de semana (${saturdayISO} / ${sundayISO}) necesitamos cubrir guardias de ${hours}.`
  }
  const daysCount = extraDay ? "los tres días." : "ambos días."
  return [
    "<!channel> Les dejo la encuesta de disponibilidad para las guardias del fin de semana.",
    dateLine,
    "",
    "La guardia consiste en el monitoreo de Mercado Libre (SPE Monitor, M6 y planilla 1688), Shopee y Proxy/Temu.",
    `Horario: ${hours} ${daysCount}`,
    "Las horas se reconocen como horas extraordinarias según LCT 20.744.",
    "",
    "Por favor reaccionen a este mensaje según su disponibilidad:",
    ...buildLegend(extraDay),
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
  /** 1 = canal general único procesado (0 si se salteó por token/ventana). */
  channels: number
  /** Canal procesado sin error (con o sin encuesta). */
  ok: number
  /** Canal que falló (history/reacciones/BD) — el worker reintenta. */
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
 * si existe) → alias permanente de email → people.google_email; si no, NULL.
 * Los fetch a users.info se cachean por scan para no repetir la llamada si el
 * mismo slack_user_id se resuelve más de una vez dentro de la misma corrida.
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

/**
 * Epoch (segundos) del inicio del lookback del history: hoy ART − 14 días a
 * las 00:00 ART. El sync automático arranca el martes y el último tick es el
 * jueves 10:00 ART, así que la encuesta pudo publicarse el lunes o antes; 14
 * días cubren de sobra ese mensaje sin depender del día del scan (un lookback
 * de miércoles a viernes lo perdería). Argentina es UTC−3 todo el año (sin
 * DST): 00:00 ART == 03:00 UTC.
 */
function historyOldestEpochSeconds(todayArt: string): number {
  const [year, month, day] = addDays(todayArt, -14).split("-").map(Number)
  return Math.floor(Date.UTC(year, month - 1, day, 3, 0, 0) / 1000)
}

/**
 * Escanea el canal general único (weekendGeneralChannelId()) y guarda el poll
 * más reciente con su legend + las reacciones categorizadas. NUNCA lanza: los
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

  const channelId = weekendGeneralChannelId()
  const todayArt = toArgDate(now.toISOString())
  const oldest = String(historyOldestEpochSeconds(todayArt))
  const identityCache = new Map<string, string | null>()

  summary.channels = 1
  try {
    const history = await slackGet<{
      ok: boolean
      error?: string
      messages?: Array<{ ts: string; text: string }>
    }>(token, "conversations.history", { channel: channelId, oldest, limit: "200" })
    if (!history.ok || !history.messages) {
      console.warn(
        `[weekend-poll] conversations.history falló (${channelId}): ${history.error ?? "ok:false"}`,
      )
      summary.failed++
      return summary
    }

    // El mensaje de la encuesta: el MÁS RECIENTE de los que traen el legend.
    const matches = history.messages.filter(
      (m) => typeof m.text === "string" && isWeekendPollMessage(m.text),
    )
    if (matches.length === 0) {
      summary.ok++
      return summary
    }
    const message = matches.reduce((best, m) => (Number(m.ts) > Number(best.ts) ? m : best))

    // Idempotencia: el poll ya está guardado → saltear (salvo force).
    if (!options.force) {
      const existing = await getWeekendPoll(channelId, message.ts)
      if (existing) {
        summary.ok++
        return summary
      }
    }

    const dates = parseWeekendDates(message.text, todayArt)

    const reactionsPayload = await slackGet<{
      ok: boolean
      error?: string
      message?: { reactions?: Array<{ name: string; users?: string[] }> }
    }>(token, "reactions.get", { channel: channelId, timestamp: message.ts })
    if (!reactionsPayload.ok || !reactionsPayload.message) {
      console.warn(
        `[weekend-poll] reactions.get falló (${channelId}): ${reactionsPayload.error ?? "ok:false"}`,
      )
      summary.failed++
      return summary
    }

    // Reacciones → elección por usuario (una sola por usuario).
    const legend = parseWeekendLegend(message.text)
    const daysByUser = new Map<string, Set<AvailabilityDay>>()
    const choicesByUser = new Map<string, Set<WeekendDayChoice>>()
    for (const reaction of reactionsPayload.message.reactions ?? []) {
      const choice = CHOICE_BY_EMOJI[reaction.name]
      if (!choice) continue
      for (const slackUserId of reaction.users ?? []) {
        const set = choicesByUser.get(slackUserId) ?? new Set<WeekendDayChoice>()
        set.add(choice)
        const days = daysByUser.get(slackUserId) ?? new Set<AvailabilityDay>()
        for (const day of legend[reaction.name] ?? []) days.add(day)
        daysByUser.set(slackUserId, days)
        choicesByUser.set(slackUserId, set)
      }
    }

    const rows = [...choicesByUser.keys()].sort()
    const reactionInputs = []
    for (const slackUserId of rows) {
      const choices = choicesByUser.get(slackUserId)!
      // Holiday per-day legends preserve the union; ordinary/legacy polls keep priority.
      // Rojo solo (none puro) no se persiste: no trabaja y no interesa.
      // Rojo + día vale el día por prioridad y queda con conflict = 1.
      const availableDays = AVAILABILITY_DAYS.filter(day => daysByUser.get(slackUserId)?.has(day))
      // Ventana multi-día (2026-11-04): con 3+ días en el poll la disponibilidad
      // precisa manda siempre (antes solo se usaba con feriado pegado).
      const preciseLegend = dates.days.length > 2 && availableDays.length > 0
      const dayChoice: WeekendDayChoice = preciseLegend
        ? availableDays.includes("saturday") && availableDays.includes("sunday") ? "both" : availableDays[0]
        : CHOICE_PRIORITY.find((choice) => choices.has(choice))!
      if (dayChoice === "none") continue
      reactionInputs.push({
        slackUserId,
        personId: await resolvePersonId(token, slackUserId, identityCache),
        dayChoice,
        availableDays: preciseLegend ? availableDays : null,
        conflict: preciseLegend ? (choices.has("none") ? 1 : 0) : (choices.size > 1 ? 1 : 0),
      })
    }

    const pollId = await upsertWeekendPoll({
      channelId,
      messageTs: message.ts,
      saturdayDate: dates.saturdayDate,
      sundayDate: dates.sundayDate,
      extraDate: dates.extraDate,
      days: dates.days,
      rawText: message.text,
    })
    summary.reactionsStored += await replaceWeekendPollReactions(pollId, reactionInputs)
    summary.pollsFound++
    summary.ok++
  } catch (error) {
    // Fallo del canal (red, Slack, BD): se loguea y queda para reintento.
    console.error(
      `[weekend-poll] canal ${channelId} falló:`,
      error instanceof Error ? error.message : error,
    )
    summary.failed++
  }

  return summary
}
