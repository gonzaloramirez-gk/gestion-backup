/**
 * Parte diario de guardia para el canal de supervisores (worker VPS, sin UI).
 *
 * Todos los días hábiles (lun–vie ART), una vez por día a partir de las
 * 08:59, el worker publica:
 *   Hoy de guardia: <supers>
 *   Ignaweb: <células>
 *   Dato random del dia: <fact>
 *
 * Si la API del dato falla, ese run NO postea: el próximo tick postea sin
 * dato (máximo 2 runs y 1 solo mensaje de Slack por día).
 *
 * La rotación es determinística por código (ancla 2026-09-10) y la tabla
 * daily_guardia_posts guarda lo calculado/enviado. Sábado y domingo no
 * generan fila ni avanzan la rotación. Las claves (RapidAPI/Slack) llegan por
 * env y nunca se loguean.
 */
import { addDays, toArgDate, toArgHour, toArgMinute, toArgWeekday } from "@/lib/domain/date"
import { FALLBACK_DATASET } from "@/lib/domain/holidays"
import {
  claimDailyGuardiaPost,
  completeDailyGuardiaPost,
  getDailyGuardiaPost,
  markDailyGuardiaFactAttempted,
  markDailyGuardiaSkipped,
  upsertDailyGuardiaFunFact,
} from "@/lib/db/repos/daily-guardia-switch"
import { getHolidaysSet } from "./holidays"

/** Canal de supervisores (ID fijo por código, sin UI). */
export const DAILY_GUARDIA_CHANNEL_ID = "C0BKXEL4ES3"

/** Minuto ART desde el cual puede salir el parte (08:59). */
export const DAILY_GUARDIA_MINUTES = 8 * 60 + 59

const SLACK_API_BASE = "https://slack.com/api"
const FUN_FACT_HOST = "world-fun-facts-all-languages-support.p.rapidapi.com"
const FUN_FACT_URL = `https://${FUN_FACT_HOST}/fact.php?lang=es`

/** Ancla de la rotación: jueves 2026-09-10 = índice hábil 0. */
export const DAILY_GUARDIA_ANCHOR = "2026-09-10"

const SUPERS_GROUPS = [
  ["Iara Aguilar", "Diego Ortino"],
  ["Gonzalo Ramirez", "Eliana Loza"],
  ["Antonella Rosi", "Sofia Lobello", "Martin Costa"],
] as const

const IGNAWEB_GROUPS = [
  ["Celula 4", "Celula 5", "Celula 6", "Celula 7"],
  ["Celula 1", "Celula 2", "Celula 3"],
] as const

export type DailyGuardiaSelection = {
  businessDayIndex: number
  supersGroupKey: string
  supers: string[]
  supersLabel: string
  ignawebGroupKey: string
  ignaweb: string[]
  ignawebLabel: string
}

function joinNames(names: readonly string[]): string {
  if (names.length === 0) return ""
  if (names.length === 1) return names[0]
  if (names.length === 2) return `${names[0]} y ${names[1]}`
  return `${names.slice(0, -1).join(", ")} y ${names[names.length - 1]}`
}

/** 1 = lunes … 5 = viernes con `Date` local (igual que el resto del dominio). */
function strictWeekday(isoDate: string): number {
  const [year, month, day] = isoDate.split("-").map(Number)
  return new Date(year, month - 1, day).getDay()
}

export function isStrictBusinessDayISO(isoDate: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) return false
  const weekday = strictWeekday(isoDate)
  return weekday >= 1 && weekday <= 5
}

/**
 * Índice de día hábil (lun–vie, sin feriados) desde el ancla, inclusive.
 * Sábado/domingo y feriados no cuentan: el índice solo avanza en días
 * laborables reales. `holidays` es el set de feriados (vacío = comportamiento
 * legacy solo lun–vie, usado por tests viejos).
 */
export function businessDayIndexSinceAnchor(
  anchorISO: string,
  isoDate: string,
  holidays?: Set<string>,
): number {
  if (!isStrictBusinessDayISO(anchorISO) || !isStrictBusinessDayISO(isoDate)) {
    throw new Error("La rotación solo admite días hábiles (lun–vie)")
  }
  if (isoDate < anchorISO) throw new Error("Fecha anterior al ancla de rotación")
  let index = -1
  let cursor = anchorISO
  while (cursor <= isoDate) {
    if (isStrictBusinessDayISO(cursor) && !holidays?.has(cursor)) index += 1
    cursor = addDays(cursor, 1)
  }
  return index
}

/** Qué le toca a una fecha ART: null en finde/feriado (no se publica ni se indexa). */
export function resolveDailyGuardia(artDate: string, holidays?: Set<string>): DailyGuardiaSelection | null {
  if (!isStrictBusinessDayISO(artDate)) return null
  if (holidays?.has(artDate)) return null
  const index = businessDayIndexSinceAnchor(DAILY_GUARDIA_ANCHOR, artDate, holidays)
  const supers = [...SUPERS_GROUPS[index % SUPERS_GROUPS.length]]
  // Ignaweb va corrido un día hábil respecto del ancla: el 2026-09-10
  // (índice 0) le toca el segundo bloque (Y). Verificado contra el parte
  // real del 10/09.
  const ignawebPosition = (index + 1) % IGNAWEB_GROUPS.length
  const ignaweb = [...IGNAWEB_GROUPS[ignawebPosition]]
  return {
    businessDayIndex: index,
    supersGroupKey: ["A", "B", "C"][index % SUPERS_GROUPS.length],
    supers,
    supersLabel: joinNames(supers),
    ignawebGroupKey: ["X", "Y"][ignawebPosition],
    ignaweb,
    ignawebLabel: ignaweb.join(", "),
  }
}

/** ¿Toca publicar ahora? Día hábil + a partir de 08:59 ART + no publicado hoy. */
export function isDailyGuardiaDue(
  now: Date,
  lastRunArtDate: string | null,
): { due: boolean; artDate: string } {
  const artDate = toArgDate(now.toISOString())
  if (toArgWeekday(now) >= 5) return { due: false, artDate }
  if (toArgHour(now) * 60 + toArgMinute(now) < DAILY_GUARDIA_MINUTES) {
    return { due: false, artDate }
  }
  if (lastRunArtDate === artDate) return { due: false, artDate }
  return { due: true, artDate }
}

export function buildDailyGuardiaText(input: {
  supersLabel: string
  ignawebLabel: string
  funFact: string | null
}): string {
  return [
    `Hoy de guardia: ${input.supersLabel}`,
    `Ignaweb: ${input.ignawebLabel}`,
    `Dato random del dia:${input.funFact ? ` ${input.funFact}` : " (sin dato por hoy)"}`,
  ].join("\n")
}

type FunFactPayload = {
  fact?: unknown
  text?: unknown
  result?: unknown
  message?: unknown
  data?: unknown
  facts?: unknown
}

function asText(value: unknown): string | null {
  if (typeof value !== "string") return null
  const text = value.replace(/\s+/g, " ").trim()
  return text ? text : null
}

/** Parser tolerante: la forma exacta del payload puede variar por proveedor. */
export function extractFunFactText(payload: unknown): string | null {
  if (!payload || typeof payload !== "object") return null
  const root = payload as FunFactPayload & Record<string, unknown>
  const data =
    root.data && typeof root.data === "object" ? (root.data as Record<string, unknown>) : null
  const candidates: unknown[] = [
    root.fact,
    root.text,
    root.result,
    data?.fact,
    data?.text,
    data?.result,
    Array.isArray(root.facts) ? root.facts[0] : undefined,
    Array.isArray(data?.facts) ? (data?.facts as unknown[])[0] : undefined,
  ]
  for (const candidate of candidates) {
    const text = asText(candidate)
    if (text) return text
  }
  return null
}

async function fetchDailyGuardiaFact(apiKey: string): Promise<string | null> {
  const response = await fetch(FUN_FACT_URL, {
    headers: {
      "Content-Type": "application/json",
      "x-rapidapi-host": FUN_FACT_HOST,
      "x-rapidapi-key": apiKey,
    },
    signal: AbortSignal.timeout(8000),
  })
  const payload = (await response.json()) as unknown
  if (!response.ok) {
    console.warn(`[daily-guardia] fun fact HTTP ${response.status}`)
    return null
  }
  return extractFunFactText(payload)
}

export async function postDailyGuardiaToSlack(channelId: string, text: string): Promise<string> {
  const token = process.env.SLACK_BOT_TOKEN?.trim()
  if (!token) throw new Error("Falta SLACK_BOT_TOKEN")
  const response = await fetch(`${SLACK_API_BASE}/chat.postMessage`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ channel: channelId, text, mrkdwn: true }),
  })
  const payload = (await response.json()) as { ok: boolean; error?: string; ts?: string }
  if (!payload.ok) throw new Error(`Slack rechazó el parte: ${payload.error ?? "ok:false"}`)
  if (!payload.ts) throw new Error("Slack no devolvió el identificador del mensaje")
  return payload.ts
}

export type DailyGuardiaRunResult =
  | {
      ran: false
      date: string
      status: "skipped" | "already-posted" | "error" | "retry"
      reason: string
    }
  | { ran: true; date: string; status: "posted"; ts: string }

/**
 * Calcula, publica y persiste el parte de una fecha ART. Nunca lanza por
 * fallos de proveedor: los deja en la fila como `error` para reintentar en el
 * próximo tick del mismo día.
 */
export async function runDailyGuardiaForDate(artDate: string): Promise<DailyGuardiaRunResult> {
  // Feriados: no se publica ni se avanza la rotación (el índice los saltea).
  // Best-effort: si el cache de feriados falla, se usa el dataset local para
  // no postear un feriado conocido (ej. 2026-10-12).
  let holidays: Set<string>
  try {
    holidays = await getHolidaysSet(DAILY_GUARDIA_ANCHOR, artDate)
  } catch {
    holidays = new Set(
      FALLBACK_DATASET.filter((h) => h.date >= DAILY_GUARDIA_ANCHOR && h.date <= artDate).map((h) => h.date),
    )
  }
  const selection = resolveDailyGuardia(artDate, holidays)
  if (!selection) {
    const reason = holidays.has(artDate) && isStrictBusinessDayISO(artDate) ? "holiday" : "non-business-day"
    await markDailyGuardiaSkipped(artDate, reason)
    return { ran: false, date: artDate, status: "skipped", reason }
  }

  const existing = await getDailyGuardiaPost(artDate)
  if (existing?.status === "posted") {
    return { ran: false, date: artDate, status: "already-posted", reason: "already-posted" }
  }
  // La propiedad es el RESULTADO del claim, no la fila preleída: con
  // `existing ?? claim(...)` una fila pendiente PREVIA se publicaba sin
  // reclamarla, así que dos invocaciones concurrentes posteaban dos veces.
  // `claim` devuelve la fila solo al que la creó (o al que retoma una que un
  // run previo cedió); el que pierde recibe undefined y saltea.
  const post = await claimDailyGuardiaPost({
    calendarDate: artDate,
    businessDayIndex: selection.businessDayIndex,
    supersGroupKey: selection.supersGroupKey,
    supersLabel: selection.supersLabel,
    ignawebGroupKey: selection.ignawebGroupKey,
    ignawebLabel: selection.ignawebLabel,
    slackChannelId: DAILY_GUARDIA_CHANNEL_ID,
  })
  if (!post) {
    return { ran: false, date: artDate, status: "skipped", reason: "claimed-elsewhere" }
  }

  if (!process.env.SLACK_BOT_TOKEN?.trim()) {
    const rendered = buildDailyGuardiaText({
      supersLabel: post.supersLabel,
      ignawebLabel: post.ignawebLabel,
      funFact: null,
    })
    await completeDailyGuardiaPost(artDate, {
      ok: false,
      renderedText: rendered,
      error: "missing SLACK_BOT_TOKEN",
    })
    return { ran: false, date: artDate, status: "error", reason: "missing SLACK_BOT_TOKEN" }
  }

  let funFact: string | null = null
  let funFactId: string | null = null
  const apiKey = process.env.FUN_FACT_API_KEY?.trim()
  if (!apiKey) {
    // Sin key no hay segundo run: el parte sale directo sin dato.
    console.warn("[daily-guardia] skip fun fact (sin FUN_FACT_API_KEY)")
  } else if (!post.funFactAttempted) {
    // Primer run: la API se intenta UNA sola vez. Si falla, NO se postea
    // todavía: se marca el intento y el próximo tick postea sin dato.
    try {
      const text = await fetchDailyGuardiaFact(apiKey)
      if (!text) throw new Error("fun fact vacío")
      const saved = await upsertDailyGuardiaFunFact({ factText: text, lang: "es", source: FUN_FACT_HOST })
      funFact = text
      funFactId = saved.id
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown"
      await markDailyGuardiaFactAttempted(artDate, message)
      console.warn("[daily-guardia] fun fact falló, sale sin dato en el próximo tick:", message)
      return { ran: false, date: artDate, status: "retry", reason: "fun-fact-failed" }
    }
  }
  // Segundo run (o sin key): sale sin dato y sin tocar la API.

  const rendered = buildDailyGuardiaText({
    supersLabel: post.supersLabel,
    ignawebLabel: post.ignawebLabel,
    funFact,
  })
  try {
    const ts = await postDailyGuardiaToSlack(DAILY_GUARDIA_CHANNEL_ID, rendered)
    await completeDailyGuardiaPost(artDate, {
      ok: true,
      slackTs: ts,
      funFactId,
      renderedText: rendered,
    })
    return { ran: true, date: artDate, status: "posted", ts }
  } catch (error) {
    const message = error instanceof Error ? error.message : "unknown"
    await completeDailyGuardiaPost(artDate, {
      ok: false,
      funFactId,
      renderedText: rendered,
      error: message,
    })
    return { ran: false, date: artDate, status: "error", reason: message }
  }
}
