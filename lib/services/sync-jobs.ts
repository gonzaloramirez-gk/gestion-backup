/**
 * Registro de jobs del tick de sync (U2a).
 *
 * Extrae los 11 pasos que hoy viven dentro del loop de `scripts/sync-worker.ts`
 * a un registro nombrado e invocable de a uno. Es una MUDANZA, no un rediseño:
 * cada job conserva EXACTAMENTE la guarda (`isDue`) y el cuerpo (`run`) que
 * tenía dentro del worker, con las mismas variables de entorno, defaults,
 * ventanas, cadencias, orden y estado de módulo. El daemon pasa a ser un loop
 * sobre este registro con el mismo `try/catch` por paso.
 *
 * Cada job expone:
 *   - `name`: etiqueta estable; también es el prefijo del log de error del tick.
 *   - `isDue(ctx)`: guarda de ventana/cadencia. Puede tener efecto de marcado
 *     (fijar el slot/día/intervalo) porque así estaba en el worker: la guarda y
 *     el marcado eran la misma sentencia.
 *   - `run(ctx)`: el trabajo del paso. NO reimplementa lógica de negocio, solo
 *     la orquestación que vivía en el worker.
 *
 * NO incluye los timers independientes (ingesta, parte diario, bot de captcha):
 * esos siguen en el worker y se mueven en U2b.
 */
import { recomputeForMeetingChanges, rolloverDailyGoals, syncAllTaskSheets } from "./task-sheets"
import { syncAllInitiatives } from "./supabase-sync"
import { detectSupabaseLongGaps } from "./seguimiento"
import { notificationsEnabled } from "./notifications"
import {
  detectMeetingsNow,
  isMeetingRefreshDue,
  meetingRefreshIntervalMs,
  meetingRefreshMinutes,
  refreshAllMeetings,
} from "./google-meetings"
import { listMembersGlobalWithPerson } from "../db/repos/members-switch"
import { refreshHolidaysIfStale } from "./holidays"
import { refreshPeopleForceIfStale } from "./peopleforce"
import { isWeekendScanWindow, postWeekendPollToSlack, scanWeekendPolls } from "./slack-weekend-poll"
import {
  claimNextWeekendSyncRequest,
  completeWeekendSyncRequest,
} from "../db/repos/weekend-switch"
import { runCaptchaTick } from "./captcha-sync"
import { isWorkDay, isWorkTime, toArgDate, toArgHour, todayISO } from "../domain/date"

/** Tick de captcha (default 10 min): solo corre si hay token del día cargado. */
const CAPTCHA_SYNC_MINUTES = Number(process.env.CAPTCHA_SYNC_MINUTES ?? 10)

/** El rollover corría a las 11:00 UTC en Vercel (08:00 ART). */
const ROLLOVER_UTC_HOUR = 11

/** Mismo formato que el daemon: `[sync-worker <iso>] ...`. */
export function log(...args: unknown[]): void {
  console.log(`[sync-worker ${new Date().toISOString()}]`, ...args)
}

/** Log del cambio de estado horario: evita spam de "skip" cada 5 min. */
let lastWorkState: "work" | "off" | null = null
function noteWorkState(now: Date): void {
  const state = isWorkTime(now) ? "work" : "off"
  if (state !== lastWorkState) {
    log(`estado horario: ${state}`)
    lastWorkState = state
  }
}

let lastRolloverDay = ""
/** Warn de env Supabase faltante: una sola vez (sin spam cada tick). */
let warnedSupabaseEnv = false

/**
 * IDs vistos por iniciativa, VIVOS entre ticks. El set se llena con IDs del
 * payload Supabase (y checks por PK); no descarga todo el histórico al iniciar
 * el proceso. El sync conserva la BD como fuente de verdad ante reinicios.
 */
const supabaseKnownEvents = new Map<string, Set<number>>()

/** Throttle del chequeo de baches Supabase: 1x cada 15 min (las keys
 * idempotentes ya dedupean; no hace falta correrlo en cada tick de 5 min). */
let lastSupaGapCheckMs = 0
const SUPA_GAP_CHECK_INTERVAL_MS = 15 * 60 * 1000

let lastMeetingRefreshMs = 0
let lastCaptchaSyncMs = 0
let lastHolidayRefreshDay = ""
let lastPeopleForceRefreshDay = ""
let lastWeekendSyncSlot = ""

function weekendSyncSlot(now: Date): string | null {
  if (!isWeekendScanWindow(now)) return null
  const day = toArgDate(now.toISOString())
  return `${day}|${toArgHour(now)}`
}

/**
 * Contexto del job. Hoy solo lleva el instante del paso; el daemon crea un
 * `Date` nuevo por job (igual que antes cada paso llamaba a `new Date()`).
 * El presupuesto por invocación se sumará en U3.
 */
export interface SyncJobContext {
  now: Date
}

/** Job del tick: guarda (`isDue`) + trabajo (`run`), invocable por nombre. */
export interface SyncJob {
  name: string
  isDue(ctx: SyncJobContext): boolean
  run(ctx: SyncJobContext): Promise<void>
}

export const SYNC_JOBS: readonly SyncJob[] = [
  {
    name: "sync",
    isDue(ctx) {
      noteWorkState(ctx.now)
      return isWorkTime(ctx.now)
    },
    async run() {
      const started = Date.now()
      log("sync: arrancando")
      const results = await syncAllTaskSheets()
      const failed = results.filter((r) => !r.ok)
      const skipped = results.filter((r) => r.skipped)
      log(
        `sync: ${results.length} tareas, ${failed.length} fallaron, ${skipped.length} con pull deshabilitado (${Date.now() - started}ms)`,
        failed.length > 0 ? failed.map((r) => `${r.taskId}: ${r.error}`) : "",
      )
    },
  },
  {
    name: "supabase",
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) {
        if (!warnedSupabaseEnv) {
          warnedSupabaseEnv = true
          console.warn("[sync-worker] supabase: skip (sin SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY)")
        }
        return false
      }
      return true
    },
    async run() {
      // Best-effort: NUNCA lanza (un fallo no rompe el sync de planillas).
      try {
        const started = Date.now()
        log("supabase: arrancando")
        const outcomes = await syncAllInitiatives({ knownEvents: supabaseKnownEvents })
        const succeeded = outcomes.filter((o) => o.ok).length
        const upserted = outcomes.reduce((n, o) => n + (o.ok ? o.upserted : 0), 0)
        log(
          `supabase: ${succeeded}/${outcomes.length} iniciativas, ${upserted} nuevas (${Date.now() - started}ms)`,
        )
        for (const outcome of outcomes) {
          if (!outcome.ok) {
            console.warn(`[sync-worker] supabase: ${outcome.schemaId} falló: ${outcome.error}`)
          }
        }
      } catch (error) {
        console.warn("[sync-worker] supabase ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    name: "supa-gaps",
    isDue(ctx) {
      if (!isWorkTime(ctx.now) || !notificationsEnabled()) return false
      if (ctx.now.getTime() - lastSupaGapCheckMs < SUPA_GAP_CHECK_INTERVAL_MS) return false
      lastSupaGapCheckMs = ctx.now.getTime()
      return true
    },
    async run() {
      const started = Date.now()
      const notified = await detectSupabaseLongGaps()
      if (notified > 0) log(`supa-gaps: ${notified} baches largos notificados (${Date.now() - started}ms)`)
    },
  },
  {
    name: "rollover",
    isDue(ctx) {
      const todayUtc = ctx.now.toISOString().slice(0, 10)
      if (lastRolloverDay === todayUtc) return false
      if (ctx.now.getUTCHours() < ROLLOVER_UTC_HOUR) return false
      if (!isWorkDay(ctx.now)) {
        // Misma regla que el cron de Vercel: fin de semana no se toca la hoja.
        lastRolloverDay = todayUtc
        log("rollover: skip (fin de semana)")
        return false
      }
      if (!isWorkTime(ctx.now)) {
        // Fuera de ventana: NO se marca el día — corre cuando abre la ventana.
        return false
      }
      return true
    },
    async run(ctx) {
      const started = Date.now()
      log("rollover: arrancando")
      const { archived, created } = await rolloverDailyGoals()
      lastRolloverDay = ctx.now.toISOString().slice(0, 10)
      log(`rollover: ${archived} archivados, ${created} creados (${Date.now() - started}ms)`)
    },
  },
  {
    name: "meetings",
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const intervalMs = meetingRefreshIntervalMs()
      if (!isMeetingRefreshDue(lastMeetingRefreshMs, ctx.now.getTime(), intervalMs)) return false
      lastMeetingRefreshMs = ctx.now.getTime()
      return true
    },
    async run() {
      const started = Date.now()
      log(`meetings: refresh cada ${meetingRefreshMinutes()}min`)
      const { refreshed, linked, changedPersonIds, newEvents } = await refreshAllMeetings()
      log(`meetings: ${refreshed} personas, ${linked} con datos (${Date.now() - started}ms)`)
      if (changedPersonIds.length === 0) return
      // Visibilidad interna por célula (solo log: el refresh es global por
      // persona con token; el scope por célula sigue en notis/recompute).
      try {
        const roster = await listMembersGlobalWithPerson()
        const wanted = new Set(changedPersonIds)
        const byCelula = new Map<string, number>()
        let withoutCell = 0
        for (const member of roster) {
          if (!member.personId || !wanted.has(member.personId)) continue
          if (member.celula) byCelula.set(member.celula, (byCelula.get(member.celula) ?? 0) + 1)
          else withoutCell += 1
        }
        const cells = [...byCelula.entries()].map(([celula, n]) => `${celula}:${n}`).join(", ")
        log(
          `meetings: ${newEvents} nuevas en ${changedPersonIds.length} personas` +
            (cells ? ` por célula [${cells}]` : "") +
            (withoutCell > 0 ? ` +${withoutCell} sin célula` : ""),
        )
      } catch {
        log(`meetings: ${newEvents} nuevas en ${changedPersonIds.length} personas`)
      }
      // Recompute forzado aunque el CSV siga igual (las reuniones no vienen en
      // el CSV: sin esto el short-circuit por hash las ignoraría hasta que la
      // hoja cambie).
      try {
        const { recomputed } = await recomputeForMeetingChanges(changedPersonIds, todayISO())
        if (recomputed > 0) log(`meetings: recompute forzado en ${recomputed} tareas (CSV igual, meetings nuevas)`)
      } catch (error) {
        log("meetings-recompute ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    name: "captcha",
    isDue(ctx) {
      // Fuera del horario laboral (lun-vie 9-18, finde 9-13 ART): deshabilitado.
      if (!isWorkTime(ctx.now)) return false
      const intervalMs =
        Number.isFinite(CAPTCHA_SYNC_MINUTES) && CAPTCHA_SYNC_MINUTES > 0 ? CAPTCHA_SYNC_MINUTES * 60_000 : 600_000
      if (ctx.now.getTime() - lastCaptchaSyncMs < intervalMs) return false
      lastCaptchaSyncMs = ctx.now.getTime()
      return true
    },
    async run(ctx) {
      const result = await runCaptchaTick(ctx.now)
      if (!result.ticked) {
        if (result.reason !== "no_token") log(`captcha: sin tick (${result.reason}${result.detail ? ` ${result.detail}` : ""})`)
        return
      }
      log(`captcha: +${result.inserted}/${result.fetched} (${result.artDate})`)
    },
  },
  {
    name: "meetings-now",
    // "En reunión ahora": consulta SOLO la BD local (sin tocar Google), cada
    // tick. Dedupe por uniqueKey (meeting:now) — un evento notifica una vez.
    // Fuera de ventana o con el kill-switch apagado: cero detección y cero
    // escrituras (early-return antes de notificar).
    isDue(ctx) {
      return isWorkTime(ctx.now) && notificationsEnabled()
    },
    async run(ctx) {
      const notified = await detectMeetingsNow(ctx.now)
      if (notified > 0) log(`meetings: ${notified} "en reunión" notificadas`)
    },
  },
  {
    name: "holidays",
    // Cache de feriados: 1x/día ART. Fuera de ventana: no se marca el día —
    // corre cuando abre la ventana. Best-effort: el service degrada (VR-6).
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const todayArt = toArgDate(ctx.now.toISOString())
      if (lastHolidayRefreshDay === todayArt) return false
      lastHolidayRefreshDay = todayArt
      return true
    },
    async run() {
      const started = Date.now()
      const { fetched, source } = await refreshHolidaysIfStale()
      if (fetched) log(`holidays: refresh desde ${source} (${Date.now() - started}ms)`)
    },
  },
  {
    name: "peopleforce",
    // Licencias de PeopleForce: 1x/día ART (el service tiene day-marker
    // propio; el guard de acá evita el chequeo repetido en cada tick).
    // Best-effort: sin API key o con fallo el service degrada (REQ-2/REQ-8).
    isDue(ctx) {
      if (!isWorkTime(ctx.now)) return false
      const todayArt = toArgDate(ctx.now.toISOString())
      if (lastPeopleForceRefreshDay === todayArt) return false
      lastPeopleForceRefreshDay = todayArt
      return true
    },
    async run() {
      const started = Date.now()
      const { fetched, matched, unmatched } = await refreshPeopleForceIfStale()
      if (fetched) {
        log(`peopleforce: ${matched} licencias matcheadas, ${unmatched} sin match (${Date.now() - started}ms)`)
      }
    },
  },
  {
    name: "weekend-poll",
    // El slot día|hora garantiza 1 scan por banda horaria exacta. Usa force:true
    // (replace total de reacciones, nunca append); fuera de ventana no hace nada.
    isDue(ctx) {
      const slot = weekendSyncSlot(ctx.now)
      if (!slot) return false
      if (slot === lastWeekendSyncSlot) return false
      lastWeekendSyncSlot = slot
      return true
    },
    async run(ctx) {
      const slot = weekendSyncSlot(ctx.now)
      try {
        const summary = await scanWeekendPolls({ force: true, now: ctx.now })
        log(`weekend-poll: slot ${slot} ${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`)
      } catch (error) {
        // Sin marcar el slot: reintenta en el próximo tick.
        lastWeekendSyncSlot = ""
        log("weekend-poll ERROR:", error instanceof Error ? error.message : error)
      }
    },
  },
  {
    name: "weekend-queue",
    // Cola manual de guardias: corre en CADA tick sin ventana (el pedido es
    // explícito del usuario). Best-effort por pedido: un fallo marca error y
    // sigue con el siguiente; nunca rompe el tick.
    isDue() {
      return true
    },
    async run(ctx) {
      for (;;) {
        let request
        try {
          request = await claimNextWeekendSyncRequest()
        } catch (error) {
          log("weekend-queue ERROR (claim):", error instanceof Error ? error.message : error)
          return
        }
        if (!request) return
        try {
          if (request.kind === "scan") {
            const summary = await scanWeekendPolls({ force: true, now: ctx.now })
            await completeWeekendSyncRequest(
              request.id,
              true,
              `${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`,
            )
            log(
              `weekend-queue: scan ${request.id.slice(0, 8)} ${summary.ok}/${summary.channels} canal · ${summary.reactionsStored} reacciones`,
            )
          } else {
            const payload = JSON.parse(request.payload) as {
              channelId?: string
              text?: string
            }
            const channelId = typeof payload.channelId === "string" ? payload.channelId.trim() : ""
            const text = typeof payload.text === "string" ? payload.text : ""
            if (!channelId || !text.trim()) throw new Error("Pedido de publicación inválido")
            const ts = await postWeekendPollToSlack(channelId, text)
            await completeWeekendSyncRequest(request.id, true, `publicado ${ts}`)
            log(`weekend-queue: post ${request.id.slice(0, 8)} en ${channelId} ts=${ts}`)
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          try {
            await completeWeekendSyncRequest(request.id, false, message)
          } catch {
            // Best-effort: el pedido queda en running y se reintenta por antigüedad.
          }
          log(`weekend-queue ERROR (${request.kind} ${request.id.slice(0, 8)}):`, message)
        }
      }
    },
  },
]
